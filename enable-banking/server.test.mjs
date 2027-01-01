import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { APP, SECRETS, fakeBank, fakeVault, publicKey, session } from "./fake.mjs";
import { createServer } from "./server.mjs";
import { keyVault } from "./vault.mjs";

const open = [];
afterEach(() => open.splice(0).forEach((one) => one.close()));

/** The real server in front of a made-up bank and key vault. `connected` skips the login at the bank. */
async function start({ may = async () => 200, connected = true, ...options } = {}) {
  const [bank, vault] = [await fakeBank(), await fakeVault()];
  const log = [];
  vault.saved = JSON.stringify({ app_id: APP, sessions: {}, accounts: {} });
  const begin = async () => {
    const server = createServer({
      may,
      store: keyVault(vault.url, vault.env),
      base: bank.url,
      redirectUrl: "https://web.example/callback",
      psuIp: "192.0.2.7",
      log: (line) => log.push(line),
      ...options,
    });
    await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
    open.push({ close: () => (server.close(), server.closeAllConnections()) });
    return `http://127.0.0.1:${server.address().port}`;
  };
  let url = await begin();
  open.push(bank, vault);
  const call = async (name, data = {}, method = "POST", headers = {}) => {
    const answer = await fetch(`${url}/${name}`, { method, headers, body: method === "POST" ? JSON.stringify(data) : undefined });
    const text = await answer.text();
    return { status: answer.status, data: text && answer.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  };
  const logIn = async (code = "good") => {
    const { data } = await call("start_consent", { bank: "Testbanken", country: "DK" });
    return call("finish_consent", { state: new URL(data.url).searchParams.get("state"), code });
  };
  if (connected) assert.equal((await logIn()).status, 200);
  bank.asked.length = 0;
  return { bank, vault, log, call, logIn, again: async () => (url = await begin()) };
}

test("the accounts and their balances, after a login at the bank", async () => {
  const { call } = await start();
  const { status, data } = await call("list_accounts", { include_balances: true });
  assert.equal(status, 200);
  assert.deepEqual(
    data.accounts.map(({ uid, name, iban, booked, available, bank }) => [uid, name, iban, booked, available, bank]),
    [
      ["u1", "Erna Eksempel", "DK5000400440116243", 4321.09, 14321.09, "Testbanken (DK)"],
      ["u2", "Opsparing", "DK9520000123456789", 1234.5, undefined, "Testbanken (DK)"],
    ],
  );
  const one = await call("get_balances", { account: "opsparing" });
  assert.deepEqual([one.data.uid, one.data.booked, one.data.booked_type, one.data.currency], ["u2", 1234.5, "ITAV", "DKK"]);
});

test("the consent is remembered when the app has been turned off, but no amount is", async () => {
  const { call, vault, again } = await start();
  await call("list_accounts", { include_balances: true });
  assert.ok(!/4321|1234\.5/.test(vault.saved));
  await again();
  assert.equal((await call("list_accounts")).data.accounts.length, 2);
});

test("a call to the bank says that the person is there", async () => {
  const { call, bank } = await start();
  await call("get_balances", { account: "u1" });
  assert.deepEqual(bank.asked.map((one) => one.what), ["GET /accounts/u1/balances"]);
  assert.deepEqual([bank.asked[0].headers["psu-ip-address"], bank.asked[0].headers["psu-user-agent"]], ["192.0.2.7", "Morbot"]);
});

const balanceOf = (amount) => [200, { balances: [{ balance_type: "CLBD", balance_amount: { currency: "DKK", amount } }] }];

test("a balance is used again while the app is on, and says when it was read", async () => {
  const { call, bank, again } = await start();
  const before = new Date().toISOString();
  const first = (await call("get_balances", { account: "u1" })).data;
  assert.ok(first.fetched_at >= before && first.fetched_at <= new Date().toISOString());
  bank.replies["GET /accounts/u1/balances"] = balanceOf("7");
  assert.deepEqual((await call("get_balances", { account: "u1" })).data, first);
  const [one, two] = (await call("list_accounts", { include_balances: true })).data.accounts;
  assert.deepEqual([one.booked, one.fetched_at, two.booked, two.booked_type], [4321.09, first.fetched_at, 1234.5, "ITAV"]);
  assert.deepEqual(bank.asked.map((asked) => asked.what), ["GET /accounts/u1/balances", "GET /accounts/u2/balances"]);
  await again();
  assert.equal((await call("get_balances", { account: "u1" })).data.booked, 7);
});

test("a fresh balance can be asked for, and is the one used after that", async () => {
  const { call, bank } = await start();
  await call("get_balances", { account: "u1" });
  bank.replies["GET /accounts/u1/balances"] = balanceOf("7");
  assert.equal((await call("get_balances", { account: "u1", refresh: true })).data.booked, 7);
  bank.replies["GET /accounts/u1/balances"] = balanceOf("8");
  assert.equal((await call("get_balances", { account: "u1" })).data.booked, 7);
  const { accounts } = (await call("list_accounts", { include_balances: true, refresh: true })).data;
  assert.equal(accounts[0].booked, 8);
});

test("a consent that the bank says is over is not answered from memory", async () => {
  const { call, bank } = await start();
  await call("get_balances", { account: "u1" });
  bank.replies = { "GET /sessions/s1": [200, { status: "EXPIRED" }], "GET /accounts/u1/balances": [401, { error: "EXPIRED_SESSION" }] };
  await call("consent_status");
  assert.equal((await call("get_balances", { account: "u1" })).data.error, "consent_lost");
});

test("no balance is kept after the consent has ended", async () => {
  const { call, bank, logIn } = await start();
  await call("list_accounts", { include_balances: true });
  bank.replies = { "GET /accounts/u1/balances": [401, { error: "REVOKED_SESSION" }], "GET /sessions/s1": [404, {}] };
  assert.equal((await call("get_balances", { account: "u1", refresh: true })).data.error, "consent_lost");
  // The other account has the same consent, so it may not be answered from what was read before.
  bank.replies["GET /accounts/u2/balances"] = [401, { error: "REVOKED_SESSION" }];
  assert.equal((await call("get_balances", { account: "u2" })).data.error, "consent_lost");
  bank.replies = {};
  await logIn();
  await call("get_balances", { account: "u1" });
  await call("disconnect");
  await logIn();
  bank.replies["GET /accounts/u1/balances"] = balanceOf("9");
  assert.equal((await call("get_balances", { account: "u1" })).data.booked, 9);
});

test("each way it can go wrong has its own code", async () => {
  const { call, bank } = await start();
  const ask = async (reply, status) => {
    bank.replies = { "GET /accounts/u1/balances": reply, ...(status && { "GET /sessions/s1": status }) };
    const { status: got, data } = await call("get_balances", { account: "u1" });
    return [got, data];
  };
  assert.deepEqual(await ask([429, { error: "ASPSP_RATE_LIMIT_EXCEEDED", detail: "the consent is throttled" }, { "Retry-After": "3600" }]), [
    429,
    { error: "rate_limited", bank: "Testbanken", retry_after_seconds: 3600 },
  ]);
  assert.deepEqual(await ask([401, { error: "EXPIRED_SESSION" }], [200, { status: "EXPIRED" }]), [409, { error: "consent_lost", bank: "Testbanken" }]);
  assert.deepEqual(await ask([400, { error: "ASPSP_ERROR" }], [200, { status: "REVOKED" }]), [409, { error: "consent_lost", bank: "Testbanken" }]);
  assert.deepEqual(await ask([403, { message: "Application is not active" }]), [409, { error: "app_inactive" }]);
  assert.deepEqual(await ask([403, { message: "Secret text of the bank" }]), [502, { error: "bank_refused", bank: "Testbanken" }]);
  for (const down of [[500, "<html>"], [200, "not json"], [200, { balances: [{ balance_type: "CLBD" }] }], [200, { balances: [{ balance_type: "CLBD", balance_amount: { currency: "DKK", amount: "" } }] }]]) {
    assert.deepEqual(await ask(down), [502, { error: "bank_unavailable", bank: "Testbanken" }]);
  }
});

test("a bank that does not answer is not waited for forever", async () => {
  const { call, bank } = await start({ timeoutMs: 100 });
  bank.replies["GET /accounts/u1/balances"] = () => new Promise((late) => setTimeout(() => late([200, {}]), 400));
  assert.deepEqual(await call("get_balances", { account: "u1" }), { status: 502, data: { error: "bank_unavailable", bank: "Testbanken" } });
});

test("an account that can't be read does not stop the others", async () => {
  const { call, bank } = await start();
  bank.replies["GET /accounts/u1/balances"] = [429, {}];
  const [one, two] = (await call("list_accounts", { include_balances: true })).data.accounts;
  assert.deepEqual([one.uid, one.booked, one.balance_error, two.booked], ["u1", undefined, "rate_limited", 1234.5]);
});

test("a consent that is lost is remembered, and a new login brings it back", async () => {
  const { call, bank, vault, logIn } = await start();
  bank.replies = { "GET /accounts/u1/balances": [401, { error: "REVOKED_SESSION" }], "GET /sessions/s1": [404, {}] };
  await call("get_balances", { account: "u1" });
  assert.equal(JSON.parse(vault.saved).sessions.s1.status, "EXPIRED");
  bank.replies = { "POST /sessions": [200, session("s2", ["u3", "u4"])] };
  await logIn();
  const saved = JSON.parse(vault.saved);
  assert.deepEqual([Object.keys(saved.sessions), Object.keys(saved.accounts)], [["s2"], ["u3", "u4"]]);
});

test("the login at the bank can be finished once, and only the last one that was started", async () => {
  const { call, bank, vault } = await start({ connected: false });
  const begin = async () => new URL((await call("start_consent", { bank: "testbanken", country: "dk" })).data.url).searchParams.get("state");
  const [first, second] = [await begin(), await begin()];
  assert.deepEqual([bank.asked[1].sent.redirect_url, bank.asked[1].sent.psu_type], ["https://web.example/callback", "personal"]);
  const days = (Date.parse(bank.asked[1].sent.access.valid_until) - Date.now()) / 86_400_000;
  assert.ok(days > 179.9 && days < 180);
  const wrong = { status: 409, data: { error: "unknown_login" } };
  assert.deepEqual(await call("finish_consent", { state: first, code: "good" }), wrong);
  assert.deepEqual(await call("finish_consent", { state: second, code: "good" }), { status: 200, data: { bank: "Testbanken", accounts: 2 } });
  assert.deepEqual(await call("finish_consent", { state: second, code: "good" }), wrong);
  assert.equal(JSON.parse(vault.saved).pending, undefined);
  assert.deepEqual(await call("start_consent", { bank: "Another", country: "DK" }), { status: 404, data: { error: "unknown_bank" } });
});

test("whoever starts a login gets told where it ends, and the accounts keep their names after it", async () => {
  const { call, bank, logIn } = await start();
  await call("set_account_label", { account: "u1", label: "Løn" });
  bank.replies["POST /sessions"] = [200, session("s2", ["u8", "u9"])];
  assert.equal((await call("start_consent", { bank: "Testbanken", country: "DK" })).data.redirect_url, "https://web.example/callback");
  assert.equal((await logIn()).status, 200);
  const { accounts } = (await call("list_accounts")).data;
  assert.deepEqual(accounts.map((one) => [one.uid, one.label]), [["u8", "Løn"], ["u9", null]]);
});

test("a login that was started more than an hour ago can't be finished", async () => {
  const { call, vault, again } = await start({ connected: false });
  vault.saved = JSON.stringify({ app_id: APP, sessions: {}, accounts: {}, pending: { state: "old", bank: { name: "x", country: "DK" }, started: new Date(Date.now() - 3_700_000).toISOString() } });
  await again();
  assert.equal((await call("finish_consent", { state: "old", code: "good" })).data.error, "unknown_login");
});

test("without a bank, without an app or without the key vault, it says so", async () => {
  const { call, vault, again } = await start({ connected: false });
  assert.deepEqual((await call("list_accounts")).data.accounts, []);
  assert.deepEqual(await call("get_balances", { account: "u1" }), { status: 409, data: { error: "not_connected" } });
  vault.saved = null;
  await again();
  assert.deepEqual(await call("start_consent", { bank: "Testbanken", country: "DK" }), { status: 409, data: { error: "not_set_up" } });
  await again();
  vault.down = true;
  assert.deepEqual(await call("list_accounts"), { status: 503, data: { error: "key_vault_unavailable" } });
  vault.down = false;
  assert.equal((await call("list_accounts")).status, 200);
});

test("an account is found by its uid, its number or a name, but never guessed", async () => {
  const { call } = await start();
  const found = async (account) => {
    const { data } = await call("get_balances", { account });
    return data.uid ?? data.error;
  };
  assert.equal(await found("løn"), "u1");
  assert.equal(await found("DK9520000123456789"), "u2");
  assert.equal(await found("kredit"), "unknown_account");
  assert.equal(await found("n"), "ambiguous_account");
  assert.equal(await found("constructor"), "unknown_account");
});

test("what is not asked for in the right way is refused", async () => {
  const { call } = await start();
  for (const [name, data] of [["get_balances", {}], ["get_balances", { account: 1 }], ["get_balances", { account: "u1", more: 1 }], ["list_accounts", { include_balances: "yes" }], ["get_balances", { account: "x".repeat(20_000) }], ["get_balances", null]]) {
    assert.deepEqual(await call(name, data), { status: 400, data: { error: "invalid_input" } }, JSON.stringify(data)?.slice(0, 50));
  }
  for (const name of ["", "constructor", "attest_account", "list_accounts/more"]) assert.equal((await call(name)).status, 404, name);
  assert.equal((await call("list_accounts", {}, "GET")).status, 404);
});

test("everyone may only do what they are listed for", async () => {
  const asked = [];
  const { call } = await start({ connected: false, may: async (_, what) => (asked.push(what), what === "list_accounts" ? 200 : 403) });
  assert.equal((await call("list_accounts")).status, 200);
  for (const what of ["get_balances", "start_consent", "finish_consent"]) assert.equal((await call(what)).status, 403);
  assert.deepEqual(asked, ["list_accounts", "get_balances", "start_consent", "finish_consent"]);
  assert.deepEqual(await call("health", {}, "GET"), { status: 200, data: { ok: true } });
  const { call: other } = await start({ connected: false, may: async () => { throw new Error("no keys"); } });
  assert.equal((await other("list_accounts")).status, 503);
});

test("the log has what was asked for and how it went, and nothing private", async () => {
  const { call, bank, log } = await start();
  await call("list_accounts", { include_balances: true });
  await call("get_balances", { account: "Lønkonto" });
  bank.replies["GET /accounts/u1/balances"] = [500, "Erna Eksempel DK5000400440116243"];
  await call("get_balances", { account: "Lønkonto", refresh: true });
  await call("list_accounts", { include_balances: true, refresh: true });
  const lines = log.map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.call), ["start_consent", "finish_consent", "list_accounts", "get_balances", "get_balances", "list_accounts", "list_accounts"]);
  assert.deepEqual([lines[4].status, lines[4].error, lines[4].cause], [502, "bank_unavailable", "500"]);
  assert.deepEqual([lines[5].error, lines[5].cause, lines[6].status], ["bank_unavailable", "500", 200]); // one account of two
  for (const secret of [...SECRETS, "u1", "good"]) assert.ok(!log.join().includes(secret), secret);
});

