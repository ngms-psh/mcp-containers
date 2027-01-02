import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { PASSWORD, PRIVATE, SECRETS, fakePost, fakeVault } from "./fake.mjs";
import { createServer } from "./server.mjs";
import { keyVault } from "./vault.mjs";

const open = [];
afterEach(() => open.splice(0).forEach((one) => one.close()));

const MINUTE = 60_000;
const TOKEN = "POST digitalpost.dk/auth/oauth/token";
const MAILBOXES = "GET gateway.digitalpost.dk/apis/v1/mailboxes/";
const USER_TOKEN = "POST digitalpostproxy.e-boks.dk/loginservice/v2/connect/usertoken";
const E_TOKEN = "POST oauth-dk.e-boks.com/1/connect/token";
const E_FOLDERS = "GET mobile-api-dk.e-boks.com/2/mail/folders";
const VERIFY = "POST mobile-api-dk.e-boks.com/2/user/mobileaccess/password/verify";
const DEVICE = "PUT mobile-api-dk.e-boks.com/2/user/current/device";

/** The real server in front of made-up services. `connected` has logged in and registered with e-Boks. */
async function start({ may = async () => 200, connected = true, ...options } = {}) {
  const [post, vault] = [await fakePost(), await fakeVault()];
  open.push(post, vault);
  const [log, clock] = [[], { now: Date.now() }];
  const begin = async () => {
    const server = createServer({
      may,
      store: keyVault(vault.url, vault.env, 1),
      secrets: SECRETS,
      fetch: post.fetch,
      timeoutMs: 300,
      waitMs: 1,
      now: () => clock.now,
      log: (line) => log.push(line),
      ...options,
    });
    await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
    open.push({ close: () => (server.close(), server.closeAllConnections()) });
    return `http://127.0.0.1:${server.address().port}`;
  };
  let url = await begin();
  const call = async (name, data = {}, method = "POST", headers = {}) => {
    const answer = await fetch(`${url}/${name}`, { method, headers, body: method === "POST" ? JSON.stringify(data) : undefined });
    const text = await answer.text();
    return { status: answer.status, data: text && JSON.parse(text) };
  };
  const logIn = async () => call("finish_login", post.mitId((await call("start_login")).data.url));
  if (connected) {
    await call("save_password", { password: PASSWORD });
    assert.deepEqual((await logIn()).data, { ok: true, e_boks_registered: true });
  }
  post.asked.length = 0;
  return { post, vault, log, clock, call, logIn, again: async () => (url = await begin()) };
}
const by = ({ data }) => Object.fromEntries(data.sources.map((one) => [one.source, one]));
const errors = (answer) => Object.fromEntries(Object.entries(by(answer)).map(([name, { error }]) => [name, error]));

test("one login opens the folders of both", async () => {
  const { call } = await start();
  const answer = await call("list_folders");
  assert.equal(answer.status, 200);
  assert.deepEqual(by(answer), {
    "digital-post": {
      source: "digital-post",
      mailbox: { id: "mb-1", ownerType: "CITIZEN", ownerName: "Erna Eksempel" },
      folders: [
        { id: "f-in", name: "Indbakke", folderType: "INBOX", parentFolderId: null },
        { id: "f-tax", name: "Skat 2026", folderType: "USER_DEFINED", parentFolderId: "f-in" },
      ],
      cacheTtlSeconds: 60,
    },
    "e-boks": {
      source: "e-boks",
      mailbox: { id: "e-boks", ownerType: "CITIZEN", ownerName: "Erna Eksempel" },
      folders: [
        { id: "7", name: "Indbakke", folderType: "inbox", parentFolderId: null },
        { id: "8", name: "Bank", folderType: "folder", parentFolderId: "7" },
        { id: "9", name: "Papirkurv", folderType: "deleteditems", parentFolderId: null },
      ],
      cacheTtlSeconds: 60,
    },
  });
});

test("only the source that is asked for is asked", async () => {
  const { call, post } = await start();
  assert.deepEqual(Object.keys(by(await call("list_folders", { source: "digital-post" }))), ["digital-post"]);
  assert.ok(post.asked.length && post.asked.every((what) => what.includes("digitalpost.dk/")));
});

