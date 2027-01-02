// The login without a browser, against the made-up MitID, which only accepts proofs that are right.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { CODE, fakeSite, PASSWORD, USER } from "./fake.mjs";
import { TERMS } from "./fake_api.mjs";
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
  assert.deepEqual(result.combinations, ["S1 Kodeviser", "S3 App"]);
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

test("the proof of the password is about the authenticator, when MitID says which", async () => {
  site.authenticatorId = "authenticator-secret";
  assert.equal((await login()).ok, true);
});

test("it is not asked for a code before MitID is ready for one", async () => {
  const user = await login([CODE], { credentials: { user: "nobody-known", password: PASSWORD } });
  assert.deepEqual([user.reason, user.asked], ["wrong_user", []]);
  site.combinations = ["S3"];
  const app = await login();
  assert.deepEqual([app.reason, app.asked], ["no_code_display", []]);
});

test("what MitID refuses, or answers in a way we do not know, stops the login", async () => {
  for (const [set, reason, unexpected] of [
    [{ refusals: { TOTP_INVALID: "authenticator.locked" } }, "locked"],
    [{ refusals: { TOTP_INVALID: "SOMETHING_NEW" } }, "unknown_error", "code refused"],
    [{ randomB: "0" }, "changed", "codetoken-init numbers"],
    [{ silent: true }, "changed", "password"], // refused without an error. The step must not say that the code was right
    [{ m2: "wrong" }, "changed", "m2"],
    [{ next: { nextAuthenticator: { authenticatorType: "TOKEN" } } }, "changed", "authenticatorSessionId"],
    [{ next: { flowCancelled: true } }, "ended_by_mitid"],
    [{ next: { terms: { title: "secret" } } }, "terms"],
  ]) {
    site.close();
    site = Object.assign(await fakeSite(), set);
    const result = await login([WRONG, CODE]);
    assert.deepEqual([result.reason, result.unexpected, result.step, site.passwords], [reason, unexpected, "code", 0], JSON.stringify(set));
    assert.ok(site.tokens <= 1);
  }
});

test("it tells whose site it was, MitID's own code, and when the program is refused", async () => {
  site.refusals = { TOTP_INVALID: "something.new" };
  const unknown = await login([WRONG]);
  assert.deepEqual([unknown.reason, unknown.errorCode], ["unknown_error", "something.new"]);
  const at = "nemlog-in.mitid.dk/login/mitid/initialize";
  for (const [status, reason, whose] of [[403, "program_refused"], [500, "no_page", "mitid"], [404, "changed", "mitid"]]) {
    site.pages[at] = () => ({ html: "no", status });
    const result = await login();
    assert.deepEqual([result.reason, result.site], [reason, whose], String(status));
  }
  delete site.pages[at];
  site.pages["www.sundhed.dk/login/unsecure/logon.ashx"] = () => ({ html: "no", status: 503 });
  const service = await login();
  assert.deepEqual([service.reason, service.site], ["no_page", "service"]);
});

test("an error of MitID's own is told apart from an answer that is not as it should be", async () => {
  const later = (answer) => {
    let calls = 0; // the code display is chosen in the second
    return Object.defineProperty({}, "next", { enumerable: true, get: () => (++calls < 2 ? {} : answer) });
  };
  for (const [next, reason, refused, second] of [
    [{ errors: [{ errorCode: "something.new" }] }, "unknown_error", true],
    [{ errors: [{ errorCode: "core.psd2.error" }] }, "changed", true],
    [{ errors: [{}] }, "changed", true],
    [{ errors: [{ errorCode: "something.new" }] }, "unknown_error", true, true],
    [{ nextAuthenticator: { authenticatorType: "NEW" } }, "changed", undefined],
  ]) {
    site.close();
    site = Object.defineProperties(await fakeSite(), Object.getOwnPropertyDescriptors(second ? later(next) : { next }));
    const result = await login();
    assert.deepEqual([result.reason, result.refused, result.asked], [reason, refused, []], JSON.stringify({ next, second }));
  }
});

