import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "node:test";

import { chromium } from "playwright-core";

import { CODE, fakeSite, PASSWORD, USER } from "./fake.mjs";
import { TERMS } from "./fake_api.mjs";
import { browserApp, createServer, keyVault, methods, postApp } from "./server.mjs";
import { SERVICES } from "./services.mjs";

const open = [];
afterEach(() => open.splice(0).forEach((server) => (server.close(), server.closeAllConnections())));

async function listen(server) {
  open.push(server);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${server.address().port}`;
}

/** The server with a login that asks for codes until one is right. */
async function start(options = {}) {
  const log = [];
  const runs = [];
  const run = async (given) => {
    runs.push(given);
    let last = null;
    for (let attempt = 1; attempt <= given.tries; attempt++) {
      const code = await given.askForCode(attempt, last);
      if (given.signal.aborted) return { ok: false, reason: "cancelled" };
      if (!code) return { ok: false, reason: "no_code" };
      if (code === CODE) return { ok: true, loggedOff: true, step: "off", words: [], times: { ready: 1 } };
      last = "wrong_code";
    }
    return { ok: false, reason: last };
  };
  const credentials = async () => ({ user: USER, password: PASSWORD });
  const url = await listen(createServer({ may: async () => 200, run: { browser: run, http: run }, credentials, log: (line) => log.push(line), ...options }));
  const call = async (method, path, data, headers = {}) => {
    const answer = await fetch(url + path, { method, headers, body: data && JSON.stringify(data) });
    const text = await answer.text();
    return { status: answer.status, text, ...(text && JSON.parse(text)) };
  };
  const until = async (id, state) => {
    for (;;) {
      const now = await call("GET", `/login/${id}`);
      if (now.state === state) return now;
      await new Promise((again) => setTimeout(again, 10));
    }
  };
  return { call, until, log, runs };
}

test("a login with one wrong code", async () => {
  const { call, until, log, runs } = await start();
  const { status, id } = await call("POST", "/login", { service: "sundhed" });
  assert.equal(status, 202);
  const first = await until(id, "code");
  assert.deepEqual([first.attempt, first.of, first.last], [1, 2, null]);
  assert.equal((await call("POST", `/login/${id}/code`, { code: "000000" })).status, 202);
  const second = await until(id, "code");
  assert.deepEqual([second.attempt, second.last], [2, "wrong_code"]);
  await call("POST", `/login/${id}/code`, { code: CODE });
  const done = await until(id, "done");
  assert.deepEqual([done.ok, done.reason, done.logged_off], [true, null, true]);
  assert.deepEqual(runs[0].service, SERVICES.sundhed);
  assert.equal(log.length, 1);
  for (const secret of [USER, PASSWORD, CODE, "000000"]) assert.ok(!(log[0] + done.text).includes(secret));
});

test("only six digits, only when they are asked for", async () => {
  const { call, until } = await start();
  const { id } = await call("POST", "/login", { service: "sundhed" });
  await until(id, "code");
  for (const code of ["12345", "1234567", "12345a", 123456, null]) {
    assert.equal((await call("POST", `/login/${id}/code`, { code })).status, 400);
  }
  await call("POST", `/login/${id}/code`, { code: CODE });
  await until(id, "done");
  assert.equal((await call("POST", `/login/${id}/code`, { code: CODE })).status, 409);
});

test("no other services, addresses or logins", async () => {
  const { call, runs } = await start();
  for (const service of ["example", "https://example.com", "constructor", undefined]) {
    assert.equal((await call("POST", "/login", { service })).status, 400);
  }
  for (const path of ["/", "/login/x", "/health/x", "/login/x/code"]) {
    assert.equal((await call("GET", path)).status, 404);
  }
  assert.equal((await call("GET", "/health")).status, 200);
  assert.equal(runs.length, 0);
});

test("nothing but /health answers without access", async () => {
  const asked = [];
  let answer = 403;
  const may = async (_request, what) => (asked.push(what), answer);
  const { call, runs } = await start({ may, check: "http://127.0.0.1:1/check" });
  const id = "0f0e0d0c-1111-4222-8333-444455556666";
  const all = [["POST", "/login"], ["GET", `/login/${id}`], ["DELETE", `/login/${id}`], ["POST", `/login/${id}/code`], ["GET", "/x"], ["GET", "/health?x"], ["POST", "/check"]]; // prettier-ignore
  for (answer of [401, 403]) for (const [method, path] of all) assert.equal((await call(method, path)).status, answer);
  assert.deepEqual(asked.slice(0, 7), ["login", "login", "login", "login", "login", "login", "check"]);
  assert.equal((await call("GET", "/health")).status, 200);
  const broken = await start({ may: () => Promise.reject(new Error("no keys")) });
  assert.equal((await broken.call("POST", "/login", { service: "sundhed" })).status, 503);
  assert.equal(runs.length + broken.runs.length, 0);
});

test("a new login stops the one before", async () => {
  const { call, until, log } = await start();
  const one = await call("POST", "/login", { service: "sundhed" });
  await until(one.id, "code");
  const two = await call("POST", "/login", { service: "sundhed" });
  await until(two.id, "code");
  assert.match(log[0], /cancelled/);
  assert.equal((await call("GET", `/login/${one.id}`)).status, 404);
  assert.equal((await call("DELETE", `/login/${two.id}`)).status, 204);
  assert.equal((await until(two.id, "done")).reason, "cancelled");
});

test("3 logins a minute and 30 an hour, whoever asks and however they went", async () => {
  let time = 0;
  const { call, runs } = await start({ clock: () => time });
  const login = async () => (await call("POST", "/login", { service: "sundhed" })).status;
  for (let i = 0; i < 3; i++) assert.equal(await login(), 202);
  assert.equal(await login(), 429);
  assert.equal((await call("POST", "/login", { service: "example" })).status, 400);
  for (time = 60_000; time < 28 * 60_000; time += 60_000) assert.equal(await login(), 202);
  assert.equal(await login(), 429);
  await new Promise((soon) => setTimeout(soon, 20));
  assert.equal(runs.length, 30);
  time = 3_600_000;
  assert.equal(await login(), 202);
});

test("two refused codes in a row give a pause, also from one login to the next", async () => {
  let time = 0;
  const { call, until } = await start({ clock: () => time });
  /** Types the codes, and gives the state or the status that it ends with. */
  const login = async (...codes) => {
    time += 60_000;
    const { status, id } = await call("POST", "/login", { service: "sundhed" });
    if (status !== 202) return status;
    let now;
    for (const [i, code] of codes.entries()) {
      do now = await until(id, "code"); while (now.attempt !== i + 1); // prettier-ignore
      await call("POST", `/login/${id}/code`, { code });
    }
    if (codes.length < now.of && codes.at(-1) !== CODE) {
      do now = await until(id, "code"); while (now.attempt !== codes.length + 1); // prettier-ignore
      await call("DELETE", `/login/${id}`);
    }
    return { ...(await until(id, "done")), of: now.of };
  };
  assert.equal((await login("111111", CODE)).ok, true); // a right code starts the count again
  assert.equal((await login("111111")).reason, "cancelled");
  const next = await login("222222");
  assert.deepEqual([next.of, next.reason], [1, "wrong_code"]);
  assert.equal(await login(), 423);
  time += 600_000;
  const after = await login("333333"); // only one at a time until a code is right
  assert.deepEqual([after.of, after.reason], [1, "wrong_code"]);
  assert.equal(await login(), 423);
  time += 600_000;
  assert.equal((await login(CODE)).ok, true);
  assert.equal((await login("111111", CODE)).of, 2);
});

test("a code counts as refused when the login stops before MitID has answered", async () => {
  const run = async ({ askForCode, signal }) => {
    await askForCode(1, null);
    await new Promise((stop) => signal.addEventListener("abort", stop));
    return { ok: false, reason: "cancelled", step: "code" };
  };
  const { call, until } = await start({ run: { browser: run } });
  for (const status of [202, 202, 423]) {
    const { id, status: got } = await call("POST", "/login", { service: "sundhed" });
    assert.equal(got, status);
    if (got === 423) return;
    await until(id, "code");
    await call("POST", `/login/${id}/code`, { code: "111111" });
    await call("DELETE", `/login/${id}`);
    await until(id, "done");
  }
});

test("it stops when nobody types the code, or nobody asks any more", async () => {
  const slow = await start({ minuteMs: 10 });
  const { id } = await slow.call("POST", "/login", { service: "sundhed" });
  assert.equal((await slow.until(id, "done")).reason, "no_code");
  const longer = await slow.call("POST", "/login", { service: "sundhed", answer_minutes: 10 });
  const began = Date.now();
  assert.equal((await slow.until(longer.id, "done")).reason, "no_code");
  assert.ok(Date.now() - began >= 80, "it waits as long as it is told");
  const wrong = await slow.call("POST", "/login", { service: "sundhed", answer_minutes: 10_000 });
  assert.equal((await slow.until(wrong.id, "done")).reason, "no_code"); // after the usual 3
  const left = await start({ aloneMs: 100 });
  await left.call("POST", "/login", { service: "sundhed" });
  await new Promise((later) => setTimeout(later, 1_300));
  assert.match(left.log[0], /cancelled/);
});

test("without a user ID and password there is no login", async () => {
  const none = await start({ credentials: async () => null });
  const one = await none.call("POST", "/login", { service: "sundhed" });
  assert.equal((await none.until(one.id, "done")).reason, "no_login");
  const broken = await start({ credentials: () => Promise.reject(new Error(PASSWORD)) });
  const two = await broken.call("POST", "/login", { service: "sundhed" });
  assert.equal((await broken.until(two.id, "done")).reason, "failed");
  assert.ok(!broken.log[0].includes(PASSWORD));
});

test("no code is asked for until the other browser has ended the login before", async () => {
  let ended;
  const browser = { ready: () => new Promise((resolve) => (ended = resolve)) };
  const { call, until } = await start({ browser });
  const { id } = await call("POST", "/login", { service: "sundhed", keep: true });
  await new Promise((later) => setTimeout(later, 50));
  assert.equal((await call("GET", `/login/${id}`)).state, "starting");
  ended(true);
  assert.equal((await until(id, "code")).attempt, 1);

  const stopped = await call("POST", "/login", { service: "sundhed", keep: true });
  await new Promise((later) => setTimeout(later, 50));
  await call("DELETE", `/login/${stopped.id}`);
  ended(true);
  assert.equal((await until(stopped.id, "done")).ok, false);
});

test("the user ID and password come from the key vault with the app's own identity", async () => {
  let value, status = 200; // prettier-ignore
  const vault = await listen(
    http.createServer((request, response) => {
      const url = new URL(request.url, "http://x");
      if (url.pathname === "/token") {
        assert.equal(request.headers["x-identity-header"], "h");
        return response.end(JSON.stringify({ access_token: "t" }));
      }
      assert.equal(url.pathname, "/secrets/mitid");
      assert.equal(request.headers.authorization, "Bearer t");
      response.writeHead(status).end(JSON.stringify({ value }));
    }),
  );
  const read = keyVault(`${vault}/`, { IDENTITY_ENDPOINT: `${vault}/token`, IDENTITY_HEADER: "h" });
  value = JSON.stringify({ user: USER, password: PASSWORD });
  assert.deepEqual(await read(), { user: USER, password: PASSWORD });
  value = "deleted";
  assert.equal(await read(), null);
  status = 404;
  assert.equal(await read(), null);
  status = 403;
  await assert.rejects(read);
});

test("the tunnel's test is passed on as it is, and nothing else", async () => {
  const seen = [];
  let status = 200;
  const tunnel = await listen(
    http.createServer(async (request, response) => {
      let sent = "";
      for await (const part of request) sent += part;
      seen.push([request.method, request.url, sent]);
      response.writeHead(status, { "Content-Type": "application/json" }).end('{"works":true}');
    }),
  );
  const { call } = await start({ check: `${tunnel}/check` });
  assert.deepEqual((await call("POST", "/check")).works, true);
  status = 503;
  assert.equal((await call("POST", "/check", { a: 1 })).status, 503);
  assert.deepEqual(seen, [["POST", "/check", ""], ["POST", "/check", '{"a":1}']]);
  for (const path of ["/check/x", "/check?x=1", "/status"]) assert.equal((await call("POST", path)).status, 404);
  assert.equal((await call("GET", "/check")).status, 404);
  assert.equal(seen.length, 2);
  const without = await start({ check: "http://127.0.0.1:1/check" });
  assert.equal((await without.call("POST", "/check")).status, 502);
});

test("the login to e-Boks begins at the address it is given, and only when its one-time code has somewhere to go", async () => {
  const start_ = "https://gateway.digitalpost.dk/auth/oauth/authorize?state=s1";
  const asked = { service: "eboks", start: start_ };
  assert.equal((await (await start()).call("POST", "/login", asked)).status, 400);
  const finish = { eboks: async () => "given" };
  const { call, until, runs } = await start({ finish, browser: {} });
  for (const wrong of [{ service: "eboks" }, { ...asked, keep: true }, { ...asked, start: "https://evil.example/" }]) {
    assert.equal((await call("POST", "/login", wrong)).status, 400);
  }
  const { id } = await call("POST", "/login", asked);
  await until(id, "code");
  assert.deepEqual([runs[0].service.start, await runs[0].finish({ code: "c1" })], [start_, "given"]);
  await call("DELETE", `/login/${id}`);
});

test("the one-time code goes to our own app, and only whether it worked comes back", async () => {
  const sent = [];
  let [status, answer] = [200, { ok: true }];
  const app = await listen(
    http.createServer(async (request, response) => {
      if (request.method === "GET") return response.end('{"access_token":"mine"}');
      let text = "";
      for await (const part of request) text += part;
      sent.push([request.url, request.headers.authorization, JSON.parse(text)]);
      response.writeHead(status).end(JSON.stringify(answer));
    }),
  );
  const give = postApp(app + "/", "api://digital-post", { IDENTITY_ENDPOINT: app, IDENTITY_HEADER: "x" });
  assert.equal(await give({ state: "s1", code: "c1" }), null);
  assert.deepEqual(sent, [["/finish_login", "Bearer mine", { state: "s1", code: "c1" }]]);
  for (const [error, reason] of [["login_failed", "not_handed_over"], ["unknown_login", "not_handed_over"], ["service_unavailable", "service_down"], [undefined, "service_down"]]) {
    [status, answer] = [500, { error }];
    sent.length = 0;
    assert.equal(await give({ state: "s1", code: "c1" }), reason);
    assert.equal(sent.length, 1); // never again by itself
  }
});

test("the ID of the phone call is in the log, and the other apps get it too", async () => {
  const got = [];
  const other = await listen(
    http.createServer((request, response) => {
      const token = request.url.startsWith("/token");
      if (!token) got.push([request.method, request.url, request.headers["x-correlation-id"]]);
      response.writeHead(200, { "Content-Type": "application/json" }).end(token ? '{"access_token":"t"}' : '{"id":"held"}');
    }),
  );
  const env = { IDENTITY_ENDPOINT: `${other}/token`, IDENTITY_HEADER: "x" };
  const run = async ({ handOver, finish }) => {
    if (finish) return { ok: !(await finish({ state: "s", code: "c" })) };
    return { ok: true, held: await handOver({}) };
  };
  const { call, until, log } = await start({ run: { browser: run }, browser: browserApp(other, "r", env), finish: { eboks: postApp(other, "r", env) } });
  const id = { "X-Correlation-Id": "bcdfghjkmn" };
  const one = await call("POST", "/login", { service: "sundhed", keep: true }, id);
  await until(one.id, "done");
  await call("DELETE", `/login/${one.id}`);
  const two = await call("POST", "/login", { service: "eboks", start: SERVICES.eboks.starts.map((host) => `https://${host}/`)[0] }, id);
  await until(two.id, "done");
  // It is woken again right before it gets the login.
  assert.deepEqual(got, [["DELETE", "/login"], ["DELETE", "/login"], ["POST", "/login"], ["DELETE", "/login"], ["POST", "/finish_login"]].map((call) => [...call, "bcdfghjkmn"]));
  assert.deepEqual(log.map((line) => JSON.parse(line).correlation_id), ["bcdfghjkmn", "bcdfghjkmn"]);
});

