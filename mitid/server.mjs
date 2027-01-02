// The login over HTTP. `may` decides who can use what, see access.mjs. It holds one login at a
// time, and the code is only kept until it is typed in.
import { randomUUID } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

import { entra } from "./access.mjs";
import { within } from "./gate.mjs";
import { CODE_TRIES, logIn } from "./login.mjs";
import { logInByHttp } from "./login_http.mjs";
import { SERVICES } from "./services.mjs";
import { documents } from "./terms.mjs";

const ANSWER = 3; // minutes to type the code or answer about new terms, when the caller does not tell or it is not 1 to ANSWER_MAX
const ANSWER_MAX = 10; // minutes that can be told
const ALONE_MS = 60_000; // nobody asks how it goes any more
const KEEP_MS = 300_000; // the result
const LONGEST_MAX = 480; // minutes that a login can stay open, the same as in ../browser/logins.mjs
const LIMITS = [[3, 60_000], [30, 3_600_000]]; // logins begun, in case a caller goes in circles
const REFUSED_MS = 600_000; // no login after CODE_TRIES refused codes in a row, because three lock the person's MitID for a while
const REFUSED = ["wrong_code", "expired_code"];
const AUTO = "auto"; // without a browser, which is the fallback
const PAST_CODE = ["password", "identity", "home", "hand_over", "off"]; // steps that MitID only gets to with a right code

/** The random ID of the phone call that the caller is in, so that one search finds all that was logged about it. */
const correlationId = (request) => /^[a-z]{10}$/.exec(request.headers["x-correlation-id"])?.[0];
const passOn = (correlation) => correlation && { "X-Correlation-Id": correlation };

/** A token for the app's own identity. */
async function identity(resource, env) {
  const address = `${env.IDENTITY_ENDPOINT}?${new URLSearchParams({ "api-version": "2019-08-01", resource })}`;
  const answer = await fetch(address, { headers: { "X-IDENTITY-HEADER": env.IDENTITY_HEADER }, signal: AbortSignal.timeout(10_000) });
  if (!answer.ok) throw new Error("no token");
  return (await answer.json()).access_token;
}

