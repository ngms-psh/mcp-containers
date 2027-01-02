// The whole way: a login here, over to the browser that holds it, and what the server can do with it there.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { afterEach, beforeEach, test } from "node:test";

import { chromium } from "playwright-core";

import { createFront } from "../front/front.mjs";
import { createLogins } from "../front/logins.mjs";
import { CODE, fakeSite, PASSWORD, SID, STOP, USER } from "./fake.mjs";
import { logIn } from "./login.mjs";
import { browserApp, createServer } from "./server.mjs";
import { SERVICES } from "./services.mjs";

const BANK = {
  allowed: ["bank.example", "bank.mitid.example"],
  starts: ["consent.bank.example"],
  mitid: "bank.mitid.example",
  name: "Example Bank",
  home: "consent.bank.example",
};
const UNKNOWN = "0f0e0d0c-1111-4222-8333-444455556666";
let site, open, log;
beforeEach(async () => {
  [open, log] = [[], []];
  site = await fakeSite();
});
afterEach(async () => {
  for (const server of open) await server.stop?.(), server.close(), server.closeAllConnections();
  site.close();
});

async function listen(server) {
  open.unshift(server);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${server.address().port}`;
}

// The first login is closed before the next is handed over, and that takes more than a second on a busy computer.
/** Both apps. `roles` is what each token may do in the browser's app. */
async function start({ roles = { mitid: ["hand_over"], server: ["browse"] }, holds = {}, reach = true } = {}) {
  const context = { ignoreHTTPSErrors: true };
  const logins = await listen(createLogins({ chromium, tunnel: site.tunnel, log: (line) => log.push(line), waitMs: 1_500, context: { ...context, extraHTTPHeaders: { "x-moved": "1" } }, ...holds }));
  const may = async (request, what) => (roles[request.headers.authorization?.slice(7)]?.includes(what) ? 200 : 403);
  const front = await listen(createFront({ may, logins, mcp: "http://127.0.0.1:1/mcp", tunnel: site.tunnel, check: "http://127.0.0.1:1/" }));
  const entra = await listen(http.createServer((_, response) => response.end('{"access_token":"mitid"}')));
  const env = { IDENTITY_ENDPOINT: entra, IDENTITY_HEADER: "h" };
  const mitid = await listen(createServer({
    may: async () => 200,
    run: { browser: (options) => logIn({ chromium, tunnel: site.tunnel, waitMs: 4_000, context, ...options }) },
    credentials: async () => ({ user: USER, password: PASSWORD }),
    browser: browserApp(reach ? front : "http://127.0.0.1:1", "api://browser", env, { readyMs: reach ? 20_000 : 1_000 }),
    services: { ...SERVICES, bank: BANK },
    log: (line) => log.push(line),
  })); // prettier-ignore
  const json = async (url, method = "GET", data, headers = {}) => {
    const answer = await fetch(url, { method, body: data && JSON.stringify(data), headers });
    const text = await answer.text();
    return { status: answer.status, ...(text.startsWith("{") && JSON.parse(text)) };
  };
  const server = { authorization: "Bearer server" };
  async function login(asked) {
    let now = await json(`${mitid}/login`, "POST", asked);
    for (const { id } = now; now.state !== "done"; now = await json(`${mitid}/login/${id}`)) {
      if (now.status >= 400) return now;
      if (now.state === "code") await json(`${mitid}/login/${id}/code`, "POST", { code: CODE });
      await new Promise((again) => setTimeout(again, 50));
    }
    return now;
  }
  /** One MCP session with the open login, as the server has it. */
  async function mcp(id) {
    const headers = { ...server, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const send = (body) => fetch(`${front}/login/${id}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
    const hello = await send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    await hello.text();
    if (!hello.ok) return hello.status;
    headers["mcp-session-id"] = hello.headers.get("mcp-session-id");
    await (await send({ method: "notifications/initialized" })).text();
    return async (name, given = {}) => (await send({ id: 2, method: "tools/call", params: { name, arguments: given } })).text();
  }
  const held = (id, method = "GET", headers = server) => json(`${front}/login/${id}`, method, undefined, headers);
  return { login, mcp, held, front, json, mitid };
}

function nothingLeaked(...said) {
  for (const secret of [USER, PASSWORD, CODE, SID, "medicin", "hemmelig-kode"]) assert.ok(!(log.join() + JSON.stringify(said)).includes(secret), secret);
}