test("two calls at the same time, when it has just been turned on, don't undo each other", async () => {
  const { call, vault, again } = await start({ connected: false });
  const { data } = await call("start_consent", { bank: "Testbanken", country: "DK" });
  await again();
  vault.slow = [150, 0]; // the first read is the last to answer
  const login = { state: new URL(data.url).searchParams.get("state"), code: "good" };
  const list = call("list_accounts");
  while (vault.slow.length > 1) await new Promise((later) => setTimeout(later, 5));
  assert.equal((await call("finish_consent", login)).status, 200);
  await list;
  assert.equal((await call("list_accounts")).data.accounts.length, 2);
  assert.equal((await call("finish_consent", login)).data.error, "unknown_login");
});

test("the bank's own words and what is in the key vault never get to the log", async () => {
  const { call, bank, vault, log, again } = await start();
  for (const error of ["Account DK5000400440116243 of Erna Eksempel has 4321.09", "LØNKONTO"]) {
    bank.replies["GET /accounts/u1/balances"] = [400, { error }];
    await call("get_balances", { account: "u1" });
  }
  vault.saved = '{"name":Erna Eksempel}';
  await again();
  assert.equal((await call("list_accounts")).status, 503);
  for (const secret of [...SECRETS, "LØN", "Erna"]) assert.ok(!log.join().includes(secret), secret);
});