test("each way to log in is only itself", async () => {
  for (const method of ["http", "browser"]) {
    const site = await fakeSite();
    let browsers = 0;
    const counted = { launch: (options) => (browsers++, chromium.launch(options)) };
    const run = methods({ chromium: counted, tunnel: site.tunnel, waitMs: 8_000, context: { ignoreHTTPSErrors: true } });
    const http = run.http;
    run.http = (options) => http({ trust: { rejectUnauthorized: false }, ...options });
    const { call, until, log } = await start({ run });
    const { id } = await call("POST", "/login", { service: "sundhed", method });
    await until(id, "code");
    await call("POST", `/login/${id}/code`, { code: CODE });
    assert.equal((await until(id, "done")).ok, true);
    assert.equal(JSON.parse(log[0]).method, method);
    const requests = site.asked.filter((one) => one.endsWith("/initialize")).length;
    assert.deepEqual([browsers, requests], method === "http" ? [0, 1] : [1, 0]);
    site.close();
  }
});

test("a way to log in that is not known, or that the service does not have, is refused", async () => {
  const { call, runs } = await start({ browser: {} });
  for (const more of [{ method: "automatic" }, { method: "toString" }, { method: null }, { method: ["http"] }, { method: "http", keep: true }, { method: "auto", keep: true }, { service: "nordea", method: "auto", start: "https://enablebanking.com/x" }, { service: "nordea", method: "http", start: "https://enablebanking.com/x" }])
    assert.equal((await call("POST", "/login", { service: "sundhed", ...more })).status, 400, JSON.stringify(more));
  assert.equal(runs.length, 0);
});

