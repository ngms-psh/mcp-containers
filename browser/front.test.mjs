import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "node:test";

import { createFront } from "./front.mjs";

const open = [];
afterEach(() => open.splice(0).forEach((server) => (server.close(), server.closeAllConnections())));

async function listen(server) {
  open.push(server);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${server.address().port}`;
}

/** The front with a made-up Playwright MCP and tunnel behind it. */
async function start({ may = async () => 200, up = true, browser = true } = {}) {
  const [got, log] = [[], []];
  const mcp = await listen(
    http.createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += part;
      got.push({ method: request.method, url: request.url, headers: request.headers, body: body && JSON.parse(body) });
      response.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "s1", "X-Other": "no" });
      response.end('data: {"ok":1}\n\n');
    }),
  );
  const tunnel = await listen(http.createServer((request, response) => {
    got.push({ url: request.url });
    response.writeHead(request.url === "/check" ? 200 : up ? 200 : 503).end('{"works":true}');
  })); // prettier-ignore
  const url = await listen(createFront({ may, log: (line) => log.push(JSON.parse(line)), logins: `${mcp}/logins`, mcp: browser ? `${mcp}/mcp` : "http://127.0.0.1:1/mcp", tunnel, check: `${tunnel}/check` }));
  const send = (body, more = {}) =>
    fetch(`${url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer secret" }, body: typeof body === "string" ? body : JSON.stringify(body), ...more });
  const use = async (name, args) => (await send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } })).text();
  return { url, got, log, send, use };
}

test("the tools on the list get through, and the answer comes back", async () => {
  const { got, send, use } = await start();
  const answer = await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(answer.headers.get("mcp-session-id"), "s1");
  assert.equal(answer.headers.get("x-other"), null);
  assert.equal(await answer.text(), 'data: {"ok":1}\n\n');
  assert.equal(got[0].headers.authorization, undefined); // the browser never sees the token
  for (const [name, args] of [
    ["browser_navigate", { url: "https://www.borger.dk/pension?x=1" }],
    ["browser_snapshot", {}],
    ["browser_click", { target: "e12" }],
    ["browser_click", { target: "f3e12", element: "Afvis alle" }],
    ["browser_wait_for", { time: 2 }],
    ["browser_close", undefined],
  ]) {
    assert.match(await use(name, args), /ok/, name);
    assert.deepEqual(got.at(-1).body.params, { name, ...(args && { arguments: args }) });
  }
});

test("the answer to its ping gets through, or it closes the session", async () => {
  const { got, send } = await start();
  await send({ jsonrpc: "2.0", id: 3, result: {} });
  assert.deepEqual(got[0].body, { jsonrpc: "2.0", id: 3, result: {} });
});