test("an account the bank has closed does not stop the login", async () => {
  const { bank, vault, logIn } = await start({ connected: false });
  const { accounts, ...rest } = session();
  bank.replies["POST /sessions"] = [200, { ...rest, accounts: [{ currency: "DKK", identification_hash: "h0" }, ...accounts] }];
  assert.deepEqual((await logIn()).data, { bank: "Testbanken", accounts: 2 });
  assert.deepEqual(Object.keys(JSON.parse(vault.saved).accounts), ["u1", "u2"]);
});

test("a new consent is not lost when it can't be saved at once", async () => {
  const { call, bank, vault, again } = await start({ connected: false });
  const { data } = await call("start_consent", { bank: "Testbanken", country: "DK" });
  bank.replies["POST /sessions"] = () => ((vault.failures = 1), [200, session()]);
  assert.equal((await call("finish_consent", { state: new URL(data.url).searchParams.get("state"), code: "good" })).status, 200);
  await again();
  assert.equal((await call("list_accounts")).data.accounts.length, 2);
});

test("an answer from the bank gets through when the key vault does not", async () => {
  const { call, bank, vault } = await start();
  await call("get_balances", { account: "u1" });
  vault.failWrites = true;
  bank.replies = { "GET /accounts/u1/balances": [401, { error: "EXPIRED_SESSION" }], "GET /sessions/s1": [200, { status: "EXPIRED" }] };
  assert.equal((await call("get_balances", { account: "u1", refresh: true })).data.error, "consent_lost");
});

