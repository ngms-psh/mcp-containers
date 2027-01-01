// The login without a browser, against the made-up MitID, which only accepts proofs that are right.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { CODE, fakeSite, PASSWORD, USER } from "./fake.mjs";
import { REASONS } from "./login.mjs";
import { logInByHttp } from "./login_http.mjs";
import { SERVICES } from "./services.mjs";

const WRONG = "000000";
let site;
beforeEach(async () => (site = await fakeSite()));
afterEach(() => site.close());

async function login(codes = [CODE], options = {}) {
  const asked = [];
  const result = await logInByHttp({
    service: SERVICES.sundhed,
    credentials: { user: USER, password: PASSWORD },
    askForCode: async (attempt, last) => (asked.push([attempt, last]), codes[attempt - 1]),
    tunnel: site.tunnel,
    waitMs: 1_500,
    trust: { rejectUnauthorized: false },
    ...options,
  });
  // Nothing typed, no ID, no cookie and nothing that MitID says about the person is in what goes to the log.
  for (const secret of [USER, PASSWORD, CODE, WRONG, "secret", "Example Person", "hemmelig", "0a1b2c3d"]) assert.ok(!JSON.stringify(result).includes(secret), `${secret} in ${JSON.stringify(result)}`);
  if (!result.ok) assert.ok(result.reason in REASONS, result.reason);
  return { ...result, asked };
}

test("user ID, code, password, and logged off again", async () => {
  const result = await login();
  assert.deepEqual([result.ok, result.loggedOff, result.reason], [true, true, undefined]);
  assert.deepEqual(result.asked, [[1, null]]);
  assert.deepEqual([site.session, site.tokens, site.passwords], [false, 1, 1]);
  assert.ok(result.times.ready <= result.times.loggedIn);
  assert.deepEqual(Object.keys(result.programs), ["APP", "TOKEN", "PASSWORD"]);
});

test("a refused code can be typed again, at most twice, and the password is not sent", async () => {
  const again = await login([WRONG, CODE]);
  assert.deepEqual([again.ok, again.asked], [true, [[1, null], [2, "wrong_code"]]]);
  assert.deepEqual(again.errors, [{ code: "TOTP_INVALID", number: "TOK123" }]);
  site.close();
  site = await fakeSite();
  const twice = await login([WRONG, WRONG, CODE]);
  assert.deepEqual([twice.reason, twice.step, site.tokens, site.passwords], ["wrong_code", "code", 2, 0]);
});

test("a wrong password is only tried once", async () => {
  const result = await login([CODE], { credentials: { user: USER, password: "another-one" } });
  assert.deepEqual([result.reason, result.step, site.passwords, site.session], ["wrong_password", "password", 1, false]);
});

test("it is not asked for a code before MitID is ready for one", async () => {
  const user = await login([CODE], { credentials: { user: "nobody-known", password: PASSWORD } });
  assert.deepEqual([user.reason, user.asked], ["wrong_user", []]);
  site.combinations = ["S3"];
  const app = await login();
  assert.deepEqual([app.reason, app.asked], ["no_code_display", []]);
});

test("what MitID refuses, or answers in a way we do not know, stops the login", async () => {
  for (const [set, reason] of [
    [{ refusals: { TOTP_INVALID: "authenticator.locked" } }, "locked"],
    [{ refusals: { TOTP_INVALID: "SOMETHING_NEW" } }, "changed"],
    [{ randomB: "0" }, "changed"],
    [{ next: { nextAuthenticator: { authenticatorType: "TOKEN" } } }, "changed"],
    [{ next: { flowCancelled: true } }, "ended_by_mitid"],
    [{ next: { terms: { title: "secret" } } }, "changed"],
  ]) {
    site.close();
    site = Object.assign(await fakeSite(), set);
    const result = await login([WRONG, CODE]);
    assert.deepEqual([result.reason, site.passwords], [reason, 0], JSON.stringify(set));
    assert.ok(site.tokens <= 1);
  }
});

test("a redirect to another address stops the login, before and after something is typed", async () => {
  site.pages["login.nemlog-in.dk/"] = () => ({ to: "https://other.sundhed.dk/login" });
  const before = await login();
  assert.deepEqual([before.reason, before.step, before.asked], ["wrong_address", "start", []]);
  delete site.pages["login.nemlog-in.dk/"];
  site.after = "https://www.example.com/borger/";
  const after = await login();
  assert.deepEqual([after.reason, after.step], ["wrong_address", "home"]);
  for (const host of ["other.sundhed.dk", "www.example.com"]) assert.ok(!site.asked.some((one) => one.startsWith(host)));
});

test("the certificate is checked", async () => {
  const result = await login([CODE], { trust: undefined });
  assert.deepEqual([result.reason, site.asked], ["no_page", []]);
});

test("without the home network, and when the person hangs up", async () => {
  site.up = false;
  assert.equal((await login([CODE], { waitMs: 300 })).reason, "no_network");
  site.up = true;
  const stop = new AbortController();
  const result = await login([CODE], { signal: stop.signal, askForCode: async () => (stop.abort(), null) });
  assert.deepEqual([result.reason, site.tokens], ["cancelled", 0]);
});
