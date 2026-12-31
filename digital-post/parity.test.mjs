// The same made-up services, asked through digitalpost-mcp's own code and through ours. Every field of
// digitalpost-mcp must be there with the same value. Ours may have more.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { build } from "esbuild";

import { PASSWORD, fakePost, fakeVault } from "./fake.mjs";
import { createServer } from "./server.mjs";
import { keyVault } from "./vault.mjs";

const realFetch = globalThis.fetch;
let post, vault, server, theirs, ours; // prettier-ignore

/** It is written for Bun, with packages that only find each other in its own repository. */
async function digitalpostMcp() {
  const [at, dir] = ["./node_modules/digitalpost-mcp/packages", mkdtempSync(join(tmpdir(), "parity-"))];
  const wanted = [
    `export * from "${at}/digitalpost/src/index.ts"`,
    `export { generateEboksDevice, EboksDeviceStore } from "${at}/digitalpost/src/eboks-device.ts"`,
    `export { registerEboksDevice } from "${at}/digitalpost/src/eboks-api.ts"`,
    `export { OAUTH_CLIENT_SECRET, EBOKS_CLIENT_SECRET } from "${at}/digitalpost/src/constants.ts"`,
    `export { DigitalPostContext } from "${at}/mcp-server/src/context.ts"`,
    `export { registerTools } from "${at}/mcp-server/src/tools.ts"`,
  ];
  await build({
    stdin: { contents: wanted.join("\n"), resolveDir: import.meta.dirname },
    bundle: true,
    platform: "node",
    format: "esm",
    alias: { "@digitalpost/client": `${at}/digitalpost/src/index.ts`, "@digitalpost/mitid": `${at}/mitid/src/index.ts` },
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    outfile: join(dir, "theirs.mjs"),
    logLevel: "error",
  });
  Object.assign(process.env, { DIGITALPOST_DIR: join(dir, "data"), DIGITALPOST_EBOKS: "1" });
  return import(pathToFileURL(join(dir, "theirs.mjs")));
}

before(async () => {
  const it = await digitalpostMcp();
  const secrets = { digitalPost: it.OAUTH_CLIENT_SECRET, eBoks: it.EBOKS_CLIENT_SECRET };
  [post, vault] = [await fakePost({ secrets }), await fakeVault()];
  globalThis.fetch = (url, init) => (`${url}`.startsWith("https:") ? post.fetch : realFetch)(url, init);

  // Theirs, logged in and registered.
  post.refresh.add("refresh-theirs");
  const context = new it.DigitalPostContext();
  await context.store.save({ version: 1, status: "ok", username: null, savedAt: 0, tokens: { accessToken: "old", refreshToken: "refresh-theirs", expiresAt: 0, tokenType: "Bearer" } });
  const digitalPostAccessToken = await context.session.accessToken();
  await it.registerEboksDevice({ digitalPostAccessToken, password: PASSWORD, device: it.generateEboksDevice(), paths: context.paths });
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const mcp = new McpServer({ name: "theirs", version: "1" });
  it.registerTools(mcp, context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([mcp.connect(a), client.connect(b)]);
  theirs = async (name, args = {}) => {
    const answer = await client.callTool({ name, arguments: args });
    assert.ok(!answer.isError, `${name}: ${answer.content[0].text}`);
    return JSON.parse(answer.content[0].text);
  };

  server = createServer({ may: async () => 200, store: keyVault(vault.url, vault.env, 1), secrets, fetch: post.fetch, log() {} });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const call = async (name, args = {}) =>
    (await fetch(`http://127.0.0.1:${server.address().port}/${name}`, { method: "POST", body: JSON.stringify(args) })).json();
  await call("save_password", { password: PASSWORD });
  await call("finish_login", post.mitId((await call("start_login")).url));
  ours = async (name, source, args = {}) => (await call(name, { source, ...args })).sources[0];
});
after(() => {
  globalThis.fetch = realFetch;
  [post, vault, server].forEach((one) => (one.closeAllConnections?.(), one.close()));
});

/** When it was logged in is not the same for the two. */
function sameKind({ accessExpiresAt, lastRenewAt, ...theirs }, got) {
  for (const time of [accessExpiresAt, got.accessExpiresAt, lastRenewAt ?? got.lastRenewAt, got.lastRenewAt]) assert.ok(Date.parse(time) > 0);
  return theirs;
}
/** Not the same on purpose: mailboxes of companies are left out, and `readOnly` and `note` are for each source. */
const own = ({ note, readOnly, mailboxes, ...rest }) => ({ ...rest, mailboxes: mailboxes.filter((one) => one.id === "mb-1") });

test("the status of Digital Post", async () => {
  for (const tool of ["digitalpost.status", "digitalpost.discover"]) {
    const [expected, got] = [await theirs(tool), await ours("get_status", "digital-post")];
    assert.ok(expected.loggedIn && expected.mailboxes.length > 1);
    assert.partialDeepStrictEqual(got, own(sameKind(expected, got)));
    for (const field of ["note", "readOnly"]) assert.ok(field in got);
  }
});

test("the folders of Digital Post", async () => {
  const expected = await theirs("digitalpost.list_folders", { mailboxId: "mb-1" });
  assert.equal(expected.folders.length, 2);
  assert.partialDeepStrictEqual(await ours("list_folders", "digital-post"), expected);
});

test("the name and folders of e-Boks", async () => {
  const { name, registered, folders } = await theirs("eboks.discover");
  const status = await ours("get_status", "e-boks");
  assert.deepEqual([status.mailboxes[0].ownerName, status.eboksRegistered], [name, registered]);
  assert.deepEqual((await theirs("eboks.list_folders")).folders, folders);
  assert.equal(folders.length, 3);
  // On purpose, the fields are called the same as in Digital Post.
  const renamed = folders.map(({ id, name, type, parentId }) => ({ id, name, folderType: type, parentFolderId: parentId }));
  assert.deepEqual((await ours("list_folders", "e-boks")).folders, renamed);
});