test("a consent that is replaced while the bank answers is not called lost", async () => {
  const { call, bank, logIn } = await start();
  let late;
  bank.replies = {
    "GET /accounts/u1/balances": () => new Promise((answer) => (late = () => answer([401, { error: "CLOSED_SESSION" }]))),
    "GET /sessions/s1": [200, { status: "CLOSED" }],
    "POST /sessions": [200, session("s2", ["u3", "u4"])],
  };
  const asked = call("get_balances", { account: "u1" });
  while (!late) await new Promise((again) => setTimeout(again, 5));
  await logIn();
  late();
  assert.deepEqual(await asked, { status: 502, data: { error: "bank_refused", bank: "Testbanken" } });
});

test("a login that the bank does not accept must be started again", async () => {
  const { bank, logIn } = await start({ connected: false });
  assert.deepEqual(await logIn("wrong"), { status: 409, data: { error: "login_failed", bank: "Testbanken" } });
  bank.replies["POST /sessions"] = [429, {}];
  assert.equal((await logIn()).data.error, "login_failed");
  delete bank.replies["POST /sessions"];
  assert.equal((await logIn()).status, 200);
});

test("the app at Enable Banking is made with the public key and saved with its ID", async () => {
  const { call, vault } = await start({ connected: false });
  vault.saved = null;
  const before = await call("get_app");
  assert.deepEqual(before, { status: 200, data: { app_id: null, public_key: publicKey.export({ type: "spki", format: "pem" }), redirect_url: "https://web.example/callback" } });
  assert.deepEqual(await call("set_app", { app_id: "not an id" }), { status: 400, data: { error: "invalid_input" } });
  assert.deepEqual(await call("set_app", { app_id: APP.toUpperCase() }), { status: 200, data: { app_id: APP } });
  assert.equal((await call("get_app")).data.app_id, APP);
});

test("the app can't be changed while a bank is connected", async () => {
  const { call } = await start();
  assert.deepEqual(await call("set_app", { app_id: "99999999-2222-3333-4444-555555555555" }), { status: 409, data: { error: "connected" } });
  assert.equal((await call("set_app", { app_id: APP })).status, 200);
});

test("the banks of a country, and only what is needed to choose one", async () => {
  const { call, bank } = await start({ connected: false });
  const banks = [{ name: "Å Bank", country: "DK", logo: "x" }, { name: "Nordea", country: "DK", psu_types: ["personal"], maximum_consent_validity: 86_400, beta: true }]; // prettier-ignore
  bank.replies["GET /aspsps"] = [200, { aspsps: banks }];
  const { data } = await call("list_banks", { country: "dk" });
  assert.deepEqual(data, {
    banks: [
      { name: "Nordea", country: "DK", max_consent_days: 1, customer_types: ["personal"], beta: true },
      { name: "Å Bank", country: "DK", max_consent_days: null, customer_types: ["personal"], beta: false },
    ],
  });
  assert.equal(bank.asked[0].query.country, "DK");
  assert.deepEqual((await call("list_banks", { country: "DK", search: "nord" })).data.banks.map((one) => one.name), ["Nordea"]);
});