test("refused codes count together, whichever way they were typed", async () => {
  const { call, until } = await start();
  for (const method of ["http", "browser"]) {
    const { id } = await call("POST", "/login", { service: "sundhed", method });
    await until(id, "code");
    await call("POST", `/login/${id}/code`, { code: "000000" });
    if (method === "http") await until(id, "code");
    await call("DELETE", `/login/${id}`);
    await until(id, "done");
  }
  assert.equal((await call("POST", "/login", { service: "sundhed", method: "http" })).status, 423);
});

test("a login that may use both goes on with the browser once, before the code", async () => {
  const stopped = { ok: false, step: "user", times: {} };
  const cases = [
    [{ reason: "no_page" }, "browser"],
    [{ reason: "changed", unexpected: "form", saw: { status: 200 } }, "browser"],
    ...["program_refused", "locked", "wrong_user", "wrong_address", "terms", "unknown_error", "no_code_display", "ended_by_mitid", "no_network", "failed"].map((reason) => [{ reason }, "http"]),
    [{ reason: "changed", refused: true, saw: { status: 200 } }, "http"],
    [{ reason: "no_page", refused: true, saw: { status: 503 } }, "http"],
    ...[401, 403, 429].map((status) => [{ reason: "changed", saw: { status } }, "http"]),
  ];
  for (const [why, used] of cases) {
    const ran = [];
    const run = {
      http: async () => (ran.push("http"), { ...stopped, ...why }),
      browser: async ({ askForCode }) => (ran.push("browser"), (await askForCode(1, null)) === CODE ? { ok: true, loggedOff: true, step: "off", times: {} } : stopped),
    };
    const { call, until, log } = await start({ run });
    const { id } = await call("POST", "/login", { service: "sundhed", method: "auto" });
    if (used === "browser") {
      await until(id, "code");
      await call("POST", `/login/${id}/code`, { code: CODE });
    }
    const done = await until(id, "done");
    const logged = JSON.parse(log[0]);
    assert.deepEqual([done.method, done.ok, logged.method, logged.auto, log.length], [used, used === "browser", used, true, 1], JSON.stringify(why));
    assert.deepEqual(ran, used === "browser" ? ["http", "browser"] : ["http"]);
    assert.equal(logged.switched?.reason, used === "browser" ? why.reason : undefined);
    assert.equal(typeof logged.switched?.seconds, used === "browser" ? "number" : "undefined");
  }
});