/** The login from the key vault, as `{"user": "...", "password": "..."}`. Null when there is none. */
export function keyVault(vault, env = process.env) {
  return async () => {
    const found = await fetch(`${vault.replace(/\/$/, "")}/secrets/mitid?api-version=7.4`, {
      headers: { Authorization: `Bearer ${await identity("https://vault.azure.net", env)}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (found.status === 404) return null;
    if (!found.ok) throw new Error("no secret");
    try {
      const { user, password } = JSON.parse((await found.json()).value);
      return user && password ? { user, password } : null;
    } catch {
      return null; // it has been deleted
    }
  };
}

/**
 * Gives an open login to the app with ../browser, which holds it (logins.mjs). `ready` wakes that app
 * and ends the login it may have, while the person finds the code. `give` sends the login once and never again: if the answer is
 * lost, `drop` ends the login there, and it is logged off here.
 */
export function browserApp(url, resource, env = process.env, { readyMs = 90_000, giveMs = 60_000 } = {}) {
  const address = `${url.replace(/\/$/, "")}/login`;
  const call = async (method, ms, correlation, body) =>
    fetch(address, { method, body, headers: { Authorization: `Bearer ${await identity(resource, env)}`, ...passOn(correlation) }, signal: AbortSignal.timeout(ms) });
  const ready = async (correlation) => {
    for (const end = Date.now() + readyMs; Date.now() < end; await new Promise((again) => setTimeout(again, 500))) {
      const status = await call("DELETE", readyMs, correlation).then((answer) => answer.status, () => 0); // prettier-ignore
      if (status === 200) return true;
      if (status === 401 || status === 403) break;
    }
    return false;
  };
  const drop = (correlation) => call("DELETE", giveMs, correlation).catch(() => {});
  const give = async (login, correlation) => {
    try {
      const answer = await call("POST", giveMs, correlation, JSON.stringify(login));
      return answer.ok ? (await answer.json()).id : null;
    } catch {
      await drop(correlation);
      return null;
    }
  };
  return { ready, give, drop };
}

/**
 * Gives the one-time code of a login to the app with ../digital-post, which began it. It works once, so it is only
 * sent once. What comes back when it is used stays there, and here we only learn whether it worked, or if it helps to
 * log in again.
 */
export function postApp(url, resource, env = process.env, { giveMs = 90_000 } = {}) {
  return async ({ state, code }, correlation) => {
    const answer = await fetch(`${url.replace(/\/$/, "")}/finish_login`, {
      method: "POST",
      body: JSON.stringify({ state, code }),
      headers: { Authorization: `Bearer ${await identity(resource, env)}`, "Content-Type": "application/json", ...passOn(correlation) },
      signal: AbortSignal.timeout(giveMs),
    });
    const { error = "no_answer" } = answer.ok ? { error: null } : await answer.json().catch(() => ({}));
    return error && (["login_failed", "unknown_login"].includes(error) ? "not_handed_over" : "service_down");
  };
}

/** The ways to log in. None of them ever goes on to another by itself, see `goesOn`. */
export const methods = (always) => ({
  browser: (options) => logIn({ ...always, ...options }),
  http: ({ handOver, finish, ...options }) => logInByHttp({ tunnel: always.tunnel, ...options }),
});

/** With the way `auto`, a login without a browser can go on with one, once, and only before the person is asked for a code: when a site did
 *  not answer, or answered in a way that we don't know. Never when MitID gave an error of its own (`refused`), or a site
 *  said no, because that is not for us to get around. Nor when it was about new terms, which are for the person. */
const goesOn = ({ reason, refused, terms, saw }) => !refused && !terms && ["no_page", "changed"].includes(reason) && ![401, 403, 429].includes(saw?.status);

/** `run` has the ways to log in by their names, each with everything but the service, the credentials and the code. `browser` can hold a login that stays open. `finish` has,
 *  for each service with `app`, what takes its one-time code. */
export function createServer({ may, run, credentials, check, browser, readTerms = async () => ({ missing: "no way to get it" }), finish = {}, services = SERVICES, log = console.log, minuteMs = 60_000, aloneMs = ALONE_MS, clock = Date.now }) {
  let now = null; // the login that runs, or the last one
  let begun = []; // when the logins of the last hour began
  let refused = 0; // codes in a row, also from one login to the next
  let refusedAt = 0;

  function count(more) {
    refused += more;
    refusedAt = clock();
  }

  function begin(name, method, keep, terms, minutes, more, correlation) {
    now?.stop.abort();
    const login = { id: randomUUID(), correlation, state: "starting", attempt: 0, accepted: 0, tries: Math.max(1, CODE_TRIES - refused), last: null, stop: new AbortController(), asked: Date.now(), began: Date.now() };
    const alone = setInterval(() => Date.now() - login.asked > aloneMs && login.stop.abort(), 1_000);
    const answerMs = minutes * minuteMs;
    const askForCode = (attempt, last) => {
      Object.assign(login, { state: "code", attempt, last });
      if (REFUSED.includes(last)) count(1);
      login.typed = false;
      return new Promise((resolve) => {
        const timer = setTimeout(() => login.give(null), answerMs);
        login.give = (code) => {
          clearTimeout(timer);
          login.give = null;
          login.state = "checking";
          login.typed = Boolean(code);
          resolve(code);
        };
        login.stop.signal.addEventListener("abort", () => login.give?.(null), { once: true });
      });
    };
    const askForTerms = (given) => {
      Object.assign(login, { state: "terms", terms: given });
      return new Promise((resolve) => {
        const timer = setTimeout(() => login.decide(null), answerMs);
        login.moreTime = () => timer.refresh(); // longer, for somebody who asks what the terms say
        login.decide = (yes) => {
          clearTimeout(timer);
          Object.assign(login, { decide: null, terms: null, document: null, state: "checking" }); // the terms are not kept
          resolve(yes);
        };
        login.stop.signal.addEventListener("abort", () => login.decide?.(null), { once: true });
      });
    };
    const service = { ...services[name], ...more };
    (async () => {
      let result;
      let used = method === AUTO ? "http" : method;
      try {
        const found = await credentials();
        const ready = keep && found && browser.ready(correlation);
        const { signal } = login.stop;
        // The site may log both off if the login before is ended after the new one is logged on.
        let asked = false; // from then on it never goes on to another way
        const askWhenReady = async (attempt, last) => {
          asked = true;
          await ready;
          return signal.aborted ? null : askForCode(attempt, last);
        };
        const askAboutTerms = async (given) => {
          asked = true;
          return signal.aborted ? null : askForTerms(given);
        };
        const handOver = async (open) => {
          // Once more, because that app can have gone to sleep while the person found the code.
          if (!(await ready) || signal.aborted || !(await browser.ready(correlation)) || signal.aborted) return null;
          const id = await browser.give(open, correlation);
          if (id && signal.aborted) await browser.drop(correlation);
          return signal.aborted ? null : id;
        };
        const logInWith = (way) => run[(used = way)]({ service, credentials: found, askForCode: askWhenReady, askForTerms: terms ? askAboutTerms : undefined, accepted: () => login.accepted++, handOver: keep ? handOver : undefined, finish: finish[name] && ((code) => finish[name](code, correlation)), tries: login.tries, signal });
        result = found ? await logInWith(used) : { ok: false, reason: "no_login" };
        if (method === AUTO && !result.ok && !asked && !signal.aborted && goesOn(result)) {
          const { ok, ...first } = result;
          const seconds = Math.round((Date.now() - login.began) / 100) / 10;
          result = { ...(await logInWith("browser")), switched: { ...first, seconds } }; // the log tells why
        }
      } catch {
        result = { ok: false, reason: "failed", step: "login" };
      }
      clearInterval(alone);
      if (REFUSED.includes(result.reason)) count(1);
      else if (result.reason === "locked") count(CODE_TRIES);
      else if (PAST_CODE.includes(result.step)) refused = 0;
      else if (login.typed) count(1); // MitID may have refused it before we saw the answer
      login.state = "done";
      login.result = result;
      setTimeout(() => now === login && (now = null), KEEP_MS).unref();
      Object.assign(login, { method: used });
      log(JSON.stringify({ service: name, method: used, ...(method === AUTO && { auto: true }), codes: login.attempt, ...result, ...(result.held && { held: true }), correlation_id: correlation }));
    })();
    return login;
  }

  const shown = ({ id, state, attempt, accepted, tries, last, method, result }) => ({
    id,
    state,
    ...(accepted && { terms_accepted: accepted }),
    ...(state === "code" && { attempt, of: tries, last }),
    ...(result && { method, ok: result.ok, reason: result.reason ?? null, logged_off: result.loggedOff ?? null, times: result.times ?? {}, held: result.held ?? null, error_code: result.errorCode ?? null, site: result.site ?? null }),
  });

  async function answer(request) {
    const [, root, id, what, ...more] = new URL(request.url, "http://x").pathname.split("/");
    const { method } = request;
    if (method === "GET" && root === "health" && id === undefined) return [200, { ok: true }];
    if (root !== "login" || more.length) return [404];
    if (method === "POST" && id === undefined) {
      const { service, method: way = "browser", keep = false, terms = false, start, stop, longest_minutes: longest, answer_minutes: answer } = await body(request);
      if (!Object.hasOwn(services, service ?? "")) return [400];
      if (typeof way !== "string" || !(way === AUTO || Object.hasOwn(run, way))) return [400];
      if (way !== "browser" && (!services[service].http || keep)) return [400];
      if (start !== undefined && !isIn(start, services[service].starts ?? [])) return [400];
      if (!start && !services[service].start) return [400];
      if (services[service].app && (keep || !finish[service])) return [400];
      if (typeof terms !== "boolean") return [400];
      if (typeof keep !== "boolean" || (keep && !browser)) return [400];
      if (stop !== undefined && (!keep || !isHttps(stop) || isIn(stop, services[service].allowed))) return [400];
      if (longest !== undefined && !(keep && Number.isInteger(longest) && longest >= 1 && longest <= LONGEST_MAX)) return [400];
      const minutes = Number.isInteger(answer) && answer >= 1 && answer <= ANSWER_MAX ? answer : ANSWER;
      if (refused >= CODE_TRIES && clock() - refusedAt < REFUSED_MS) return [423];
      const since = (ms) => begun.filter((time) => clock() - time < ms);
      if (LIMITS.some(([most, ms]) => since(ms).length >= most)) return [429];
      begun = since(LIMITS.at(-1)[1]);
      begun.push(clock());
      now = begin(service, way, keep, terms, minutes, { ...(start && { start }), ...(stop && { stop }), ...(longest && { longest }) }, correlationId(request));
      return [202, shown(now)];
    }
    const login = now;
    if (!login || login.id !== id) return [404];
    login.asked = Date.now();
    if (method === "GET" && what === undefined) return [200, shown(login)];
    if (method === "DELETE" && what === undefined) {
      login.stop.abort();
      if (login.result?.held) await browser.drop(login.correlation);
      return [204];
    }
    if (method === "POST" && what === "code") {
      const { code } = await body(request);
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) return [400];
      if (!login.give) return [409];
      login.give(code);
      return [202, shown(login)];
    }
    if (method === "GET" && what === "terms") {
      const { terms } = login;
      if (!terms) return [409];
      login.moreTime();
      login.document ??= readTerms(terms, login.stop.signal); // once, also when two ask
      let document = await login.document;
      if (document.missing) {
        log(JSON.stringify({ terms: terms.kind, document: { expected: "a PDF or a page at mitid.dk", got: document.missing }, correlation_id: login.correlation }));
        login.document = document = null; // it is tried again the next time
      }
      return [200, { title: terms.title, summary: terms.summary, consent: terms.consent, document }];
    }
    if (method === "POST" && what === "terms") {
      const { accept } = await body(request);
      if (typeof accept !== "boolean") return [400];
      if (!login.decide) return [409];
      login.decide(accept);
      return [202, shown(login)];
    }
    return [404];
  }

  /** The tunnel's own test of the WireGuard file. It only answers inside the app. */
  async function test(request, response) {
    const chunks = [];
    let size = 0;
    for await (const part of request) {
      if ((size += part.length) > 8_192) return response.writeHead(413).end();
      chunks.push(part);
    }
    const answer = await fetch(check, { method: "POST", body: Buffer.concat(chunks), signal: AbortSignal.timeout(60_000) });
    const text = await answer.text();
    response.writeHead(answer.status, { "Content-Type": answer.headers.get("content-type") ?? "text/plain" });
    response.end(text);
  }

  return http.createServer(async (request, response) => {
    const checks = check && request.method === "POST" && request.url === "/check";
    if (request.url !== "/health") {
      const allowed = await may(request, checks ? "check" : "login").catch(() => 503);
      if (allowed !== 200) return response.writeHead(allowed).end();
    }
    if (checks) return test(request, response).catch(() => response.writeHead(502).end());
    let status, data;
    try {
      [status, data] = await answer(request);
    } catch {
      status = 400; // never what was sent
    }
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(data && JSON.stringify(data));
  });
}

function isHttps(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, port, username, password } = new URL(value);
  return protocol === "https:" && !port && !username && !password;
}

const isIn = (value, hosts) => isHttps(value) && within(new URL(value).hostname, hosts);

async function body(request) {
  let sent = "";
  for await (const part of request) {
    sent += part;
    if (sent.length > 4_000) throw new Error("too long");
  }
  return JSON.parse(sent) ?? {};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { chromium } = await import("playwright-core");
  const tunnel = process.env.TUNNEL || "http://127.0.0.1:3128";
  createServer({
    may: entra({ tenant: process.env.TENANT_ID, audience: process.env.CLIENT_ID, callers: JSON.parse(process.env.CALLERS || "{}") }),
    run: methods({ chromium, tunnel }),
    credentials: keyVault(process.env.VAULT_URL),
    browser: process.env.BROWSER_URL && browserApp(process.env.BROWSER_URL, process.env.BROWSER_RESOURCE),
    finish: process.env.DIGITAL_POST_URL ? { eboks: postApp(process.env.DIGITAL_POST_URL, process.env.DIGITAL_POST_RESOURCE) } : {},
    readTerms: documents({ tunnel }),
    check: process.env.CHECK || "http://127.0.0.1:8081/check",
  }).listen(8080, () => console.log("ready"));
}