test("the status says whose mailbox it is, and leaves out those of companies", async () => {
  const { call } = await start();
  const answer = await call("get_status");
  for (const one of answer.data.sources) {
    assert.deepEqual([one.loggedIn, one.status, one.eboksRegistered, one.refreshFailures, one.username], [true, "ok", true, 0, null]);
    assert.deepEqual(one.mailboxes.map((box) => box.ownerName), ["Erna Eksempel"]);
    assert.ok(Date.parse(one.accessExpiresAt) > Date.parse(one.lastRenewAt));
  }
  assert.deepEqual(Object.values(by(answer)).map((one) => one.readOnly), [true, false]);
});

test("nothing is asked before there is a login", async () => {
  const { call, post } = await start({ connected: false });
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": "login_required", "e-boks": "login_required" });
  assert.equal(by(await call("get_status"))["digital-post"].status, "anonymous");
  assert.deepEqual(post.asked, []);
});

test("the login is still there when the app has been turned off", async () => {
  const { call, post, again } = await start();
  await again();
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": undefined, "e-boks": undefined });
  assert.ok(!post.asked.includes(DEVICE));
});

test("the access is renewed by itself, once for everyone who asks", async () => {
  const { call, post, clock } = await start();
  clock.now += 19 * MINUTE; // it ends after 20
  const renewed = new Date(clock.now).toISOString();
  await Promise.all([call("list_folders"), call("list_folders"), call("get_status")]);
  assert.equal(post.asked.filter((what) => what === TOKEN).length, 1);
  assert.equal(by(await call("get_status"))["e-boks"].lastRenewAt, renewed);
});

test("an access that a service refuses too early is renewed", async () => {
  const { call, post } = await start();
  post.access.clear();
  post.eBoks.clear();
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": undefined, "e-boks": undefined });
});

test("a user token for e-Boks is never used twice", async () => {
  const { call, post, clock } = await start();
  clock.now += 6 * MINUTE;
  await Promise.all([call("list_folders", { source: "e-boks" }), call("get_status", { source: "e-boks" })]);
  assert.equal(post.asked.filter((what) => what === E_TOKEN).length, 1);
});

test("a login that is over needs a new code, and says so also after the app has been off", async () => {
  const { call, post, clock, again, logIn } = await start();
  clock.now += 30 * MINUTE;
  post.refresh.clear();
  const over = { "digital-post": "login_required", "e-boks": "login_required" };
  assert.deepEqual(errors(await call("list_folders")), over);
  await again();
  post.asked.length = 0;
  assert.deepEqual(errors(await call("list_folders")), over);
  assert.deepEqual([by(await call("get_status"))["e-boks"].status, post.asked], ["login_required", []]);
  // The device is still known, so the password is not needed again.
  assert.deepEqual((await logIn()).data, { ok: true, e_boks_registered: true });
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": undefined, "e-boks": undefined });
});

test("a service that is down never leads to a new login", async () => {
  const { call, post, clock } = await start();
  clock.now += 30 * MINUTE;
  for (const reply of [[500, {}], [503, "<html>"], [429, {}], () => new Promise(() => {})]) {
    post.replies[TOKEN] = reply;
    const code = reply[0] === 429 ? "rate_limited" : "service_unavailable";
    for (let n = 0; n < 4; n += 1) assert.equal(errors(await call("list_folders"))["digital-post"], code);
  }
  post.replies = {};
  assert.equal(errors(await call("list_folders"))["digital-post"], undefined);
});

test("a login that is refused without a reason counts as lost after the third time", async () => {
  const { call, post, clock } = await start();
  clock.now += 30 * MINUTE;
  post.replies[TOKEN] = [400, {}];
  const got = [];
  for (let n = 0; n < 3; n += 1) got.push(errors(await call("list_folders", { source: "digital-post" }))["digital-post"]);
  assert.deepEqual(got, ["service_unavailable", "service_unavailable", "login_required"]);
});

test("a login that is refused for another reason than being over is not lost", async () => {
  const { call, post, clock } = await start();
  clock.now += 30 * MINUTE;
  post.replies[TOKEN] = [401, { error: "invalid_client" }];
  for (let n = 0; n < 4; n += 1) assert.equal(errors(await call("list_folders"))["digital-post"], "service_changed");
  post.replies = {};
  assert.equal(errors(await call("list_folders"))["digital-post"], undefined);
});