test("a redirect to another address stops the login, before and after something is typed", async () => {
  site.pages["login.nemlog-in.dk/"] = () => ({ to: "https://other.sundhed.dk/login" });
  const before = await login();
  assert.deepEqual([before.reason, before.step, before.asked], ["wrong_address", "start", []]);
  delete site.pages["login.nemlog-in.dk/"];
  site.after = "https://www.example.com/borger/";
  const after = await login();
  assert.deepEqual([after.reason, after.step, after.expected.host], ["wrong_address", "home", SERVICES.sundhed.allowed]);
  site.after = "https://www.sundhed.dk/borger/anna-example";
  site.session = false;
  site.pages["www.sundhed.dk/borger/anna-example"] = () => ({ to: "https://login.sundhed.dk/anna-example" });
  const unknown = await login();
  assert.deepEqual([unknown.reason, unknown.unexpected, unknown.saw.path], ["changed", "way home", "/..."]);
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

test("MitID's own proof is checked if it sends one", async () => {
  site.m2 = "right";
  assert.equal((await login()).ok, true);
});

test("when the site is down it says so, and a login that worked has still worked", async () => {
  const check = "www.sundhed.dk/api/login/isloggedin";
  site.pages[check] = () => ({ html: "", status: site.asked.filter((one) => one === check).length === 1 ? 500 : 200, ...(site.asked.filter((one) => one === check).length > 1 && { html: JSON.stringify({ IsLoggedIn: site.session }) }) });
  site.pages["www.sundhed.dk/login/unsecure/logout.ashx"] = () => ({ to: "https://www.example.com/" });
  const result = await login();
  assert.deepEqual([result.ok, result.loggedOff], [true, false]);
  site.pages["nemlog-in.mitid.dk/login/mitid/initialize"] = () => ({ html: "", status: 503 });
  const down = await login();
  assert.deepEqual([down.reason, down.asked], ["no_page", []]);
});

test("new terms are for the person to accept, and then the login goes on", async () => {
  for (const termsAt of ["TOKEN", "PASSWORD", "DONE"]) {
    Object.assign(site, { terms: [TERMS, { ...TERMS, type: "privacy-policy" }], termsAt, accepted: [] });
    const asked = [];
    const result = await login([CODE], { askForTerms: async (terms) => (asked.push(terms), true) });
    assert.deepEqual([result.ok, result.terms], [true, ["terms-and-conditions", "privacy-policy"]], termsAt);
    assert.deepEqual(site.accepted, ["terms-and-conditions", "privacy-policy"]);
    const { title, summary, consent, link } = asked[0];
    assert.deepEqual([title, summary, consent, link], [TERMS.title.text, TERMS.summary, "Jeg accepterer", TERMS.link.url]);
  }
});

test("terms are never accepted without a yes, or when nobody can be asked", async () => {
  for (const yes of [false, null, undefined, "ja"]) {
    site.terms = [TERMS];
    const result = await login([CODE], { askForTerms: async () => yes });
    assert.deepEqual([result.reason, result.asked, site.accepted], ["terms", [], []]);
  }
  assert.equal((await login()).reason, "terms");
  assert.deepEqual(site.accepted, []);
});

test("terms that we do not know, or that come again, stop the login", async () => {
  const askForTerms = async () => true;
  for (const type of [undefined, "<b>", 7]) {
    site.terms = [{ ...TERMS, type }];
    assert.deepEqual(Object.values(await login([CODE], { askForTerms })).includes("changed"), true);
  }
  site.terms = [TERMS, TERMS];
  assert.equal((await login([CODE], { askForTerms })).reason, "changed");
});

test("the log tells when the login ended while the person was asked", async () => {
  Object.assign(site, { terms: [TERMS], ended: true });
  assert.equal((await login([CODE], { askForTerms: async () => true })).reason, "expired");
});