test("a login that may use both stays without a browser once the code is asked for, or it is stopped", async () => {
  for (const stop of [false, true]) {
    let browsers = 0;
    const run = {
      http: async ({ askForCode, signal }) => {
        if (!stop) await askForCode(1, null);
        else await new Promise((resolve) => signal.addEventListener("abort", resolve));
        return { ok: false, reason: "no_page", step: "code", times: {} };
      },
      browser: async () => (browsers++, { ok: true, times: {} }),
    };
    const { call, until, log } = await start({ run });
    const { id } = await call("POST", "/login", { service: "sundhed", method: "auto" });
    if (stop) await call("DELETE", `/login/${id}`);
    else {
      await until(id, "code");
      await call("POST", `/login/${id}/code`, { code: CODE });
    }
    await until(id, "done");
    assert.deepEqual([browsers, log.length], [0, 1]);
  }
});

test("a login that goes on with the browser counts as one", async () => {
  const run = { http: async () => ({ ok: false, reason: "no_page", times: {} }), browser: async () => ({ ok: false, reason: "no_page", times: {} }) };
  const { call, until } = await start({ run });
  for (let i = 0; i < 3; i++) {
    const { status, id } = await call("POST", "/login", { service: "sundhed", method: "auto" });
    assert.equal(status, 202);
    assert.equal((await until(id, "done")).method, "browser");
  }
  assert.equal((await call("POST", "/login", { service: "sundhed", method: "auto" })).status, 429);
});