test("the status of the consent, with the accounts but no balance", async () => {
  const { call, bank } = await start();
  const { status, data } = await call("consent_status");
  assert.equal(status, 200);
  const [one] = data.banks;
  assert.deepEqual([one.bank, one.name, one.country, one.status, one.valid_until], ["Testbanken (DK)", "Testbanken", "DK", "AUTHORIZED", "2027-06-01"]);
  assert.ok(one.days_left > 100);
  assert.deepEqual(one.accounts.map(({ uid, name }) => [uid, name]), [["u1", "Erna Eksempel"], ["u2", "Opsparing"]]);
  assert.ok(!bank.asked.some(({ what }) => what.includes("balances")));
  assert.ok(!/booked|available|amount/.test(JSON.stringify(data)));
});

test("a consent that is over is seen, and no answer is not the same as over", async () => {
  const { call, bank } = await start();
  bank.replies["GET /sessions/s1"] = [500, {}];
  const { status, checked } = (await call("consent_status")).data.banks[0];
  assert.deepEqual([status, checked], ["AUTHORIZED", false]);
  bank.replies["GET /sessions/s1"] = [200, { status: "REVOKED" }];
  assert.equal((await call("consent_status")).data.banks[0].status, "REVOKED");
  bank.replies["GET /sessions/s1"] = [404, { error: "SESSION_DOES_NOT_EXIST" }];
  assert.equal((await call("consent_status")).data.banks[0].status, "EXPIRED");
});

test("without a bank the status is empty", async () => {
  const { call } = await start({ connected: false });
  assert.deepEqual((await call("consent_status")).data, { banks: [] });
});

test("disconnect ends the consent at Enable Banking and forgets the accounts, but not the app", async () => {
  const { call, bank, vault } = await start();
  assert.deepEqual(await call("disconnect"), { status: 200, data: { ok: true } });
  assert.deepEqual(bank.asked.map(({ what }) => what), ["DELETE /sessions/s1"]);
  assert.deepEqual(JSON.parse(vault.saved), { app_id: APP, sessions: {}, accounts: {} });
  assert.equal((await call("disconnect")).status, 200);
});

test("a consent that could not be ended is not forgotten", async () => {
  const { call, bank } = await start();
  bank.replies["DELETE /sessions/s1"] = [500, {}];
  assert.deepEqual(await call("disconnect"), { status: 502, data: { error: "bank_unavailable", bank: "Testbanken" } });
  assert.equal((await call("list_accounts")).data.accounts.length, 2);
  bank.replies["DELETE /sessions/s1"] = [404, { error: "SESSION_DOES_NOT_EXIST" }]; // it is over already
  bank.replies["GET /sessions/s1"] = [404, { error: "SESSION_DOES_NOT_EXIST" }];
  assert.equal((await call("disconnect")).status, 200);
  assert.deepEqual((await call("consent_status")).data.banks, []);
});

test("disconnect also stops a login that has begun", async () => {
  const { call } = await start({ connected: false });
  const { data } = await call("start_consent", { bank: "Testbanken", country: "DK" });
  await call("disconnect");
  const state = new URL(data.url).searchParams.get("state");
  assert.equal((await call("finish_consent", { state, code: "good" })).data.error, "unknown_login");
});

test("an account can be given a name, which finds it, survives a new consent and can be removed", async () => {
  const { call, bank, logIn } = await start();
  assert.deepEqual(await call("set_account_label", { account: "opsparing", label: "  Ferie " }), { status: 200, data: { ok: true, uid: "u2", label: "Ferie" } });
  assert.equal((await call("get_balances", { account: "ferie" })).data.uid, "u2");
  bank.replies["POST /sessions"] = [200, session("s2", ["u3", "u4"])];
  await logIn();
  assert.equal((await call("list_accounts")).data.accounts[1].label, "Ferie");
  assert.deepEqual((await call("set_account_label", { account: "u4", label: " " })).data, { ok: true, uid: "u4", label: null });
  assert.equal((await call("get_balances", { account: "ferie" })).data.error, "unknown_account");
  assert.equal((await call("set_account_label", { account: "u4", label: "x".repeat(61) })).status, 400);
});

test("two accounts can't have the same name", async () => {
  const { call } = await start();
  await call("set_account_label", { account: "u1", label: "Ferie" });
  assert.deepEqual(await call("set_account_label", { account: "u2", label: "ferie" }), { status: 409, data: { error: "label_taken" } });
  assert.equal((await call("set_account_label", { account: "u1", label: "ferie" })).status, 200);
});

test("a new consent at the same bank ends the old one, also when it has fewer accounts", async () => {
  const { call, bank, logIn } = await start();
  bank.replies["POST /sessions"] = [200, { ...session("s2", ["u3", "u4"]), accounts: session("s2", ["u3", "u4"]).accounts.slice(0, 1) }];
  await logIn();
  assert.ok(bank.asked.some(({ what }) => what === "DELETE /sessions/s1"));
  const { banks } = (await call("consent_status")).data;
  assert.deepEqual(banks.map((one) => one.accounts.map(({ uid }) => uid)), [["u3"]]);
});

test("an old consent that could not be ended is ended by disconnect", async () => {
  const { call, bank, vault, logIn } = await start();
  bank.replies["POST /sessions"] = [200, session("s2", ["u3", "u4"])];
  bank.replies["DELETE /sessions/s1"] = [500, {}];
  bank.replies["DELETE /sessions/s2"] = [200, {}];
  assert.equal((await logIn()).status, 200);
  assert.equal((await call("disconnect")).status, 502);
  delete bank.replies["DELETE /sessions/s1"];
  bank.asked.length = 0;
  assert.equal((await call("disconnect")).status, 200);
  assert.deepEqual(bank.asked.map(({ what }) => what), ["DELETE /sessions/s1", "DELETE /sessions/s2"]);
  assert.ok(!vault.saved.includes("s1"));
});

