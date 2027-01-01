// Reads bank accounts through Enable Banking, over HTTP. Each call is a POST to its own name, with JSON in
// and out. `may` decides who can use which, see access.mjs. Amounts are never saved or logged.
import { randomUUID } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { daysLeft, describeAccount, isoDate, simplifyBalances } from "./bankmcp/data.ts";
import { EnableBankingError, enableBanking, sessionLost } from "./bankmcp/enablebanking.ts";
import { addSession, isLive, removeSession } from "./bankmcp/store.ts";
import { Refused } from "./refused.mjs";
import { nameOf, transactionCalls } from "./transactions.mjs";
import { VaultError, keyVault } from "./vault.mjs";

const MOST = 10_000; // characters in a call
const DAY = 86_400; // seconds
const CONSENT = 180 * DAY; // the longest a bank may give
const WRONG_PERIOD = new Set(["WRONG_TRANSACTIONS_PERIOD", "WRONG_DATE_INTERVAL", "DATE_FROM_IN_FUTURE"]);

/** The random ID of the phone call that the caller is in, so that one search finds all that was logged about it. */
const correlationId = (request) => /^[a-z]{10}$/.exec(request.headers["x-correlation-id"])?.[0];

/** `store` is the key vault: `sign`, `read` and `write`. */
export function createServer({ may, store, base = "https://api.enablebanking.com", redirectUrl, psuIp, timeoutMs, log = console.log }) {
  let state; // as it is in the key vault. Only this program writes it
  let reading; // the same read for everyone who asks before it is there
  let turn = Promise.resolve();
  let bank; // the client for the app in `state`
  const knownBalances = new Map(); // balances by account, only in memory, so they are gone when the app turns off
  let disconnects = 0; // so a login that finishes after one is not saved

  const vault = async (work) => {
    try {
      return await work();
    } catch (error) {
      throw new Refused(503, "key_vault_unavailable", {}, error instanceof VaultError ? error.message : error.name);
    }
  };

  async function read() {
    if (state) return state;
    reading ??= vault(() => store.read()).finally(() => (reading = undefined));
    const found = await reading;
    if (!found) return { sessions: {}, accounts: {} }; // asks again next time
    return (state ??= { sessions: {}, accounts: {}, ...found });
  }

  /** One at a time. Nothing is changed here when it can't be saved. */
  function update(change) {
    const work = turn.then(async () => {
      const next = structuredClone(await read());
      const result = change(next);
      await vault(() => save(next));
      state = next;
      return result;
    });
    turn = work.catch(() => {});
    return work;
  }

  /** Tries again, because a consent that isn't saved is lost, and the person must log in at the bank again. */
  async function save(next) {
    for (const wait of [200, 800]) {
      try {
        return await store.write(next);
      } catch {
        await new Promise((again) => setTimeout(again, wait));
      }
    }
    return store.write(next);
  }

  async function client() {
    const { app_id: appId } = await read();
    if (!appId) throw new Refused(409, "not_set_up");
    if (bank?.appId !== appId) {
      bank = { appId, ...enableBanking({ base, appId, sign: (text) => vault(() => store.sign(text)), psuIp, timeoutMs }) };
    }
    return bank;
  }

  /** By uid, or by label, name or number. Never a guess between two. */
  async function find(ref) {
    const { accounts } = await read();
    const all = Object.values(accounts);
    if (!all.length) throw new Refused(409, "not_connected");
    if (Object.hasOwn(accounts, ref)) return accounts[ref];
    const needle = ref.trim().toLowerCase();
    const names = (a) => [a.label, a.name, a.product].filter(Boolean).map((name) => name.toLowerCase());
    const numbers = (a) => [a.iban, a.other_id].filter(Boolean).map((number) => number.toLowerCase());
    const exact = all.filter((a) => [...names(a), ...numbers(a)].includes(needle));
    const found = exact.length ? exact : all.filter((a) => needle && names(a).some((name) => name.includes(needle)));
    if (found.length !== 1) throw new Refused(found.length ? 409 : 404, found.length ? "ambiguous_account" : "unknown_account");
    return found[0];
  }

  /** Asks the bank, and tells the ways it can fail apart. A busy bank must never lead to a new login. */
  async function ask(name, work, sessionId, ending = false) {
    const eb = await client();
    try {
      return await work(eb);
    } catch (error) {
      if (!(error instanceof EnableBankingError)) throw error;
      const refuse = (status, code, more = {}) => new Refused(status, code, { bank: name, ...more }, error.summary);
      if (error.rateLimited) {
        throw refuse(429, "rate_limited", error.retryAfterSeconds !== undefined && { retry_after_seconds: error.retryAfterSeconds });
      }
      if (error.applicationInactive) throw new Refused(409, "app_inactive", {}, error.summary);
      if (WRONG_PERIOD.has(error.code)) throw refuse(409, "wrong_period");
      const lost = sessionId && (await sessionLost(eb, sessionId, error));
      // Not when a new consent took its place while the bank answered.
      if (lost && (ending || (await read()).sessions[sessionId])) {
        await mark(sessionId, lost);
        throw refuse(409, "consent_lost");
      }
      if (!name && [401, 403].includes(error.status)) throw new Refused(409, "app_refused", {}, error.summary);
      throw refuse(502, [401, 403, 410].includes(error.status) ? "bank_refused" : "bank_unavailable");
    }
  }

  function forget(sessionId) {
    for (const [uid, { id }] of knownBalances) if (id === sessionId) knownBalances.delete(uid);
    transactions.forget(sessionId);
  }

  /** The answer from the bank matters more than whether this is saved. */
  async function mark(sessionId, status) {
    if (status !== "AUTHORIZED") forget(sessionId);
    if ([undefined, status].includes((await read()).sessions[sessionId]?.status)) return;
    await update((next) => next.sessions[sessionId] && (next.sessions[sessionId].status = status)).catch(() => {});
  }

  /** Ends one at Enable Banking. One that is over already counts as ended. */
  async function end(id, name) {
    try {
      await ask(name, (eb) => eb.deleteSession(id), id, true);
    } catch (error) {
      if (error.answer?.error !== "consent_lost") throw error;
    }
  }

  /** Those that a newer consent took the place of. */
  async function endReplaced(force) {
    for (const { id, name } of (await read()).replaced ?? []) {
      await end(id, name).catch((error) => {
        if (!force) throw error;
      });
      await update((next) => {
        next.replaced = next.replaced?.filter((one) => one.id !== id);
        if (!next.replaced?.length) delete next.replaced;
      });
    }
  }

  async function askAccount(sessionId, work) {
    const got = await ask((await read()).sessions[sessionId]?.bank.name, work, sessionId);
    await mark(sessionId, "AUTHORIZED"); // an answer proves that the consent works
    return got;
  }

  const transactions = transactionCalls({ read, find, ask: askAccount, log });

  /** From the bank, or as it was last read while the app has been on. */
  async function balances(account, refresh) {
    const id = account.session_id;
    const known = knownBalances.get(account.uid);
    if (known?.id === id && !refresh) return known.found;
    const asked = new Date().toISOString();
    const got = await askAccount(id, (eb) => eb.getBalances(account.uid));
    const found = { ...simplifyBalances(got), fetched_at: asked };
    // Not when the consent ended, or newer numbers came, while the bank answered.
    const connected = (await read()).accounts[account.uid]?.session_id === id;
    if (connected && !(knownBalances.get(account.uid)?.found.fetched_at > asked)) knownBalances.set(account.uid, { id, found });
    return found;
  }

  const country = z.string().regex(/^[a-z]{2}$/i).transform((code) => code.toUpperCase()); // prettier-ignore
  const calls = {
    ...transactions.calls,
    get_app: [
      {},
      async () => ({ app_id: (await read()).app_id ?? null, public_key: await vault(() => store.publicKey()), redirect_url: redirectUrl }),
    ],
    set_app: [
      { app_id: z.guid().transform((id) => id.toLowerCase()) },
      ({ app_id }) =>
        update((next) => {
          // A consent belongs to the app it was given to.
          if (next.app_id !== app_id && Object.keys(next.sessions).length) throw new Refused(409, "connected");
          next.app_id = app_id;
          return { app_id };
        }),
    ],
    list_banks: [
      { country, search: z.string().max(200).default("") },
      async ({ country, search }) => {
        const banks = await ask(undefined, (eb) => eb.listAspsps(country));
        return {
          banks: banks
            .filter((one) => one.name.toLowerCase().includes(search.toLowerCase()))
            .sort((a, b) => a.name.localeCompare(b.name, "da"))
            .map((one) => ({
              name: one.name,
              country: one.country,
              max_consent_days: one.maximum_consent_validity ? Math.floor(one.maximum_consent_validity / DAY) : null,
              customer_types: one.psu_types ?? ["personal"],
              beta: one.beta ?? false,
            })),
        };
      },
    ],
    // For the web app, which may not see a balance. `checked` is false when only the saved status is known.
    consent_status: [
      {},
      async () => {
        const one = async (session) => {
          const status = await ask(session.bank.name, (eb) => eb.getSession(session.id), session.id).then(
            (found) => found.status,
            (error) => {
              if (error instanceof Refused) return error.answer.error === "consent_lost" ? "LOST" : undefined;
              throw error;
            },
          );
          if (status && status !== "LOST") await mark(session.id, status);
          const { sessions, accounts } = await read();
          return {
            bank: `${session.bank.name} (${session.bank.country})`,
            name: session.bank.name,
            country: session.bank.country,
            status: sessions[session.id]?.status ?? session.status,
            checked: status !== undefined,
            valid_until: isoDate(new Date(session.valid_until)),
            days_left: daysLeft(session.valid_until),
            accounts: Object.values(accounts).filter((a) => a.session_id === session.id).map((a) => describeAccount(a, session)),
          };
        };
        return { banks: await Promise.all(Object.values((await read()).sessions).map(one)) };
      },
    ],
    // Ends every consent, and a login that has begun. One that could not be ended is kept, so it can be tried again,
    // unless `force` is set. Then it is forgotten here, and lasts at the bank until it ends by itself.
    disconnect: [
      { force: z.boolean().default(false) },
      async ({ force }) => {
        disconnects += 1;
        await update((next) => delete next.pending);
        await endReplaced(force);
        for (const session of Object.values((await read()).sessions)) {
          await end(session.id, session.bank.name).catch((error) => {
            if (!force) throw error;
          });
          await update((next) => removeSession(next, session.id));
          forget(session.id);
        }
        return { ok: true };
      },
    ],
    set_account_label: [
      { account: z.string().min(1).max(200), label: z.string().trim().max(60) }, // empty removes it
      async ({ account, label }) => {
        const { uid } = await find(account);
        return update((next) => {
          const same = (a) => a.uid !== uid && a.label?.toLowerCase() === label.toLowerCase();
          if (label && Object.values(next.accounts).some(same)) throw new Refused(409, "label_taken");
          if (!next.accounts[uid]) throw new Refused(404, "unknown_account");
          if (label) next.accounts[uid].label = label;
          else delete next.accounts[uid].label;
          return { ok: true, uid, label: label || null };
        });
      },
    ],
    list_accounts: [
      { include_balances: z.boolean().default(false), refresh: z.boolean().default(false) },
      async ({ include_balances, refresh }) => {
        const { accounts, sessions } = await read();
        const one = async (account) => {
          const described = describeAccount(account, sessions[account.session_id]);
          if (!include_balances) return described;
          try {
            const { booked, booked_type, available, reference_date, fetched_at } = await balances(account, refresh);
            return { ...described, booked, booked_type, available, balance_date: reference_date, fetched_at };
          } catch (error) {
            if (!(error instanceof Refused)) throw error;
            log(JSON.stringify({ call: "list_accounts", error: error.answer.error, cause: error.cause }));
            return { ...described, balance_error: error.answer.error };
          }
        };
        return { accounts: await Promise.all(Object.values(accounts).map(one)), as_of: isoDate() };
      },
    ],
    get_balances: [
      { account: z.string().min(1).max(200), refresh: z.boolean().default(false) },
      async ({ account, refresh }) => {
        const found = await find(account);
        return { account: nameOf(found), uid: found.uid, ...(await balances(found, refresh)) };
      },
    ],
    start_consent: [
      { bank: z.string().min(1).max(200), country, customer_type: z.enum(["personal", "business"]).default("personal") },
      async (input) => {
        const banks = await ask(undefined, (eb) => eb.listAspsps(input.country));
        const aspsp = banks.find((one) => one.name.toLowerCase() === input.bank.toLowerCase());
        if (!aspsp) throw new Refused(404, "unknown_bank");
        const seconds = Math.min(aspsp.maximum_consent_validity ?? CONSENT, CONSENT) - 60;
        const validUntil = new Date(Date.now() + seconds * 1_000);
        const login = { state: randomUUID(), bank: { name: aspsp.name, country: aspsp.country }, started: new Date().toISOString() };
        const { url } = await ask(aspsp.name, (eb) =>
          eb.startAuthorization({ aspsp, state: login.state, redirectUrl, validUntil, psuType: input.customer_type }),
        );
        await update((next) => (next.pending = login));
        return { url, redirect_url: redirectUrl, bank: aspsp.name, consent_valid_until: isoDate(validUntil) };
      },
    ],
    finish_consent: [
      { state: z.string().min(1).max(200), code: z.string().min(1).max(4_000) },
      async (input) => {
        // Taken before it is used, so it works once, also for two calls at the same time.
        const login = await update((next) => {
          const { pending } = next;
          if (pending?.state !== input.state || !isLive(pending)) throw new Refused(409, "unknown_login");
          delete next.pending;
          return pending;
        });
        const [eb, before] = [await client(), disconnects];
        const session = await eb.createSession(input.code).catch((error) => {
          if (!(error instanceof EnableBankingError)) throw error;
          throw new Refused(409, "login_failed", { bank: login.bank.name }, error.summary);
        });
        const saved = await update((next) => {
          if (disconnects !== before) return false;
          addSession(next, session);
          const old = Object.values(next.sessions).filter(
            ({ id, bank }) => id !== session.session_id && bank.name === session.aspsp.name && bank.country === session.aspsp.country,
          );
          for (const { id, bank } of old) {
            removeSession(next, id);
            (next.replaced ??= []).push({ id, name: bank.name });
          }
          return true;
        });
        if (!saved) {
          await end(session.session_id, login.bank.name);
          throw new Refused(409, "unknown_login");
        }
        for (const { id } of (await read()).replaced ?? []) forget(id);
        await endReplaced(false).catch(() => {}); // disconnect tries again
        return { bank: session.aspsp.name, accounts: session.accounts.length };
      },
    ],
  };

  async function answer(name, request) {
    const [shape, run] = calls[name];
    let input;
    try {
      input = z.strictObject(shape).parse(JSON.parse(await readBody(request)));
    } catch {
      throw new Refused(400, "invalid_input"); // never what was sent
    }
    return run(input);
  }

  return http.createServer(async (request, response) => {
    const name = request.url.slice(1);
    const send = (status, data) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(data && JSON.stringify(data));
    };
    if (name === "health") return send(200, { ok: true });
    const allowed = await may(request, name).catch(() => 503);
    if (allowed !== 200) return send(allowed);
    if (request.method !== "POST" || !Object.hasOwn(calls, name)) return send(404);
    const began = Date.now();
    let status = 200, data, cause; // prettier-ignore
    try {
      data = await answer(name, request);
    } catch (error) {
      if (error instanceof Refused) [status, data, cause] = [error.status, error.answer, error.cause];
      else [status, data, cause] = [500, { error: "failed" }, error.name];
    }
    send(status, data);
    log(JSON.stringify({ call: name, status, error: data.error, cause, ms: Date.now() - began, correlation_id: correlationId(request) }));
  });
}

async function readBody(request) {
  let sent = "";
  for await (const part of request.setEncoding("utf8")) if ((sent += part).length > MOST) throw new Error("too long");
  return sent;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { entra } = await import("./access.mjs");
  const { TENANT_ID, CLIENT_ID, CALLERS, VAULT_URL, REDIRECT_URL, PSU_IP } = process.env;
  if (!VAULT_URL || !REDIRECT_URL || !z.ipv4().safeParse(PSU_IP).success) throw new Error("VAULT_URL, REDIRECT_URL and PSU_IP are needed");
  createServer({
    may: entra({ tenant: TENANT_ID, audience: CLIENT_ID, callers: JSON.parse(CALLERS || "{}") }),
    store: keyVault(VAULT_URL),
    redirectUrl: REDIRECT_URL,
    psuIp: PSU_IP,
  }).listen(8080, () => console.log("ready"));
}