test("one of them can fail alone", async () => {
  const { call, post, clock } = await start();
  const ask = async () => ((clock.now += 2 * MINUTE), errors(await call("list_folders")));
  post.replies[E_FOLDERS] = [500, {}];
  assert.deepEqual(await ask(), { "digital-post": undefined, "e-boks": "service_unavailable" });
  post.replies = { [E_FOLDERS]: [200, { something: "Skat 2026" }] };
  assert.deepEqual(await ask(), { "digital-post": undefined, "e-boks": "service_changed" });
  post.replies = { [MAILBOXES]: [429, {}] };
  assert.deepEqual(await ask(), { "digital-post": "rate_limited", "e-boks": undefined });
  const status = by(await call("get_status"));
  assert.deepEqual([status["digital-post"].status, status["digital-post"].error], ["ok", "rate_limited"]);
});

test("a short error is tried again", async () => {
  const { call, post } = await start();
  let times = 0;
  post.replies[MAILBOXES] = () => (times++ ? undefined : [502, {}]);
  assert.equal(errors(await call("list_folders"))["digital-post"], undefined);
});

test("someone without a mailbox in Digital Post", async () => {
  const { call, post } = await start();
  post.replies[MAILBOXES] = [200, { mailboxes: [] }];
  assert.equal(errors(await call("list_folders"))["digital-post"], "no_mailbox");
  assert.deepEqual(by(await call("get_status"))["digital-post"].mailboxes, []);
});

test("nobody's mail is shown when it could be another person's", async () => {
  const { call, post } = await start();
  const one = { ownerType: "CITIZEN", ownerName: "En Anden" };
  post.replies[MAILBOXES] = [200, { mailboxes: [{ id: "mb-2", ...one }, { id: "mb-1", ...one }] }];
  assert.equal(errors(await call("list_folders"))["digital-post"], "several_mailboxes");
  assert.equal(by(await call("get_status"))["digital-post"].error, "several_mailboxes");
});

test("a code from the login works once, and only for the login that is going on", async () => {
  const { call, post } = await start({ connected: false });
  const old = post.mitId((await call("start_login")).data.url);
  const sent = post.mitId((await call("start_login")).data.url);
  assert.deepEqual((await call("finish_login", old)).data, { error: "unknown_login" });
  const answers = await Promise.all([call("finish_login", sent), call("finish_login", sent)]);
  assert.deepEqual(answers.map((one) => one.data.error).sort(), ["unknown_login", undefined]);
});

test("after a login the log has whether each of them lets us in, and how many mailboxes", async () => {
  const { log } = await start();
  const [line] = log.map((one) => JSON.parse(one)).filter(({ call }) => call === "finish_login");
  assert.deepEqual(line.sources, { "digital-post": "1 mailboxes", "e-boks": "1 mailboxes" });
});

test("a login has worked also when the first look at the mail fails", async () => {
  const { post, log, logIn } = await start({ connected: false });
  post.replies[MAILBOXES] = [403, {}];
  assert.deepEqual((await logIn()).data, { ok: true, e_boks_registered: false, e_boks_error: "not_set_up" });
  assert.deepEqual(JSON.parse(log.at(-1)).sources, { "digital-post": "service_unavailable: mailboxes answered 403", "e-boks": "not_set_up" });
});

test("a login must be finished within a quarter of an hour", async () => {
  const { call, post, clock } = await start({ connected: false });
  const sent = post.mitId((await call("start_login")).data.url);
  clock.now += 16 * MINUTE;
  assert.deepEqual((await call("finish_login", sent)).data, { error: "unknown_login" });
});

test("a code that Digital Post refuses, and a login that is still going when it is down", async () => {
  const { call, post, log } = await start({ connected: false });
  const begin = async () => post.mitId((await call("start_login")).data.url);
  assert.deepEqual((await call("finish_login", { ...(await begin()), code: "wrong" })).data, { error: "login_failed" });
  for (const [said, cause] of [[{ error: "invalid_client" }, "login answered 400 invalid_client"], [{}, "login answered 400"], [{ error: "Example Person" }, "login answered 400"]]) {
    post.replies[TOKEN] = [400, said];
    await call("finish_login", await begin());
    assert.equal(JSON.parse(log.at(-1)).cause, cause);
  }
  post.replies[TOKEN] = [503, {}];
  assert.deepEqual((await call("finish_login", await begin())).data, { error: "service_unavailable" });
});