/** The server with the real ways to log in, against the made-up MitID. */
async function startReal(t, options = {}) {
  const site = await fakeSite();
  t.after(() => site.close());
  const run = methods({ chromium, tunnel: site.tunnel, waitMs: 4_000, context: { ignoreHTTPSErrors: true } });
  const { http } = run;
  run.http = (given) => http({ trust: { rejectUnauthorized: false }, ...given });
  return { site, ...(await start({ run, ...options })) };
}

test("the caller asks the person about new terms, and can read them", async (t) => {
  const done = async (answer, more = {}) => {
    const { site, call, until, log } = await startReal(t, { minuteMs: 133, ...more });
    site.terms = [TERMS];
    const given = { service: "sundhed", method: "auto", terms: true };
    const { id } = await call("POST", "/login", given);
    await until(id, "terms");
    await answer({ id, call });
    return { id, site, call, until, log };
  };
  const document = { type: "text/plain", text: "Alt om vilkår" };
  const read = [];
  const readTerms = async (terms) => (read.push(terms.link), document);
  const yes = await done(async ({ id, call }) => {
    for (let i = 0; i < 4; i++) { // each time gives more time to answer
      await new Promise((later) => setTimeout(later, 150));
      const { status, text, ...found } = await call("GET", `/login/${id}/terms`);
      assert.deepEqual([status, found], [200, { title: TERMS.title.text, summary: TERMS.summary, consent: "Jeg accepterer", document }]);
    }
    for (const accept of ["ja", 1, undefined]) assert.equal((await call("POST", `/login/${id}/terms`, { accept })).status, 400);
    assert.equal((await call("POST", `/login/${id}/terms`, { accept: true })).status, 202);
  }, { readTerms });
  assert.equal((await yes.until(yes.id, "code")).terms_accepted, 1);
  assert.deepEqual([read, yes.site.accepted], [[TERMS.link.url], [TERMS.type]]);
  assert.equal((await yes.call("GET", `/login/${yes.id}/terms`)).status, 409); // they are not kept
  await yes.call("POST", `/login/${yes.id}/code`, { code: CODE });
  const { ok, method } = await yes.until(yes.id, "done");
  assert.deepEqual([ok, method], [true, "http"]);
  assert.ok(!yes.log.join().includes("hemmelig"));
  // A no and no answer stop it, and it never goes on with the browser.
  for (const answer of [({ id, call }) => call("POST", `/login/${id}/terms`, { accept: false }), async () => {}]) {
    const no = await done(answer);
    const { reason, method } = await no.until(no.id, "done");
    assert.deepEqual([reason, method, no.site.accepted], ["terms", "http", []]);
  }
});

test("a caller that can't ask about terms is told why the login stopped", async (t) => {
  const { site, call, until } = await startReal(t);
  site.terms = [TERMS];
  assert.equal((await call("POST", "/login", { service: "sundhed", terms: "ja" })).status, 400);
  const { id } = await call("POST", "/login", { service: "sundhed", method: "http" });
  assert.equal((await until(id, "done")).reason, "terms");
});

test("terms that we do not know never go on with the browser, and a missing document is in the log", async (t) => {
  const { site, call, until, log } = await startReal(t);
  site.terms = [{ ...TERMS, type: "<b>" }];
  const begin = () => call("POST", "/login", { service: "sundhed", method: "auto", terms: true });
  const { id } = await begin();
  const { reason, method, terms_accepted } = await until(id, "done");
  assert.deepEqual([reason, method, terms_accepted], ["changed", "http", undefined]);
  site.terms = [TERMS];
  const next = await begin();
  await until(next.id, "terms");
  assert.equal((await call("GET", `/login/${next.id}/terms`)).document, null);
  assert.equal(JSON.parse(log.at(-1)).document.got, "no way to get it");
  await call("DELETE", `/login/${next.id}`);
  await until(next.id, "done");
});