test("an old consent that the bank has ended itself does not stop a disconnect", async () => {
  const { call, bank, vault, logIn } = await start();
  bank.replies["POST /sessions"] = [200, session("s2", ["u3", "u4"])];
  bank.replies["DELETE /sessions/s1"] = bank.replies["GET /sessions/s1"] = [404, { error: "SESSION_DOES_NOT_EXIST" }];
  bank.replies["DELETE /sessions/s2"] = [200, {}];
  await logIn();
  assert.ok(!vault.saved.includes("s1"));
  assert.equal((await call("disconnect")).status, 200);
});

test("a bank can be forgotten when the app is gone at Enable Banking", async () => {
  const { call, bank } = await start();
  bank.replies["DELETE /sessions/s1"] = bank.replies["GET /sessions/s1"] = [401, { error: "UNAUTHORIZED" }];
  assert.deepEqual(await call("disconnect"), { status: 502, data: { error: "bank_refused", bank: "Testbanken" } });
  assert.equal((await call("disconnect", { force: true })).status, 200);
  assert.equal((await call("set_app", { app_id: "99999999-2222-3333-4444-555555555555" })).status, 200);
});

test("a login that finishes after disconnect does not connect the bank again", async () => {
  const { call, bank } = await start({ connected: false });
  const { data } = await call("start_consent", { bank: "Testbanken", country: "DK" });
  bank.replies["POST /sessions"] = () => new Promise((late) => setTimeout(() => late([200, session()]), 100));
  const finishing = call("finish_consent", { state: new URL(data.url).searchParams.get("state"), code: "good" });
  while (!bank.asked.some(({ what }) => what === "POST /sessions")) await new Promise((later) => setTimeout(later, 5));
  await call("disconnect");
  assert.deepEqual(await finishing, { status: 409, data: { error: "unknown_login" } });
  assert.deepEqual((await call("consent_status")).data.banks, []);
  assert.ok(bank.asked.some(({ what }) => what === "DELETE /sessions/s1"));
});

test("an app that Enable Banking does not know is told apart from a bank that refuses", async () => {
  const { call, bank } = await start({ connected: false });
  bank.replies["GET /aspsps"] = [401, { error: "UNAUTHORIZED" }];
  assert.deepEqual(await call("list_banks", { country: "DK" }), { status: 409, data: { error: "app_refused" } });
});

const ids = ({ data }) => data.transactions.map((t) => t.id);
const date = (back) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);

test("the transactions of the last month, newest first, with what is pending apart", async () => {
  const { call, bank } = await start();
  const answer = await call("get_transactions", { account: "Lønkonto" });
  const { count, total_in, total_out, pending, complete, currency, from, to, transactions } = answer.data;
  assert.deepEqual([answer.status, count, total_in, total_out, currency, complete], [200, 5, 8000, -535.5, "DKK", true]);
  assert.deepEqual(pending, { count: 1, total_in: 0, total_out: -45.5 });
  assert.deepEqual([from, to], [date(30), date(0)]);
  assert.deepEqual(ids(answer).slice(0, 3), ["p1", "r1", "r2"]);
  const [, insurance, pension] = transactions;
  assert.deepEqual([insurance.counterparty, insurance.amount, insurance.transaction_type], ["Bilforsikring A/S", -450, "Betalingsservice"]);
  assert.equal(pension.transaction_type, "PMNT-RCDT");
  assert.deepEqual(bank.asked[0].query, { date_from: date(30), date_to: date(0) });
  assert.equal(bank.asked[0].headers["psu-ip-address"], "192.0.2.7");
});

test("more pages are read, and it says when not all of it came", async () => {
  const { call, bank } = await start();
  const [all] = [(await call("get_transactions", { account: "u1", include_raw: true })).data.raw];
  let page = 0;
  bank.replies["GET /accounts/u1/transactions"] = () => [200, { transactions: [all[page++]], continuation_key: page < 3 ? `k${page}` : undefined }];
  bank.asked.length = 0;
  const some = (await call("get_transactions", { account: "u1", max_pages: 2, refresh: true })).data;
  assert.deepEqual([some.count, some.complete, some.continuation], [2, false, "k2"]);
  assert.equal(bank.asked[1].query.continuation_key, "k1");
  const rest = (await call("get_transactions", { account: "u1", continuation: "k2" })).data;
  assert.deepEqual([rest.count, rest.complete, rest.continuation], [1, false, undefined]);
  page = 0;
  assert.equal((await call("get_transactions", { account: "u1", refresh: true })).data.complete, true);
});

test("a search finds a part of a word, a whole number or an amount, in every account", async () => {
  const { call } = await start();
  const search = async (given) => ids(await call("search_transactions", given));
  assert.deepEqual(await search({ query: "forsikring" }), ["r1"]);
  assert.deepEqual(await search({ query: "1044" }), ["r1"]);
  assert.deepEqual(await search({ query: "104" }), []);
  assert.deepEqual(await search({ min_amount: 450, max_amount: 450 }), ["r1"]);
  assert.deepEqual(await search({ query: "a", min_amount: 1000 }), ["r2", "r3"]);
  assert.deepEqual(await search({ query: "erna" }), ["s1"]);
  assert.deepEqual(await search({ query: "erna", accounts: ["Lønkonto"] }), []);
  const { data } = await call("search_transactions", { query: "kiosken" });
  assert.deepEqual([data.count, data.totals, data.complete, data.checked.length], [2, { DKK: -40 }, true, 2]);
  assert.deepEqual((await call("search_transactions", { query: "bageren" })).data.pending, { count: 1, totals: { DKK: -45.5 } });
  assert.notEqual(data.transactions[0].id, data.transactions[1].id);
  assert.equal((await call("search_transactions", { query: " " })).data.error, "invalid_input");
});