test("a login can begin before the app turns off, and end after", async () => {
  const { call, post, again } = await start({ connected: false });
  const sent = post.mitId((await call("start_login")).data.url);
  await again();
  assert.equal((await call("finish_login", sent)).status, 200);
});

test("the password for e-Boks can come after the login, and is purged when it has been used", async () => {
  const { call, vault, logIn } = await start({ connected: false });
  assert.deepEqual((await logIn()).data, { ok: true, e_boks_registered: false, e_boks_error: "not_set_up" });
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": undefined, "e-boks": "not_set_up" });
  assert.deepEqual((await call("save_password", { password: PASSWORD })).data, { ok: true, e_boks_registered: true });
  assert.deepEqual([Object.keys(vault.secrets), Object.keys(vault.versions)], [["digital-post"], ["digital-post"]]);
  assert.ok(!JSON.stringify(vault).includes(PASSWORD));
});

test("a wrong password is tried once, and then a new one is needed", async () => {
  const { call, post, logIn } = await start({ connected: false });
  await call("save_password", { password: "wrong" });
  assert.equal((await logIn()).data.e_boks_error, "password_refused");
  assert.equal(errors(await call("list_folders"))["e-boks"], "password_refused");
  assert.equal(post.asked.filter((what) => what === VERIFY).length, 1);
  assert.deepEqual((await call("connection_status")).data.password_refused, true);
  assert.equal((await call("save_password", { password: PASSWORD })).data.e_boks_registered, true);
});

test("the password is kept until e-Boks knows the device", async () => {
  const { call, post, logIn } = await start({ connected: false });
  await call("save_password", { password: PASSWORD });
  post.replies[DEVICE] = [500, {}];
  assert.equal((await logIn()).data.e_boks_error, "service_unavailable");
  assert.equal((await call("connection_status")).data.password_saved, true);
  post.replies = {};
  assert.equal(errors(await call("list_folders"))["e-boks"], undefined);
  assert.deepEqual(Object.values(post.devices), ["rsa"]);
});

/** The next answer waits until it is let go. Gives when it was asked for, and how to let it go. */
function hold(post, what, reply) {
  let go;
  const free = new Promise((then) => (go = () => then(reply)));
  const reached = new Promise((there) => (post.replies[what] = () => (delete post.replies[what], there(), free)));
  return { reached, go };
}

test("a wrong new password does not take a device that works", async () => {
  const { call } = await start();
  assert.deepEqual((await call("save_password", { password: "wrong" })).data, { ok: true, e_boks_registered: true, e_boks_error: "password_refused" });
  assert.equal(errors(await call("list_folders"))["e-boks"], undefined);
  assert.deepEqual((await call("connection_status")).data.password_refused, true);
  assert.deepEqual((await call("save_password", { password: PASSWORD })).data, { ok: true, e_boks_registered: true });
  assert.deepEqual((await call("connection_status")).data.password_refused, false);
});

test("a new password brings back a device that was removed at e-Boks", async () => {
  const { call, post } = await start();
  post.devices = {};
  assert.equal(errors(await call("list_folders"))["e-boks"], "service_unavailable");
  await call("save_password", { password: PASSWORD });
  assert.equal(errors(await call("list_folders"))["e-boks"], undefined);
});

test("a right password that is saved while a wrong one is tried is not lost", async () => {
  const { call, post, logIn } = await start({ connected: false });
  await logIn();
  const { reached, go } = hold(post, VERIFY, [403, {}]);
  const wrong = call("save_password", { password: "wrong" });
  await reached;
  const right = call("save_password", { password: PASSWORD });
  await new Promise((then) => setTimeout(then, 20));
  go();
  assert.equal((await wrong).data.e_boks_error, "password_refused");
  assert.deepEqual((await right).data, { ok: true, e_boks_registered: true });
});

test("a device that e-Boks knows is not forgotten when the password can't be purged", async () => {
  const { call, vault, logIn, again } = await start({ connected: false });
  await call("save_password", { password: PASSWORD });
  vault.stuck = true;
  assert.deepEqual((await logIn()).data, { ok: true, e_boks_registered: true, e_boks_error: "key_vault_unavailable" });
  await again();
  vault.stuck = false;
  assert.equal(errors(await call("list_folders"))["e-boks"], undefined);
  assert.deepEqual(Object.keys(vault.secrets), ["digital-post"]);
});