test("everything else stops here", async () => {
  const { got, send, use } = await start();
  for (const [name, args] of [
    ["browser_run_code_unsafe", { code: "async () => 1" }],
    ["browser_evaluate", { function: "() => 1" }],
    ["browser_file_upload", { paths: ["/etc/passwd"] }],
    ["constructor", {}],
    [["browser_snapshot"], {}],
    [undefined, {}],
    ["browser_snapshot", { filename: "/tmp/x" }],
    ["browser_snapshot", []],
    ["browser_click", { target: "text=Køb" }], // only an element from the page that was shown
    ["browser_click", {}],
    ["browser_navigate", {}],
    ["browser_navigate", { url: "http://www.borger.dk/" }],
    ["browser_navigate", { url: "file:///etc/passwd" }],
    ["browser_navigate", { url: "javascript:alert(1)" }],
    ["browser_navigate", { url: "https://user:word@borger.dk/" }],
    ["browser_navigate", { url: ["https://borger.dk/"] }],
    ["browser_wait_for", { time: 60 }],
  ]) {
    const said = JSON.parse(await use(name, args));
    assert.equal(said.id, 7);
    assert.equal(said.error.code, -32602, JSON.stringify([name, args]));
  }
  for (const body of [
    "nonsense",
    "null",
    "[]",
    [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_run_code_unsafe" } }],
    { jsonrpc: "2.0", id: 1, method: "resources/read", params: {} },
    { jsonrpc: "2.0", id: 1, method: "tools/call" },
    { jsonrpc: "2.0", id: 1, method: "", result: {} },
    { jsonrpc: "2.0", id: 1, result: { content: [] } },
    { jsonrpc: "2.0", id: 1 },
    "x".repeat(100_000),
  ]) {
    const answer = await send(body);
    await answer.text();
    assert.ok(answer.status === 413 || answer.status === 400 || answer.status === 200, `${answer.status}`);
  }
  assert.deepEqual(got, []);
});

test("what is passed on is what was checked", async () => {
  const { got, send } = await start();
  await send('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_run_code_unsafe","name":"browser_close","arguments":{}}}');
  assert.deepEqual(got[0].body.params, { name: "browser_close", arguments: {} });
});

test("each caller only gets what it may", async () => {
  const asked = [];
  const { url, got, send } = await start({ may: async (_, what) => (asked.push(what), 403) });
  assert.equal((await send({ jsonrpc: "2.0", id: 1, method: "ping" })).status, 403);
  for (const method of ["GET", "DELETE"]) assert.equal((await fetch(`${url}/mcp`, { method })).status, 403);
  assert.equal((await fetch(`${url}/status`)).status, 403);
  assert.equal((await fetch(`${url}/check`, { method: "POST" })).status, 403);
  assert.deepEqual(asked, ["browse", "browse", "browse", "browse", "check"]);
  assert.deepEqual(got, []);
  assert.equal((await fetch(`${url}/health`)).status, 200);
  const broken = await start({ may: async () => { throw new Error("no keys"); } }); // prettier-ignore
  assert.equal((await fetch(`${broken.url}/status`)).status, 503);
});

test("whether the home network is up, and the test of the file", async () => {
  const { url, got } = await start();
  assert.equal((await fetch(`${url}/status`)).status, 200);
  assert.deepEqual(got.map((one) => one.url), ["/mcp", "http://tunnel.invalid/status"]);
  assert.equal(await (await fetch(`${url}/check`, { method: "POST", body: "file" })).text(), '{"works":true}');
  assert.equal((await fetch(`${url}/check`)).status, 404);
  assert.equal((await fetch(`${url}/other`)).status, 404);
  const early = await start({ browser: false }); // the containers start at the same time
  assert.equal((await fetch(`${early.url}/status`)).status, 502);
  const down = await start({ up: false });
  assert.equal((await fetch(`${down.url}/status`)).status, 503);
});

test("the log has the phone call and what was done, but no address and no ID of a login", async () => {
  const { url, got, log, send } = await start();
  const headers = { "Content-Type": "application/json", "X-Correlation-Id": "bcdfghjkmn" };
  const done = async (answer) => (await answer).text();
  const call = (method, params) => done(send({ jsonrpc: "2.0", id: 7, method, params }, { headers }));
  for (let i = 0; i < 3; i++) await done(fetch(`${url}/status`, { headers }));
  await call("ping");
  await call("tools/call", { name: "browser_navigate", arguments: { url: "https://private.example/" } });
  await done(fetch(`${url}/login/00000000-0000-4000-8000-000000000000`, { method: "DELETE", headers }));
  await done(send("{", { headers: { ...headers, "X-Correlation-Id": "someone@example.com" } }));
  assert.deepEqual(
    log.map(({ call, status, correlation_id: id }) => [call, status, id]),
    [["GET /status", 200, "bcdfghjkmn"], ["browser_navigate", 200, "bcdfghjkmn"], ["DELETE /login/{id}", 200, "bcdfghjkmn"], ["POST /mcp", 400, undefined]],
  );
  assert.equal(got.at(-1).headers["x-correlation-id"], "bcdfghjkmn"); // the open login tells when it is closed
  assert.ok(!JSON.stringify(log).includes("private"));
});

test("a caller that gives up is not logged as answered", async () => {
  const { url, log } = await start();
  const request = http.request(`${url}/mcp`, { method: "POST", headers: { "Content-Length": 10 } });
  request.on("error", () => {}).write("{");
  await new Promise((again) => setTimeout(again, 100));
  request.destroy();
  for (let i = 0; i < 50 && !log.length; i++) await new Promise((again) => setTimeout(again, 20));
  assert.deepEqual(log.map(({ call, status }) => [call, status]), [["POST /mcp", 499]]);
});