test("a search goes on without an account that can't be read, and says so", async () => {
  const { call, bank, log } = await start();
  bank.replies["GET /accounts/u2/transactions"] = [500, "Erna Eksempel"];
  const { data } = await call("search_transactions", { query: "forsikring" });
  assert.deepEqual([ids({ data }), data.complete, data.checked[1].error], [["r1"], false, "bank_unavailable"]);
  assert.ok(log.some((line) => JSON.parse(line).error === "bank_unavailable"));
  bank.replies["GET /accounts/u1/transactions"] = [429, {}];
  assert.equal((await call("search_transactions", { query: "forsikring", refresh: true })).status, 429);
});

test("everything about one transaction, from the bank when it has more", async () => {
  const { call, bank } = await start();
  assert.equal((await call("get_transaction", { account: "u1", id: "r1" })).data.error, "unknown_transaction");
  await call("search_transactions", { query: "forsikring" });
  const plain = (await call("get_transaction", { account: "u1", id: "r1" })).data;
  assert.deepEqual([plain.amount, plain.details.remittance_information, plain.details_error], [-450, ["Police 1044"], "bank_unavailable"]);
  assert.ok(plain.fetched_at);
  bank.replies["GET /accounts/u1/transactions/t1"] = [200, { ...plain.details, reference_number: "RF07", note: null, remittance_information: null }];
  const more = (await call("get_transaction", { account: "u1", id: "r1" })).data;
  assert.deepEqual([more.details.reference_number, "note" in more.details, more.details.remittance_information, more.details_error], ["RF07", false, ["Police 1044"], undefined]);
  bank.asked.length = 0;
  assert.equal((await call("get_transaction", { account: "u1", id: "r2" })).data.amount, 8000);
  assert.equal(bank.asked.length, 0); // the bank has no more about that one
});

test("transactions are used again while the app is on, and never saved or logged", async () => {
  const { call, bank, vault, log, again } = await start();
  const first = (await call("get_transactions", { account: "u1" })).data;
  assert.deepEqual((await call("get_transactions", { account: "u1" })).data, first);
  assert.equal(bank.asked.length, 1);
  await call("get_transactions", { account: "u1", refresh: true });
  assert.equal(bank.asked.length, 2);
  bank.replies["GET /accounts/u1/transactions"] = [200, { transactions: [] }];
  await call("get_transactions", { account: "u1", from: date(3), refresh: true });
  assert.equal((await call("get_transactions", { account: "u1" })).data.count, 0); // nor another period
  delete bank.replies["GET /accounts/u1/transactions"];
  await call("search_transactions", { query: "forsikring" });
  assert.ok(!/forsikring|Kiosken|450/i.test(vault.saved + log.join()));
  await call("disconnect");
  assert.equal((await call("get_transaction", { account: "u1", id: "r1" })).data.error, "not_connected");
  await again();
});

test("transactions the bank sends in another way than agreed are not told", async () => {
  const { call, bank } = await start();
  bank.replies["GET /accounts/u1/transactions"] = [200, { transactions: [{ transaction_amount: { currency: "DKK", amount: "NaN" }, credit_debit_indicator: "DBIT", status: "BOOK" }] }];
  assert.equal((await call("get_transactions", { account: "u1" })).data.error, "bank_unavailable");
});

test("a period the bank does not have is told apart from a bank that does not answer", async () => {
  const { call, bank } = await start();
  bank.replies["GET /accounts/u1/transactions"] = [422, { error: "WRONG_TRANSACTIONS_PERIOD" }];
  assert.equal((await call("get_transactions", { account: "u1", from: "2010-01-01" })).data.error, "wrong_period");
  assert.equal(bank.asked.length, 1);
});

test("each month without own transfers, and what is pending apart", async () => {
  const { call } = await start();
  const { months, pending, transfers_excluded, complete } = (await call("monthly_summary", {})).data;
  const all = (rows, name) => rows.reduce((sum, row) => sum + row[name], 0);
  assert.deepEqual([all(months, "money_in"), all(months, "money_out"), all(pending, "money_out")], [8000, -1985.5, -45.5]);
  assert.deepEqual([transfers_excluded.transactions, complete], [1, true]); // the 300 that came from the other account
});

/** Money out so many days ago, to one recipient. */
const paid = (counterparty, ...payments) =>
  payments.map(([back, amount]) => ({ status: "BOOK", booking_date: date(back), credit_debit_indicator: "DBIT", transaction_amount: { currency: "DKK", amount: String(amount) }, creditor: { name: counterparty } }));

async function recurring(...payments) {
  const { call, bank } = await start();
  bank.replies["GET /accounts/u1/transactions"] = [200, { transactions: payments.flat() }];
  const { data } = await call("list_recurring_payments");
  return { ...data, bank, call, told: data.recurring?.map((one) => [one.recipient, one.frequency, one.latest_amount, one.previous_amount, one.change]) };
}

