// In front of Playwright MCP, which has no login of its own and always offers tools that run any code.
// It decides who gets in (see access.mjs) and lets only the tools below through, whoever asks.
import http from "node:http";
import { pathToFileURL } from "node:url";

import { entra } from "./access.mjs";

const MOST = 65_536; // characters in a call
const LOGIN_MOST = 5_000_000; // characters in a login that is handed over
const LOGIN = /^\/login\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\/mcp|\/read\/[a-z_]{1,40}(?:\?[\w.%=&-]{1,200})?)?$/;
const METHODS = ["initialize", "ping", "notifications/initialized", "notifications/cancelled", "tools/list", "tools/call"];
const PASS_ON = ["accept", "content-type", "last-event-id", "mcp-protocol-version", "mcp-session-id"];
const PASS_BACK = ["content-type", "mcp-session-id"];

const optional = (test) => (value) => value === undefined || test(value);
const element = (value) => typeof value === "string" && /^(f\d+)?e\d+$/.test(value); // from the snapshot, never a selector
const site = (value) => {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, username, password } = new URL(value);
  return protocol === "https:" && !username && !password;
};

// Each tool with each argument it can be given.
const TOOLS = {
  browser_navigate: { url: site },
  browser_snapshot: {},
  browser_click: { target: element, element: optional((value) => typeof value === "string") },
  browser_wait_for: { time: (value) => typeof value === "number" && value > 0 && value <= 10 },
  browser_close: {},
};

function allowed({ method, params, result }) {
  // The answer to its own ping. Without it, the session is closed after a few seconds.
  if (method === undefined) return result !== null && typeof result === "object" && !Object.keys(result).length;
  if (!METHODS.includes(method)) return false;
  if (method !== "tools/call") return true;
  const { name, arguments: given = {} } = params ?? {};
  if (typeof name !== "string" || !Object.hasOwn(TOOLS, name)) return false;
  if (given === null || typeof given !== "object" || Array.isArray(given)) return false;
  const known = TOOLS[name];
  return Object.keys(given).every((key) => Object.hasOwn(known, key)) && Object.entries(known).every(([key, test]) => test(given[key]));
}

/** An open login ends with DELETE, so that it is logged off first. */
const keepsOpen = ({ method, params }) => method !== "tools/call" || params.name !== "browser_close";

async function read(request, most = MOST) {
  let sent = "";
  for await (const part of request.setEncoding("utf8")) if ((sent += part).length > most) return null;
  return sent;
}

/** The random ID of the phone call that the caller is in, so that one search finds all that was logged about it. */
const correlationId = (request) => /^[a-z]{10}$/.exec(request.headers["x-correlation-id"])?.[0];

const pick = (names, get) => Object.fromEntries(names.map((name) => [name, get(name)]).filter(([, value]) => value));

