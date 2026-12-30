// The same made-up bank, asked through BankMCP's own code and through ours. Every field of BankMCP must be
// there with the same value. Ours may have more.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { APP, fakeBank, fakeVault, session } from "./fake.mjs";
import { createServer } from "./server.mjs";
import { keyVault } from "./vault.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let bank, vault, server, theirs, ours; // prettier-ignore

before(async () => {
  [bank, vault] = [await fakeBank({ key: publicKey }), await fakeVault({ key: privateKey })];

  Object.assign(process.env, {
    BANKMCP_LOCAL: "1",
    DATA_DIR: mkdtempSync(join(tmpdir(), "parity-")),
    EB_APP_ID: APP,
    EB_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    EB_API_BASE: bank.url,
  });
  const { store } = await import("bankmcp/dist/lib/store.js");
  const { createServer: bankmcp } = await import("bankmcp/dist/lib/mcp.js");
  store().addSession(session());
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([bankmcp().connect(a), client.connect(b)]);
  theirs = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);

  vault.saved = JSON.stringify({ app_id: APP, sessions: {}, accounts: {} });
  server = createServer({ may: async () => 200, store: keyVault(vault.url, vault.env), base: bank.url, redirectUrl: "https://x.example", psuIp: "192.0.2.7", log() {} });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  ours = async (name, args) =>
    (await fetch(`http://127.0.0.1:${server.address().port}/${name}`, { method: "POST", body: JSON.stringify(args) })).json();
  const { url } = await ours("start_consent", { bank: "Testbanken", country: "DK" });
  await ours("finish_consent", { state: new URL(url).searchParams.get("state"), code: "good" });
});
after(() => [bank, vault, server].forEach((one) => (one.closeAllConnections?.(), one.close())));

const balance = (balance_type, amount, more) => ({ balance_type, balance_amount: { currency: "DKK", amount }, ...more });
const CASES = {
  "a bank with every kind": ["CLBD", "ITBD", "CLAV", "ITAV", "XPCD", "OTHR"].map((type, n) => balance(type, `${n}.105`, { name: type, reference_date: "2026-12-30" })),
  "only an expected balance": [balance("XPCD", "-12.30")],
  "an available balance by its name": [balance("ITBD", "10"), balance("OTHR", "510", { name: "Available incl. overdraft" })],
  "a type nobody knows": [balance("VALU", "3")],
  "no balances": [],
};

for (const [name, balances] of Object.entries(CASES)) {
  test(`balances: ${name}`, async () => {
    bank.replies["GET /accounts/u1/balances"] = [200, { balances }];
    for (const [tool, args] of [["get_balances", { account: "u1" }], ["get_balances", { account: "Opsparing" }], ["list_accounts", { include_balances: true }]]) {
      const [expected, got] = [await theirs(tool, args), await ours(tool, { ...args, refresh: true })];
      assert.ok(expected.uid || expected.accounts.length === 2);
      assert.partialDeepStrictEqual(got, expected);
    }
  });
}

test("accounts without balances", async () => {
  const expected = await theirs("list_accounts", {});
  assert.equal(expected.accounts.length, 2);
  assert.partialDeepStrictEqual(await ours("list_accounts", {}), expected);
});

test("transactions of one account", async () => {
  for (const args of [{ account: "u1" }, { account: "Opsparing" }, { account: "u1", from: "2026-01-01", to: "2027-01-01" }, { account: "u1", include_raw: true }]) {
    const expected = await theirs("get_transactions", args);
    assert.ok(expected.count);
    assert.partialDeepStrictEqual(await ours("get_transactions", args), expected);
  }
});

test("a search for whole words", async () => {
  for (const args of [{ query: "1044" }, { query: "kiosken" }, { query: "Erna", accounts: ["Opsparing"] }, { query: "not there" }]) {
    assert.partialDeepStrictEqual(await ours("search_transactions", args), await theirs("search_transactions", args));
  }
});

test("money in and out by month, without transfers between own accounts", async () => {
  for (const args of [{}, { accounts: ["Opsparing"] }, { from: "2026-01-01", to: "2027-01-01" }]) {
    const expected = await theirs("monthly_summary", args);
    assert.ok(expected.months.length || args.accounts);
    assert.partialDeepStrictEqual(await ours("monthly_summary", args), expected);
  }
});