test("payments that come again are found, with the amount before when it is another", async () => {
  const { told, per_month, count, complete } = await recurring(
    paid("Husleje", [3, 5000], [33, 5000], [64, 5000], [94, 4800]),
    paid("Elselskabet 2026-12", [10, 650], [41, 512.5], [71, 700]),
    paid("Avisen", [20, 900], [111, 900], [201, 900]),
    paid("Rengøring", [1, 300], [8, 300], [15, 300]),
    paid("Forsikring", [5, 250], [35, 260], [65, 260]),
  );
  assert.deepEqual(told, [
    ["Husleje", "monthly", -5000, undefined, undefined],
    ["Rengøring", "weekly", -300, undefined, undefined],
    ["Elselskabet 2026-12", "monthly", -650, -512.5, "costs more"],
    ["Avisen", "quarterly", -900, undefined, undefined],
    ["Forsikring", "monthly", -250, -260, "costs less"],
  ]);
  assert.deepEqual([count, per_month, complete], [5, { DKK: -7500 }, true]);
});

test("two payments to the same recipient on the same day are told apart", async () => {
  const both = [[4, 100], [4, 900], [34, 100], [34, 900], [65, 100], [65, 900]]; // prettier-ignore
  assert.deepEqual((await recurring(paid("Forsikring", ...both))).told.map((one) => one[2]), [-900, -100]);
});

test("shopping, too few, too uneven and what has stopped are not recurring payments", async () => {
  const { told } = await recurring(
    paid("Netto", [2, 80], [9, 240], [16, 133.5], [23, 60]),
    paid("Kun to", [3, 100], [33, 100]),
    paid("Ujævn", [3, 100], [20, 100], [70, 100]),
    paid("Opsagt", [100, 99], [130, 99], [160, 99]),
  );
  assert.deepEqual(told, []);
});

test("a bank that only goes 90 days back is asked for that", async () => {
  const { call, bank } = await start();
  const payments = paid("Husleje", [3, 5000], [33, 5000], [64, 5000]);
  let asked = 0;
  bank.replies["GET /accounts/u1/transactions"] = () => (asked++ ? [200, { transactions: payments }] : [422, { error: "WRONG_TRANSACTIONS_PERIOD" }]);
  const { data } = await call("list_recurring_payments");
  // The other account goes all the way back.
  assert.deepEqual([data.count, data.checked.map((one) => one.from)], [1, [date(90), date(400)]]);
  bank.replies["GET /accounts/u1/transactions"] = bank.replies["GET /accounts/u2/transactions"] = [500, {}];
  assert.equal((await call("list_recurring_payments", { refresh: true })).data.error, "bank_unavailable");
});

test("a recurring payment is found with one too many, one left out, or one that is also pending", async () => {
  const pending = { ...paid("Vand", [1, 200])[0], status: "PDNG" };
  const { told } = await recurring(
    paid("Fitness", [2, 299], [18, 299], [32, 299], [63, 299], [93, 299], [124, 299]),
    paid("El", [5, 700], [9, 40], [35, 650], [66, 610]),
    paid("Avis", [3, 150], [64, 150], [94, 150], [125, 150]),
    [...paid("Vand", [1, 200], [31, 200], [62, 200]), pending],
  );
  assert.deepEqual(told.map((one) => one.slice(0, 4)), [
    ["El", "monthly", -700, -650],
    ["Fitness", "monthly", -299, undefined],
    ["Vand", "monthly", -200, undefined],
    ["Avis", "monthly", -150, undefined],
  ]);
});

test("two payments to the same recipient are told apart, also when they are close or one changes", async () => {
  const close = await recurring(paid("Lån", [2, 310], [16, 300], [32, 310], [46, 300], [63, 310], [77, 300]));
  assert.deepEqual(close.told.map((one) => one.slice(1, 4)), [["monthly", -310, undefined], ["monthly", -300, undefined]]); // prettier-ignore
  const changed = await recurring(paid("Lån", [2, 1035], [2, 300], [32, 900], [32, 300], [63, 900], [63, 300]));
  assert.deepEqual(changed.told.map((one) => one.slice(2, 4)), [[-1035, -900], [-300, undefined]]); // prettier-ignore
});

test("a weekly payment that costs more, and a recipient with the month in the name", async () => {
  const text = (back, remittance) => ({ ...paid("", [back, 4000])[0], creditor: undefined, remittance_information: [remittance] });
  const { told } = await recurring(
    [text(3, "Husleje dec"), text(33, "Husleje nov"), text(64, "Husleje okt")],
    paid("Rengøring", [1, 350], [8, 300], [15, 300], [22, 300]),
    paid("Matas", [4, 45], [34, 612], [64, 130]),
  );
  assert.deepEqual(told, [
    ["Husleje dec", "monthly", -4000, undefined, undefined],
    ["Rengøring", "weekly", -350, -300, "costs more"],
  ]);
});

test("shopping often in the same shop is not many recurring payments", async () => {
  const often = Array.from({ length: 130 }, (_, i) => i * 3 + 1);
  const { told } = await recurring(
    paid("Netto", ...often.map((back) => [back, 60 + ((back * 7919) % 401)])),
    paid("Kaffe", ...often.map((back) => [back, 25])),
    paid("Husleje", [3, 5000], [33, 5000], [64, 5000]),
  );
  assert.deepEqual(told.map((one) => one[0]), ["Husleje"]); // prettier-ignore
});

test("the log has the ID of the phone call, and nothing else from that header", async () => {
  const { call, log } = await start();
  for (const id of ["bcdfghjkmn", "someone@example.com"]) await call("list_accounts", {}, "POST", { "X-Correlation-Id": id });
  assert.deepEqual(log.slice(-2).map((line) => JSON.parse(line).correlation_id), ["bcdfghjkmn", undefined]);
});