export function createFront({ may, mcp, logins, tunnel, check, log = console.log }) {
  let lastStatus; // it is asked for every second while the app starts

  /** What was asked for, how it went and how long it took. Never an address, a login or what a page says. */
  function written(call, request, status, began) {
    const correlation_id = correlationId(request);
    if (call === "GET /status") {
      const now = `${status} ${correlation_id}`;
      if (now === lastStatus) return;
      lastStatus = now;
    }
    log(JSON.stringify({ call, status, ms: Date.now() - began, correlation_id }));
  }

  async function toMcp(request, response, to = mcp, also = () => true) {
    let body;
    if (request.method === "POST") {
      const sent = await read(request);
      if (sent === null) return response.writeHead(413, { Connection: "close" }).end();
      let message;
      try {
        message = JSON.parse(sent);
      } catch {
        return response.writeHead(400).end();
      }
      if (message === null || typeof message !== "object" || Array.isArray(message)) return response.writeHead(400).end();
      if (!allowed(message) || !also(message)) {
        const error = { code: METHODS.includes(message.method) ? -32602 : -32601, message: "Not allowed" };
        response.writeHead(200, { "Content-Type": "application/json" });
        return response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, error }));
      }
      if (message.method === "tools/call") request.tool = message.params.name; // it is on the list
      body = JSON.stringify(message); // written again, so it is read there as it was here
    }
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    const answer = await fetch(to, { method: request.method, headers: pick(PASS_ON, (name) => request.headers[name]), body, signal: gone.signal });
    response.writeHead(answer.status, pick(PASS_BACK, (name) => answer.headers.get(name)));
    response.flushHeaders();
    for await (const part of answer.body ?? []) response.write(part);
    response.end();
  }

  /** The tunnel only answers inside the app. */
  async function toCheck(request, response) {
    const file = await read(request);
    if (file === null) return response.writeHead(413, { Connection: "close" }).end();
    const answer = await fetch(check, { method: "POST", body: file, signal: AbortSignal.timeout(60_000) });
    response.writeHead(answer.status, pick(["content-type"], (name) => answer.headers.get(name)));
    response.end(await answer.text());
  }

  /** 200 when both are ready. The browser shows the same error for a home network that is down as for a site that is. */
  async function toStatus(_, response) {
    // Any answer will do. Without a session it is an error.
    await (await fetch(mcp, { signal: AbortSignal.timeout(8_000) })).body?.cancel();
    const { hostname: host, port } = new URL(tunnel);
    const asking = http.get({ host, port, path: "http://tunnel.invalid/status", timeout: 8_000 }, (answer) => {
      answer.resume();
      response.writeHead(answer.statusCode === 200 ? 200 : 503).end();
    });
    asking.on("timeout", () => asking.destroy(new Error("silent")));
    asking.on("error", () => response.headersSent || response.writeHead(503).end());
  }

  /** The program that holds an open login (logins.mjs). */
  async function toLogins(request, response, path = "/") {
    const sent = request.method === "POST" ? await read(request, LOGIN_MOST) : undefined;
    if (sent === null) return response.writeHead(413, { Connection: "close" }).end();
    const answer = await fetch(logins + path, { method: request.method, body: sent, headers: pick(["x-correlation-id"], () => correlationId(request)), signal: AbortSignal.timeout(90_000) });
    response.writeHead(answer.status, pick(["content-type"], (name) => answer.headers.get(name)));
    response.end(await answer.text());
  }

  /** What to do with an open login, which is not in the list of routes because of its ID. */
  function forLogin(method, url) {
    const [, id, what] = LOGIN.exec(url) ?? [];
    if (!id) return [];
    if (what?.startsWith("/read/")) return method === "GET" ? ["browse", (request, response) => toLogins(request, response, `/${id}${what}`)] : [];
    if (what) return ["GET", "POST", "DELETE"].includes(method) ? ["browse", (request, response) => toMcp(request, response, `${logins}/${id}/mcp`, keepsOpen)] : [];
    return ["GET", "DELETE"].includes(method) ? ["browse", (request, response) => toLogins(request, response, `/${id}`)] : [];
  }

  const routes = {
    "POST /mcp": ["browse", toMcp],
    "GET /mcp": ["browse", toMcp],
    "DELETE /mcp": ["browse", toMcp],
    "GET /status": ["browse", toStatus],
    // Only the app that logs in may hand over a login. The first one ends the old and tells whether a new can come.
    "DELETE /login": ["hand_over", (request, response) => toLogins(request, response)],
    "POST /login": ["hand_over", (request, response) => toLogins(request, response)],
    "POST /check": ["check", toCheck],
  };
  return http.createServer(async (request, response) => {
    if (request.url === "/health") return response.writeHead(200).end();
    const [what, answer] = routes[`${request.method} ${request.url}`] ?? forLogin(request.method, request.url);
    if (!answer) return response.writeHead(404).end();
    const status = await may(request, what).catch(() => 503);
    if (status !== 200) return response.writeHead(status).end();
    const began = Date.now();
    const path = request.url.replace(LOGIN, (_, id, what = "") => `/login/{id}${what.split("?")[0]}`);
    // MCP also pings and lists its tools. That tells nothing, unless it fails.
    response.on("close", () => {
      const status = response.writableFinished ? response.statusCode : 499; // the caller gave up
      if (request.tool || !path.endsWith("/mcp") || status >= 400) written(request.tool ?? `${request.method} ${path}`, request, status, began);
    });
    try {
      await answer(request, response);
    } catch {
      // Never why, because it can hold an address.
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { TENANT_ID: tenant, CLIENT_ID: audience, CALLERS, TUNNEL, CHECK, MCP, LOGINS } = process.env;
  createFront({
    may: entra({ tenant, audience, callers: JSON.parse(CALLERS || "{}") }),
    mcp: MCP || "http://127.0.0.1:8931/mcp",
    logins: LOGINS || "http://127.0.0.1:8932",
    tunnel: TUNNEL || "http://127.0.0.1:3128",
    check: CHECK || "http://127.0.0.1:8081/check",
  }).listen(8080, () => console.log("ready"));
}
