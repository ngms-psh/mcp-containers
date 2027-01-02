// The one login that opens both Digital Post and e-Boks. What is needed to renew it, and the e-Boks device,
// are in the key vault. Access tokens are only in memory.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

import { authorizeUrl, codeRequest, refreshRequest } from "./digitalpost-mcp/requests.ts";
import { failed, parsed } from "./http.mjs";
import { Refused } from "./refused.mjs";
import { VaultError } from "./vault.mjs";

const LOGIN = "digital-post";
const PASSWORD = "e-boks-password";
const SKEW = 120_000; // ms. An access token is renewed this long before it ends
const PENDING = 60 * 60_000; // ms to log in with MitID: two codes and new terms, each up to 10 minutes, see ANSWER_MAX in ../mitid/server.mjs
const REFUSALS = 3; // in a row, without any reason, before the login counts as lost

const CODE = /^[a-z_]{1,40}$/; // why it was refused, as OAuth names it. Everything else can be private

const random = () => randomBytes(32).toString("base64url");
const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).nullish(),
  expires_in: z.number().positive().nullish(),
});

export function createLogin({ store, http, secrets, now = Date.now, retryMs = 200 }) {
  let state; // as it is in the key vault. Only this program writes it
  let reading; // the same read for everyone who asks before it is there
  let turn = Promise.resolve();
  let access; // { token, until, from }, where `from` is the refresh token it came with
  let renewing;
  let ended = 0; // disconnects, so what was begun before one is not saved after it
  let leaving; // while everything is being removed, nothing is read

  const vault = async (work) => {
    try {
      return await work();
    } catch (error) {
      throw new Refused(503, "key_vault_unavailable", error instanceof VaultError ? error.message : error.name);
    }
  };

  async function read() {
    await leaving;
    if (state) return state;
    const since = ended;
    reading ??= vault(async () => JSON.parse((await store.read(LOGIN)) ?? "{}")).finally(() => (reading = undefined));
    const found = await reading;
    if (ended !== since) return read(); // what was read has been removed
    return (state ??= found);
  }

  /** One at a time. Nothing is changed here when it can't be saved, unless `anyway`. Then the next save has it. */
  function update(change, { since = ended, anyway = false } = {}) {
    const work = turn.then(async () => {
      const next = structuredClone(await read());
      if (ended !== since) throw new Refused(409, "unknown_login", "it was disconnected");
      const result = change(next);
      try {
        await vault(() => save(next));
      } catch (error) {
        if (!anyway) throw error;
      }
      state = next;
      return result;
    });
    turn = work.catch(() => {});
    return work;
  }

  /** Tries again, because a login that isn't saved is lost, and the person must type a new code. */
  async function save(next) {
    for (const wait of [retryMs, 4 * retryMs]) {
      try {
        return await store.write(LOGIN, JSON.stringify(next));
      } catch {
        await new Promise((again) => setTimeout(again, wait));
      }
    }
    return store.write(LOGIN, JSON.stringify(next));
  }

  const keep = (found, from) => (access = { token: found.access_token, until: now() + (found.expires_in ?? 1_200) * 1_000, from });

  async function renew() {
    const { login } = await read();
    if (!login || login.lost) throw new Refused(409, "login_required");
    const check = (next) => {
      if (next.login?.id !== login.id) throw new Refused(409, "login_required", "it was replaced while we asked");
    };
    const answer = await http.send(refreshRequest(login.refreshToken, secrets), "renewal");
    if ([400, 401].includes(answer.status)) {
      const reason = await parsed(answer, "renewal", (json) => json.error).catch(() => undefined);
      const lost = await update((next) => {
        check(next);
        next.login.refusals += 1;
        const over = ["invalid_grant", "invalid_token"].includes(reason);
        return (next.login.lost = over || (!reason && next.login.refusals >= REFUSALS));
      });
      if (lost) throw new Refused(409, "login_required", `renewal answered ${answer.status}`);
      // Such as when the app is no longer known. A new login does not help.
      if (reason) throw new Refused(502, "service_changed", `renewal answered ${answer.status}`);
    }
    if (!answer.ok) throw failed(answer, "renewal");
    const found = await parsed(answer, "renewal", tokens.parse);
    const refreshToken = found.refresh_token ?? login.refreshToken;
    // If this can't be saved, it still works until the app turns off, and the old one may not work again.
    await update(
      (next) => {
        check(next);
        Object.assign(next.login, { refreshToken, renewedAt: now(), refusals: 0, lost: false });
      },
      { anyway: true },
    );
    return keep(found, refreshToken);
  }

  return {
    /** `refused` is a token that a service just said no to, so another is needed even if it should still work. */
    async access(refused) {
      const { login } = await read();
      if (!login || login.lost) throw new Refused(409, "login_required");
      const works = access?.from === login.refreshToken && access.until - now() > SKEW && access.token !== refused;
      if (works) return access.token;
      renewing ??= renew().finally(() => (renewing = undefined));
      return (await renewing).token;
    },

    /** Changes with each login, so nothing from before it is used again. */
    async current() {
      const { login } = await read();
      if (!login || login.lost) throw new Refused(409, "login_required");
      return login.id;
    },

    async status() {
      const { login, device } = await read();
      const valid = login && !login.lost;
      return {
        loggedIn: Boolean(valid),
        status: !login ? "anonymous" : valid ? "ok" : "login_required",
        username: null, // MitID never tells us
        accessExpiresAt: valid && access?.from === login.refreshToken ? new Date(access.until).toISOString() : null,
        lastRenewAt: login ? new Date(login.renewedAt).toISOString() : null,
        refreshFailures: login?.refusals ?? 0,
        eboksRegistered: Boolean(device?.activated),
      };
    },

    /** The address where the person logs in. It ends at eboksdk://, with a code for `finish`. */
    async start() {
      const pending = { state: random(), verifier: random(), started: now() };
      const deviceId = await update((next) => {
        next.pending = pending;
        return (next.appId ??= randomBytes(16).toString("hex"));
      });
      const challenge = createHash("sha256").update(pending.verifier).digest("base64url");
      return authorizeUrl({ state: pending.state, nonce: random(), challenge, deviceId });
    },

    async finish({ state: given, code }) {
      const since = ended;
      // Taken before it is used, so it works once, also for two calls at the same time.
      const pending = await update((next) => {
        const { pending } = next;
        if (pending?.state !== given || now() - pending.started > PENDING) throw new Refused(409, "unknown_login");
        delete next.pending;
        return pending;
      });
      const answer = await http.send(codeRequest(code, pending.verifier, secrets), "login");
      if (answer.status >= 400 && answer.status < 500 && answer.status !== 429) {
        const said = await parsed(answer, "login", (json) => json.error).catch(() => undefined);
        throw new Refused(409, "login_failed", `login answered ${answer.status}${typeof said === "string" && CODE.test(said) ? ` ${said}` : ""}`);
      }
      if (!answer.ok) throw failed(answer, "login");
      const found = await parsed(answer, "login", tokens.parse);
      if (!found.refresh_token) throw new Refused(502, "service_changed", "login");
      const saved = { id: random(), refreshToken: found.refresh_token, renewedAt: now(), refusals: 0, lost: false };
      await update((next) => (next.login = saved), { since });
      keep(found, found.refresh_token);
    },

    /** Forgets the login, the device and the password, also the earlier versions in the key vault. */
    disconnect() {
      ended += 1;
      const work = turn.then(() => vault(() => Promise.all([store.remove(LOGIN), store.remove(PASSWORD)])));
      turn = leaving = work.catch(() => {}).then(() => ([state, access] = [undefined, undefined])); // read again, also when it went wrong halfway
      return work;
    },

    device: async () => (await read()).device,
    /** `since` is from `disconnects`, when the work that ends here began. */
    changeDevice: (device, since) => update((next) => (next.device = device), { since }),
    disconnects: () => ended,
    password: {
      read: () => vault(() => store.read(PASSWORD)),
      save: (password) => vault(() => store.write(PASSWORD, password)),
      remove: () => vault(() => store.remove(PASSWORD)),
    },
  };
}
