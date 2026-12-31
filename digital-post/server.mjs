// Reads a person's mail in Digital Post and e-Boks, over HTTP. Each call is a POST to its own name, with JSON
// in and out. `may` decides who can use which, see access.mjs. Mail is never saved or logged.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { digitalPost } from "./digital_post.mjs";
import { eBoks } from "./e_boks.mjs";
import { requests } from "./http.mjs";
import { createLogin } from "./login.mjs";
import { Refused } from "./refused.mjs";
import { keyVault } from "./vault.mjs";

const MOST = 10_000; // characters in a call
const KEPT = 60; // seconds that mailboxes and folders are used again

/** `store` is the key vault, and `secrets` are those of the e-Boks app. */
export function createServer({ may, store, secrets, fetch = globalThis.fetch, timeoutMs = 10_000, waitMs = 400, now = Date.now, log = console.log }) {
  const asks = requests({ fetch, timeoutMs, waitMs });
  const login = createLogin({ store, http: asks, secrets, now });
  const sources = { "digital-post": digitalPost({ login, http: asks }), "e-boks": eBoks({ login, http: asks, secrets, now }) };
  const known = new Map(); // only in memory

  /** From the service, or as it was a moment ago. Never from before another login. */
  async function kept(source, what) {
    await login.access();
    const [key, id] = [`${source} ${what}`, await login.current()];
    const found = known.get(key);
    if (found?.id === id && now() - found.at < KEPT * 1_000) return found.answer;
    const answer = await sources[source][what]();
    known.set(key, { id, answer, at: now() });
    return answer;
  }

  /** Asks one or all of them at the same time. One that fails says why, and the others still answer. */
  async function each(source, run, notes) {
    const one = async (name) => {
      const [data, error] = await run(name).then((data) => [data], (error) => [undefined, error]); // prettier-ignore
      if (!error) return { source: name, ...data };
      if (!(error instanceof Refused)) throw error;
      notes[name] = error.cause ? `${error.answer.error}: ${error.cause}` : error.answer.error;
      return { source: name, ...error.answer };
    };
    return { sources: await Promise.all((source ? [source] : Object.keys(sources)).map(one)) };
  }

  const source = z.enum(Object.keys(sources)).optional();
  const calls = {
    get_status: [
      { source },
      ({ source }, notes) =>
        each(
          source,
          async (name) => {
            const { about } = sources[name];
            let [mailboxes, error] = [[], undefined];
            if ((await login.status()).loggedIn) {
              try {
                mailboxes = await kept(name, "mailboxes");
              } catch (refused) {
                if (!(refused instanceof Refused)) throw refused;
                error = refused.answer.error;
                notes[name] = refused.cause ? `${error}: ${refused.cause}` : error;
              }
            }
            return { ...(await login.status()), mailboxes, ...about, ...(error && { error }) };
          },
          notes,
        ),
    ],
    list_folders: [
      { source },
      ({ source }, notes) => each(source, async (name) => ({ ...(await kept(name, "folders")), cacheTtlSeconds: KEPT }), notes),
    ],
    // For the web app, which may not see any mail, and not whose it is.
    connection_status: [
      {},
      async () => {
        const { status, lastRenewAt, eboksRegistered } = await login.status();
        const saved = !eboksRegistered && Boolean(await login.password.read());
        return {
          login: status,
          last_renewed: lastRenewAt,
          e_boks_registered: eboksRegistered,
          password_saved: saved,
          password_refused: !saved && Boolean((await login.device())?.refused),
        };
      },
    ],
    // The password for mobile access to e-Boks. It is used at once if there is a login, and otherwise after it.
    save_password: [
      { password: z.string().min(1).max(200) },
      async ({ password }, notes) => {
        await sources["e-boks"].savePassword(password);
        return register(notes);
      },
    ],
    start_login: [{}, async () => ({ url: await login.start() })],
    finish_login: [
      { state: z.string().min(1).max(200), code: z.string().min(1).max(4_000) },
      async (input, notes) => {
        await login.finish(input);
        return register(notes);
      },
    ],
    disconnect: [
      {},
      async () => {
        known.clear();
        await login.disconnect();
        return { ok: true };
      },
    ],
  };

  /** Digital Post works without it, so it is told, but nothing has failed. */
  async function register(notes) {
    try {
      await sources["e-boks"].ready();
      return { ok: true, e_boks_registered: true };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      notes["e-boks"] = error.cause ? `${error.answer.error}: ${error.cause}` : error.answer.error;
      return { ok: true, e_boks_registered: false, e_boks_error: error.answer.error };
    }
  }

  async function answer(name, request, notes) {
    const [shape, run] = calls[name];
    let input;
    try {
      input = z.strictObject(shape).parse(JSON.parse(await readBody(request)));
    } catch {
      throw new Refused(400, "invalid_input"); // never what was sent
    }
    return run(input, notes);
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
    const began = now();
    const notes = {}; // why a source failed, for the log
    let status = 200, data, cause; // prettier-ignore
    try {
      data = await answer(name, request, notes);
    } catch (error) {
      if (error instanceof Refused) [status, data, cause] = [error.status, error.answer, error.cause];
      else [status, data, cause] = [500, { error: "failed" }, error.name];
    }
    send(status, data);
    log(JSON.stringify({ call: name, status, error: data.error, cause, ...(Object.keys(notes).length && { sources: notes }), ms: now() - began }));
  });
}

async function readBody(request) {
  let sent = "";
  for await (const part of request.setEncoding("utf8")) if ((sent += part).length > MOST) throw new Error("too long");
  return sent;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { entra } = await import("./access.mjs");
  const { TENANT_ID, CLIENT_ID, CALLERS, VAULT_URL, DIGITAL_POST_CLIENT_SECRET, E_BOKS_CLIENT_SECRET } = process.env;
  if (!VAULT_URL || !DIGITAL_POST_CLIENT_SECRET || !E_BOKS_CLIENT_SECRET) {
    throw new Error("VAULT_URL, DIGITAL_POST_CLIENT_SECRET and E_BOKS_CLIENT_SECRET are needed");
  }
  createServer({
    may: entra({ tenant: TENANT_ID, audience: CLIENT_ID, callers: JSON.parse(CALLERS || "{}") }),
    store: keyVault(VAULT_URL),
    secrets: { digitalPost: DIGITAL_POST_CLIENT_SECRET, eBoks: E_BOKS_CLIENT_SECRET },
  }).listen(8080, () => console.log("ready"));
}