test("the web app sees how it is connected, but not whose mail it is", async () => {
  const { call, logIn, clock } = await start({ connected: false });
  const status = async () => (await call("connection_status")).data;
  const none = { login: "anonymous", last_renewed: null, e_boks_registered: false, password_saved: false, password_refused: false };
  assert.deepEqual(await status(), none);
  await call("save_password", { password: PASSWORD });
  assert.deepEqual(await status(), { ...none, password_saved: true });
  await logIn();
  assert.deepEqual(await status(), { ...none, login: "ok", last_renewed: new Date(clock.now).toISOString(), e_boks_registered: true });
});

test("disconnect forgets everything, and it can be connected again", async () => {
  const { call, vault, logIn } = await start();
  await call("list_folders");
  assert.deepEqual((await call("disconnect")).data, { ok: true });
  assert.deepEqual([vault.secrets, vault.versions, vault.deleted], [{}, {}, {}]);
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": "login_required", "e-boks": "login_required" });
  await call("save_password", { password: PASSWORD });
  assert.equal((await logIn()).data.e_boks_registered, true);
});

test("a login that ends after a disconnect is not saved", async () => {
  const { call, post, vault } = await start({ connected: false });
  const sent = post.mitId((await call("start_login")).data.url);
  let go;
  const reached = new Promise((there) => (post.replies[TOKEN] = () => (there(), new Promise((then) => (go = then)))));
  const finishing = call("finish_login", sent);
  await reached;
  await call("disconnect");
  go();
  assert.deepEqual((await finishing).data, { error: "unknown_login" });
  assert.deepEqual(vault.secrets, {});
});

test("nothing that was begun before a disconnect is saved after it", async () => {
  const { call, post, vault, logIn } = await start({ connected: false });
  await logIn();
  const { reached, go } = hold(post, DEVICE, [200, {}]);
  const saving = call("save_password", { password: PASSWORD });
  await reached;
  await call("disconnect");
  go();
  await saving;
  assert.deepEqual([vault.secrets, vault.versions], [{}, {}]);
});

test("someone who asks during a disconnect does not bring the login back", async () => {
  const { call, vault, clock } = await start();
  vault.wait = 20;
  const leaving = call("disconnect");
  const during = [];
  for (let n = 0; n < 8; n += 1) during.push(call("connection_status"), await new Promise((then) => setTimeout(then, 10)));
  assert.equal((await leaving).status, 200);
  await Promise.all(during);
  clock.now += 30 * MINUTE;
  assert.equal((await call("connection_status")).data.login, "anonymous");
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": "login_required", "e-boks": "login_required" });
  assert.deepEqual(vault.secrets, {});
});

test("a slow read from the key vault does not bring back what was removed", async () => {
  const { call, vault, again } = await start();
  await again();
  let go;
  vault.slowReads.push(new Promise((then) => (go = then)));
  const asking = call("connection_status");
  await new Promise((then) => setTimeout(then, 30));
  assert.equal((await call("disconnect")).status, 200);
  go();
  await asking;
  assert.equal((await call("connection_status")).data.login, "anonymous");
});

test("a disconnect that is not finished says so, and can be tried again", async () => {
  const { call, vault } = await start();
  vault.stuck = true;
  for (let n = 0; n < 2; n += 1) assert.deepEqual((await call("disconnect")).data, { error: "key_vault_unavailable" });
  vault.stuck = false;
  assert.deepEqual((await call("disconnect")).data, { ok: true });
  assert.deepEqual(vault.versions, {});
});

test("a renewed login that can't be saved still works, and is saved the next time", async () => {
  const { call, post, vault, clock, again } = await start();
  const renew = (to) => {
    post.refresh = new Set([to]); // the one before it no longer works
    post.access.add("access-new");
    return [200, { access_token: "access-new", refresh_token: to, expires_in: 1_200 }];
  };
  clock.now += 30 * MINUTE;
  vault.failures = 3;
  post.replies[TOKEN] = () => renew("refresh-second");
  assert.equal(errors(await call("list_folders"))["digital-post"], undefined);
  assert.equal(vault.failures, 0);
  post.replies = {};
  clock.now += 30 * MINUTE;
  assert.equal(errors(await call("list_folders"))["digital-post"], undefined);
  await again();
  assert.equal(errors(await call("list_folders"))["digital-post"], undefined);
});