test("the login goes on in the other browser, with everything it had", async () => {
  const { login, mcp, held } = await start();
  const done = await login({ service: "sundhed", keep: true });
  assert.deepEqual([done.ok, done.reason, done.logged_off], [true, null, null]);
  assert.equal(site.session, true);
  nothingLeaked(done);
  assert.ok(!log.join().includes(done.held));

  const use = await mcp(done.held);
  assert.match(await use("browser_snapshot"), /had local session indexed/);
  const link = /link \\"Medicinkort\\" \[ref=(\w+)\]/.exec(await use("browser_snapshot"))[1];
  assert.match(await use("browser_click", { target: link }), /Medicinkort/);
  // Another session goes on from the same page.
  assert.match(await (await mcp(done.held))("browser_snapshot"), /heading \\"Medicinkort/);
  assert.match(await use("browser_close"), /Not allowed/);

  const files = () => ["/dev/shm", "."].flatMap((dir) => readdirSync(dir, { recursive: true }).map(String)).filter((name) => /(^|\/)login-|playwright-mcp/.test(name));
  assert.ok(files().every((name) => name.startsWith("login-")) && files().length);
  assert.deepEqual(await held(done.held, "DELETE"), { status: 200, logged_off: true });
  assert.deepEqual(files(), []);
  assert.equal(site.session, false);
  assert.equal((await held(done.held)).status, 404);
  assert.equal(await mcp(done.held), 404);
  nothingLeaked();
});

test("the medicine card is read, and only the names of its fields are logged", async () => {
  const { login, front, held, json } = await start();
  const { held: id } = await login({ service: "sundhed", keep: true });
  const get = (what, token = "server") => json(`${front}/login/${id}/${what}`, "GET", undefined, { authorization: `Bearer ${token}` });
  const found = await get("read/medicine_card");
  assert.deepEqual(found, { status: 200, data: [{ Drug: "Hemmelig-medicin", Dosage: { Text: "1 tablet" } }] });
  const told = log.map((line) => JSON.parse(line)).find(({ read }) => read);
  assert.deepEqual([told.read, told.items, told.fields], ["medicine_card", 1, ["Drug", "Dosage", "Dosage.Text"]]);
  for (const secret of ["Hemmelig", "tablet", "made-here", SID]) assert.ok(!log.join().includes(secret), secret);

  site.card = '{"Ordinations": [{"Hemmelig-medicin": {"Text": "1 tablet"}}]}'; // a name can also be private
  await get("read/medicine_card");
  assert.deepEqual(JSON.parse(log.findLast((line) => line.includes("read"))).fields, ["Ordinations", "Ordinations.?", "Ordinations.?.Text"]);

  site.card = "<h1>Fejl</h1>";
  assert.equal((await get("read/medicine_card")).error, "not_json");
  for (const what of ["read/other", "read/medicine_card/x", "read/"]) assert.equal((await get(what)).status, 404, what);
  assert.equal((await get("read/medicine_card", "mitid")).status, 403);
  site.pages["www.sundhed.dk/borger/min-side/min-sundhedsjournal/medicinkortet/"] = () => "<h1>Ny side</h1>";
  const { error, no_call_seen } = await get("read/medicine_card");
  assert.deepEqual([error, no_call_seen], ["not_json", true]);
  assert.equal((await held(id, "DELETE")).logged_off, true);
  assert.equal((await get("read/medicine_card")).status, 404);
});

test("everything in the health record is read with one login", async () => {
  const { login, front, json } = await start();
  const { held: id } = await login({ service: "sundhed", keep: true });
  const all = { prescriptions: "prescriptions/", test_results: "svaroversigt", vaccinations: "effectuatedvaccinations/", referrals: "henvisninger" };
  for (const [what, path] of Object.entries(all)) {
    const found = await json(`${front}/login/${id}/read/${what}`, "GET", undefined, { authorization: "Bearer server" });
    assert.deepEqual(found, { status: 200, data: [{ Id: `Hemmelig-${path}` }] }, what);
  }
  assert.ok(!log.join().includes("Hemmelig"));
});

test("one thing in the health record is read by its ID, and test results by their dates", async () => {
  const { login, front, json } = await start();
  const { held: id } = await login({ service: "sundhed", keep: true });
  const get = (what) => json(`${front}/login/${id}/read/${what}`, "GET", undefined, { authorization: "Bearer server" });
  const api = "www.sundhed.dk/app/";
  const asked = [];
  const answers = (path, answer) => (site.pages[api + path] = (_, { query }) => (asked.push(query.toString()), JSON.stringify(answer)));
  answers("medicinkort2borger/api/v1/ordinations/17/details", { Cpr: "0101501234", Patient: 101501234, OrdinationId: 1010501234, Amount: 100, Note: "Til 010150-1234 &amp; co", Empty: null, SubstitutionAllowed: false });
  answers("vaccination/api/v1/effectuatedvaccinations/v-1/history", [{ Id: 3 }, { Id: 12 }, { Id: 4 }]);
  answers("vaccination/api/v1/effectuatedvaccinations/v-1/history/12", { Name: "newest" });
  answers("vaccination/api/v1/effectuatedvaccinations/v-2/history", []);
  answers("proevesvarportal/api/v1/svaroversigt", []);

  assert.deepEqual((await get("medicine?id=17")).data, { Patient: "[CPR]", OrdinationId: 1010501234, Amount: 100, Note: "Til [CPR] & co", SubstitutionAllowed: false });
  assert.deepEqual((await get("vaccination?id=v-1")).data, { Name: "newest" });
  assert.equal((await get("vaccination?id=v-2")).error, "no_such");
  assert.deepEqual((await get("test_results?from=2026-01-31&to=2026-02-28")).data, []);
  const dates = new URLSearchParams(asked.at(-1));
  assert.deepEqual([dates.get("fra"), dates.get("til")], ["2026-01-31T00:00:00", "2026-02-28T23:59:59"]);

  for (const wrong of ["medicine", "medicine?id=..%2F1", "medicine?id=1&from=2026-01-01", "medicine_card?id=1", "test_results?from=2026-13-01", "test_results?from=2026-02-02&to=2026-02-01"]) {
    assert.ok([400, 404].includes((await get(wrong)).status), wrong);
  }
  assert.ok(!log.join().includes("v-1") && !log.join().includes("2026-01-31"));
});

test("the page of a part is only opened once, and again when the site refuses", async () => {
  const { login, front, held, json } = await start({ holds: { stayMs: 1_000 } });
  const { held: id } = await login({ service: "sundhed", keep: true });
  const get = (what) => json(`${front}/login/${id}/read/${what}`, "GET", undefined, { authorization: "Bearer server" });
  const opened = (page) => site.asked.filter((address) => address.endsWith(page)).length;
  // It asks for something by itself, so the site does not log off.
  site.pages["www.sundhed.dk/app/minsideportal/api/v1/GetLoginInfo"] = () => "{}";
  while (!site.asked.includes("www.sundhed.dk/app/minsideportal/api/v1/GetLoginInfo")) await new Promise((again) => setTimeout(again, 100));
  await Promise.all([get("medicine_card"), get("prescriptions")]);
  assert.equal(opened("/medicinkortet/"), 1);

  site.session = false;
  site.card = "<h1>Log ind</h1>";
  assert.equal((await get("medicine_card")).error, "logged_off");
  assert.equal(opened("/medicinkortet/"), 2);
  await held(id, "DELETE");
});

test("a site is kept logged in with its own address, and one without an address is left alone", async () => {
  const keeps = (host) => ({ host, page: "/borger/min-side/", api: "/app/own/api/", takes: [], paths: [() => "/app/own/api/v1/still-here"] });
  const asked = () => site.asked.filter((address) => address.endsWith("/still-here")).length;
  const first = await start({ holds: { stayMs: 300, stays: [keeps("www.example.com")] } });
  const { held: one } = await first.login({ service: "sundhed", keep: true });
  await new Promise((again) => setTimeout(again, 2_500));
  assert.equal(asked(), 0);
  await first.held(one, "DELETE");

  const second = await start({ holds: { stayMs: 300, stays: [keeps("www.example.com"), keeps("www.sundhed.dk")] } });
  const { held: two } = await second.login({ service: "sundhed", keep: true });
  while (!asked()) await new Promise((again) => setTimeout(again, 100));
  await second.held(two, "DELETE");
});

test("a login is logged off after the longest time it was given, also while it is used", async () => {
  const { login, held, mitid, json } = await start({ holds: { minuteMs: 1_000 } });
  const lasts = async (id) => {
    for (const began = Date.now(); ; await new Promise((again) => setTimeout(again, 100))) if ((await held(id)).status === 404) return Date.now() - began;
  };
  const { held: short } = await login({ service: "sundhed", keep: true, longest_minutes: 3 });
  const time = await lasts(short);
  assert.ok(time > 1_000 && time < 8_000, `${time} ms`);
  const closed = () => log.findLast((line) => line.includes('"closed"'));
  for (const began = Date.now(); !closed() && Date.now() - began < 10_000; ) await new Promise((again) => setTimeout(again, 50)); // it is gone before it is logged off
  assert.equal(site.session, false);
  assert.equal(JSON.parse(closed()).why, "too_long");

  const { held: usual } = await login({ service: "sundhed", keep: true }); // the longest is then 120
  await new Promise((again) => setTimeout(again, 5_000));
  assert.equal((await held(usual)).status, 200);
  for (const wrong of [{ longest_minutes: 0 }, { longest_minutes: 481 }, { longest_minutes: 1.5 }, { longest_minutes: "60" }, { longest_minutes: 60, keep: false }]) {
    assert.equal((await json(`${mitid}/login`, "POST", { service: "sundhed", keep: true, ...wrong })).status, 400, JSON.stringify(wrong));
  }
});

test("a site that hangs does not stop the next question", async () => {
  const { login, front, json } = await start({ holds: { readMs: 3_000, waitMs: 4_000 } });
  const { held: id } = await login({ service: "sundhed", keep: true });
  const get = (what) => json(`${front}/login/${id}/read/${what}`, "GET", undefined, { authorization: "Bearer server" });
  site.pages["www.sundhed.dk/borger/min-side/min-sundhedsjournal/henvisninger/"] = () => "<script>window.fetch = () => new Promise(() => {});</script>"; // no answer comes
  const [slow, next] = await Promise.all([get("referrals"), get("medicine_card")]);
  assert.equal(slow.error, "too_slow");
  assert.equal(next.data.length, 1);
});

test("another site's login can't read the medicine card", async () => {
  const { login, front, json } = await start();
  const { held: id } = await login({ service: "bank", keep: true, start: "https://consent.bank.example/start" });
  const answer = await json(`${front}/login/${id}/read/medicine_card`, "GET", undefined, { authorization: "Bearer server" });
  assert.equal(answer.status, 404);
});

test("the open login only reaches the site's own addresses", async () => {
  const { login, mcp } = await start();
  const use = await mcp((await login({ service: "sundhed", keep: true })).held);
  for (const url of ["https://www.example.com/", "https://sundhed.dk.example/"]) assert.match(await use("browser_navigate", { url }), /ERR_TUNNEL_CONNECTION_FAILED/);
  assert.ok(!site.asked.some((address) => address.includes("example")));
});

test("the site does not accept the login in another browser", async () => {
  site.moves = false;
  const { login } = await start();
  const done = await login({ service: "sundhed", keep: true });
  assert.deepEqual([done.ok, done.reason, done.logged_off, done.held], [false, "not_handed_over", true, null]);
  assert.equal(site.session, false);
});

test("the other app does not answer, or does not let it in", async () => {
  for (const options of [{ reach: false }, { roles: { mitid: ["browse"] } }]) {
    const { login } = await start(options);
    const done = await login({ service: "sundhed", keep: true });
    assert.deepEqual([done.ok, done.reason, done.logged_off], [false, "not_handed_over", true]);
  }
});

test("a login that is stopped while it is handed over, or right after, does not stay open", async () => {
  const { login, held, json, mitid } = await start();
  const done = await login({ service: "sundhed", keep: true });
  await json(`${mitid}/login/${done.id}`, "DELETE");
  assert.equal((await held(done.held)).status, 404);
  assert.equal(site.session, false);

  let now = await json(`${mitid}/login`, "POST", { service: "sundhed", keep: true });
  const path = `${mitid}/login/${now.id}`;
  while (now.state !== "code") now = await json(path);
  // The other browser waits for this page, so it is stopped in the middle.
  let moved;
  const there = new Promise((resolve) => (moved = resolve));
  site.onMoved = () => moved();
  await json(`${path}/code`, "POST", { code: CODE });
  await there;
  await json(path, "DELETE");
  while (now.state !== "done") now = await json(path);
  assert.deepEqual([now.ok, now.reason, now.held], [false, "cancelled", null]);
  assert.match(log.join(), /"login":"closed","why":"another"/);
});

test("a login that nobody uses is logged off, and one that is used is not", async () => {
  const { login, mcp } = await start({ holds: { idleMs: 1_500 } });
  const use = await mcp((await login({ service: "sundhed", keep: true })).held);
  for (let i = 0; i < 6; i++) {
    await use("browser_snapshot");
    await new Promise((later) => setTimeout(later, 500));
  }
  assert.equal(site.session, true);
  await new Promise((later) => setTimeout(later, 5_000));
  assert.equal(site.session, false);
  assert.match(log.at(-1), /"why":"idle","logged_off":true/);
});

test("a login is not kept for ever, and a new one takes its place", async () => {
  const { login, held } = await start({ holds: { minuteMs: 50 } });
  const one = await login({ service: "sundhed", keep: true });
  const two = await login({ service: "sundhed", keep: true });
  assert.deepEqual([one.ok, one.reason, two.ok, two.reason], [true, null, true, null]);
  assert.equal((await held(one.held)).status, 404);
  assert.equal((await held(two.held)).status, 200);
  assert.match(log.join(), /"why":"another"/);
  await new Promise((later) => setTimeout(later, 9_000));
  assert.equal((await held(two.held)).status, 404);
  assert.match(log.at(-1), /"why":"too_long"/);
});

test("each app may only do its own part", async () => {
  const { front, json, held } = await start();
  const as = (name) => ({ authorization: `Bearer ${name}` });
  assert.equal((await json(`${front}/login`, "DELETE", undefined, as("mitid"))).status, 200);
  assert.equal((await json(`${front}/login`, "DELETE", undefined, as("server"))).status, 403);
  assert.equal((await json(`${front}/login`, "POST", {}, as("server"))).status, 403);
  for (const method of ["GET", "DELETE"]) assert.equal((await held(UNKNOWN, method, as("mitid"))).status, 403);
  assert.equal((await json(`${front}/login/${UNKNOWN}/mcp`, "POST", {}, as("mitid"))).status, 403);
  for (const path of ["/login/x", `/login/${UNKNOWN}/x`, `/login/${UNKNOWN}/mcp/x`, `/login/${UNKNOWN}?x`]) assert.equal((await json(front + path)).status, 404);
  site.up = false;
  assert.equal((await json(`${front}/login`, "DELETE", undefined, as("mitid"))).status, 503);
});

test("something that is not a login is refused", async () => {
  const { front, json } = await start();
  const good = { allowed: ["sundhed.dk"], address: "https://www.sundhed.dk/", state: { cookies: [], origins: [] }, session: {} };
  for (const wrong of [{ allowed: [] }, { allowed: ["dk"] }, { allowed: "sundhed.dk" }, { address: "https://www.example.com/" }, { address: "http://www.sundhed.dk/" },
    { state: "/etc/passwd" }, { session: null }, { check: { path: "https://example.com/", field: "x" } }, { logOff: "//www.example.com/" }, { stop: "https://www.sundhed.dk/x" }]) {
    assert.equal((await json(`${front}/login`, "POST", { ...good, ...wrong }, { authorization: "Bearer mitid" })).status, 400, JSON.stringify(wrong));
  } // prettier-ignore
});

test("another site: its own first address, no button before MitID, and a stop at the end", async () => {
  site.service = "Example Bank";
  const { login, mcp, held } = await start();
  const asked = { service: "bank", keep: true, start: "https://consent.bank.example/start?session=1", stop: STOP };
  const done = await login(asked);
  assert.deepEqual([done.ok, done.logged_off], [true, null]);
  assert.deepEqual(await held(done.held), { status: 200, stopped: null });
  const use = await mcp(done.held);
  const link = /link \\"Godkend\\" \[ref=(\w+)\]/.exec(await use("browser_snapshot"))[1];
  await use("browser_click", { target: link });
  await new Promise((later) => setTimeout(later, 500));
  assert.equal((await held(done.held)).stopped, `${STOP}?code=hemmelig-kode&state=s1`);
  assert.ok(!site.asked.some((address) => address.startsWith("app.example")));
  assert.deepEqual(await held(done.held, "DELETE"), { status: 200, logged_off: null });
  nothingLeaked();

  for (const wrong of [{ start: "https://www.example.com/" }, { start: "http://consent.bank.example/" }, { start: "https://bank.mitid.example/" }, { stop: "https://consent.bank.example/" }, { stop: "app" }, { keep: "yes" }, { keep: false }]) {
    assert.equal((await login({ ...asked, ...wrong })).status, 400, JSON.stringify(wrong));
  }
  assert.equal((await login({ service: "sundhed", start: "https://www.sundhed.dk/" })).status, 400);
  assert.equal((await login({ service: "bank" })).status, 400); // it has no first address of its own
});