test("a new login is not lost because the old one was refused at the same time", async () => {
  const { call, post, clock, logIn } = await start();
  clock.now += 30 * MINUTE;
  let go;
  const renewal = (there) => () => (delete post.replies[TOKEN], there(), new Promise((then) => (go = () => then([400, { error: "invalid_grant" }]))));
  const reached = new Promise((there) => (post.replies[TOKEN] = renewal(there)));
  const asking = call("list_folders", { source: "digital-post" });
  await reached;
  assert.equal((await logIn()).status, 200);
  go();
  await asking;
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": undefined, "e-boks": undefined });
});

test("a secret that was deleted but not purged is in nobody's way", async () => {
  const { call, vault } = await start({ connected: false });
  vault.deleted["e-boks-password"] = 2;
  assert.equal((await call("save_password", { password: PASSWORD })).status, 200);
  assert.equal(vault.secrets["e-boks-password"], PASSWORD);
});

test("a login is saved also when the key vault stumbles, and is not said to work when it is down", async () => {
  const { call, vault, logIn, again } = await start({ connected: false });
  await call("start_login");
  vault.failures = 1;
  assert.equal((await logIn()).status, 200);
  await again();
  vault.down = true;
  assert.deepEqual(errors(await call("list_folders")), { "digital-post": "key_vault_unavailable", "e-boks": "key_vault_unavailable" });
  assert.deepEqual((await call("disconnect")).data, { error: "key_vault_unavailable" });
});

test("folders are asked for again after a minute, and never kept from another login", async () => {
  const { call, post, clock, logIn } = await start();
  const asked = async () => ((post.asked.length = 0), await call("list_folders"), post.asked.includes(E_FOLDERS));
  assert.deepEqual([await asked(), await asked()], [true, false]);
  clock.now += 61_000;
  assert.equal(await asked(), true);
  await logIn();
  assert.equal(await asked(), true);
});

test("each caller may only do what it has been given", async () => {
  const { call } = await start({ connected: false, may: async (_, what) => (what === "connection_status" ? 200 : 403) });
  assert.equal((await call("connection_status")).status, 200);
  for (const name of ["get_status", "list_folders", "save_password", "start_login", "finish_login", "disconnect"]) {
    assert.deepEqual(await call(name), { status: 403, data: "" });
  }
  assert.deepEqual(await call("health", undefined, "GET"), { status: 200, data: { ok: true } });
});

test("when it can't be checked who calls, nobody gets in", async () => {
  const { call } = await start({ connected: false, may: async () => Promise.reject(new Error("no keys")) });
  assert.equal((await call("list_folders")).status, 503);
});

test("a call that does not look right", async () => {
  const { call } = await start({ connected: false });
  for (const [name, data] of [["list_folders", { source: "mit-dk" }], ["get_status", { more: 1 }], ["finish_login", {}], ["save_password", { password: "" }], ["save_password", { password: "x".repeat(20_000) }]]) {
    assert.deepEqual(await call(name, data), { status: 400, data: { error: "invalid_input" } });
  }
  assert.equal((await call("constructor")).status, 404);
  assert.equal((await call("list_folders", {}, "GET")).status, 404);
});

test("neither the log nor an answer has anything private", async () => {
  const { call, post, log, clock, logIn } = await start();
  const answers = [await call("get_status"), await call("list_folders"), await call("connection_status")];
  assert.ok(!/refresh-|access-|PRIVATE KEY|0101401234|010140-1234/.test(JSON.stringify(answers)));
  for (const what of [MAILBOXES, E_FOLDERS, USER_TOKEN, TOKEN, VERIFY]) {
    clock.now += 30 * MINUTE;
    post.replies = { [what]: [400, { error: "Erna Eksempel 0101401234", error_description: "Skat 2026" }] };
    await call("save_password", { password: PASSWORD });
    await call("list_folders");
    await logIn();
  }
  assert.ok(log.length > 20 && log.some((line) => line.includes("service_unavailable")));
  for (const word of PRIVATE) assert.ok(!log.join("\n").includes(word), word);
});

test("the log has the ID of the phone call, and nothing else from that header", async () => {
  const { call, log } = await start();
  for (const id of ["bcdfghjkmn", "someone@example.com"]) await call("list_folders", {}, "POST", { "X-Correlation-Id": id });
  assert.deepEqual(log.slice(-2).map((line) => JSON.parse(line).correlation_id), ["bcdfghjkmn", undefined]);
});
