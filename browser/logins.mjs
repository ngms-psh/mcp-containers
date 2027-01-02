// Holds one open login that ../mitid has handed over, in a browser of its own that only reaches the
// site's addresses. It is only in memory. It logs off by itself when nobody uses it any more.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";

import { openGate, tunnelIsUp, within } from "./gate.mjs";
import { fields, given as asked, read, READS, STAYS } from "./reads.mjs";
import { loggedIn, logOff, until } from "./site.mjs";

const IDLE_MS = 180_000; // nobody uses it. Shorter than the app stays on without calls
const LONGEST = 120; // minutes, however much it is used, when the one who logs in does not tell
const LONGEST_MAX = 480; // minutes that can be told
const STAY_MS = 240_000; // so often the site is asked for something, or it logs off by itself
const READ_MS = 60_000; // one read in all. The front gives up after 90
const STAY_MAX_MS = 15_000; // a person can wait behind it
const WAIT_MS = 20_000; // for the site to show that the person is logged in
const MOST = 5_000_000; // characters in a login

const host = (value) => typeof value === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value);
const text = (value) => typeof value === "string" && value !== "";

/** `check`, `logOff`, `stop` and `longest_minutes` can be left out. */
function valid({ allowed, address, state, session, check, logOff: path, stop, longest_minutes: longest = LONGEST }) {
  if (!Array.isArray(allowed) || !allowed.length || !allowed.every(host)) return false;
  const https = (value) => typeof value === "string" && URL.canParse(value) && new URL(value).protocol === "https:";
  const inside = (value) => https(value) && within(new URL(value).hostname, allowed);
  return inside(address) && Array.isArray(state?.cookies) && Array.isArray(state.origins) &&
    session !== null && typeof session === "object" &&
    Number.isInteger(longest) && longest >= 1 && longest <= LONGEST_MAX &&
    (check === undefined || (typeof check?.path === "string" && check.path.startsWith("/") && text(check.field))) &&
    (path === undefined || (typeof path === "string" && /^(\/[\w.-]+)+$/.test(path))) &&
    (stop === undefined || (https(stop) && !inside(stop))); // prettier-ignore
}

/** What it gives to the page's own tab: session storage is in no other export. */
async function restore(page, address, session) {
  if (!Object.keys(session).length) return;
  const { origin } = new URL(address);
  const blank = (route) => route.fulfill({ contentType: "text/html", body: "" });
  await page.route(`${origin}/**`, blank);
  await page.goto(origin);
  await page.evaluate((items) => Object.entries(items).forEach(([name, value]) => sessionStorage.setItem(name, value)), session);
  await page.unroute(`${origin}/**`, blank);
}

/** The random ID of the phone call that the caller is in, so that one search finds all that was logged about it. */
const correlationId = (request) => /^[a-z]{10}$/.exec(request.headers["x-correlation-id"])?.[0];

export function createLogins({ chromium, tunnel, log = console.log, idleMs = IDLE_MS, minuteMs = 60_000, stayMs = STAY_MS, readMs = READ_MS, waitMs = WAIT_MS, stays = STAYS, launch = {}, context = {} }) {
  const core = createRequire(import.meta.url);
  const { tools } = core("playwright-core/lib/coreBundle");
  const { StreamableHTTPServerTransport } = core("playwright-core/lib/utilsBundle");
  let now = null;
  let stopping = false;
  let queue = Promise.resolve(); // one is opened or closed at a time
  const next = (work) => (queue = queue.then(work, work));

  async function open(given, correlation) {
    if (stopping) return null;
    if (now) await close(now, "another");
    const gate = await openGate(given.allowed, tunnel);
    // Playwright MCP writes some of what it sees in files.
    const files = await mkdtemp("/dev/shm/login-");
    let browser;
    try {
      browser = await chromium.launch({ channel: "chromium", args: ["--webrtc-ip-handling-policy=disable_non_proxied_udp"], ...launch, proxy: { server: gate.address } });
      const pages = await browser.newContext({ locale: "da-DK", timezoneId: "Europe/Copenhagen", ...context, storageState: given.state });
      const login = { id: randomUUID(), correlation, given, gate, files, browser, pages, mcp: new Map(), busy: 0, stopped: null, reader: null, reading: Promise.resolve() };
      // Where the site sends the person when all is done. The gate does not let the browser go there.
      const stop = given.stop && new URL(given.stop);
      pages.on("request", (request) => {
        if (!stop || !request.isNavigationRequest()) return;
        const to = new URL(request.url());
        if (to.origin === stop.origin && to.pathname === stop.pathname) login.stopped ??= to.href;
      });
      const page = await pages.newPage();
      await restore(page, given.address, given.session);
      await page.goto(given.address, { waitUntil: "domcontentloaded", timeout: waitMs });
      if (!given.check || (await until(async () => (await loggedIn(page, given.check)) === true, waitMs))) {
        now = Object.assign(login, { began: Date.now(), used: Date.now(), touched: Date.now() });
        return login.id;
      }
    } catch {
      // Never why, because it can hold an address.
    }
    await browser?.close().catch(() => {});
    gate.close();
    await rm(files, { recursive: true, force: true });
    return null;
  }

  async function close(login, why) {
    if (now !== login) return false;
    now = null;
    const { given, pages } = login;
    let off = given.logOff ? false : null;
    if (given.logOff) try {
      const page = await pages.newPage(); // the other can be anywhere
      await page.goto(given.address, { waitUntil: "domcontentloaded", timeout: 10_000 });
      off = await logOff(page, given, 5_000);
    } catch {
      // The browser is closed anyway.
    }
    for (const transport of login.mcp.values()) await transport.close().catch(() => {});
    await login.browser.close().catch(() => {});
    login.gate.close();
    await rm(login.files, { recursive: true, force: true });
    log(JSON.stringify({ login: "closed", why, logged_off: off, seconds: Math.round((Date.now() - login.began) / 1_000), correlation_id: login.correlation }));
    return off;
  }

  const timer = setInterval(() => {
    const login = now;
    if (!login) return;
    const time = Date.now();
    if (time - login.began > (login.given.longest_minutes ?? LONGEST) * minuteMs) next(() => close(login, "too_long"));
    else if (!login.busy && time - login.used > idleMs) next(() => close(login, "idle"));
    else if (!login.busy && time - login.touched > stayMs) {
      const stay = stays.find(({ host }) => within(host, login.given.allowed));
      if (stay) readWith(login, "stay", stay, {}, STAY_MAX_MS);
    }
  }, Math.min(1_000, idleMs));

  /** Playwright MCP, on the login's own browser. */
  async function mcp(login, request, response) {
    // An open stream that only listens is not use.
    if (request.method === "POST") {
      login.busy++;
      response.once("close", () => (login.busy--, (login.used = Date.now())));
    }
    let transport = login.mcp.get(request.headers["mcp-session-id"]);
    if (!transport) {
      if (request.method !== "POST" || request.headers["mcp-session-id"]) return response.writeHead(404).end();
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => login.mcp.set(id, transport),
      });
      const server = await tools.createConnection({ browser: { isolated: false }, outputDir: login.files }, async () => login.pages);
      await server.connect(transport);
      const closed = transport.onclose;
      transport.onclose = () => (login.mcp.delete(transport.sessionId), closed?.());
    }
    await transport.handleRequest(request, response);
    if (!transport.sessionId) await transport.close(); // it did not begin with initialize
  }

  /** In a page of its own, so the one that others click in stays where it is. One is read at a time. */
  const readWith = (login, name, recipe, asked, most = readMs) => (login.reading = login.reading.then(() => readNow(login, name, recipe, asked, most)));

  async function readNow(login, name, recipe, asked, most) {
    const began = Date.now();
    let step = "new_page";
    const times = {}; // ms until each step was begun, so the log shows where the time goes
    let found = { error: "failed" };
    let late;
    const reader = (login.reader ??= { page: null, known: new Map() });
    const work = async () => {
      if (!reader.page) {
        reader.page = await login.pages.newPage();
        await restore(reader.page, login.given.address, login.given.session); // a new tab has none of it
      }
      const answer = await read(reader.page, recipe, asked, reader.known, waitMs, (now) => ((step = now), (times[now] = Date.now() - began)));
      const off = answer.error && login.given.check && (await loggedIn(reader.page, login.given.check)) === false;
      return off ? { ...answer, error: "logged_off" } : answer;
    };
    login.busy++;
    try {
      found = await Promise.race([work(), new Promise((_, stop) => (late = setTimeout(() => stop((found = { error: "too_slow" })), most)))]);
    } catch {
      // Never why, because it can hold an address. What still goes on ends with the page.
      login.reader = null;
      reader.page?.close().catch(() => {});
    } finally {
      clearTimeout(late);
      login.busy--;
      login.touched = Date.now();
    }
    const { data, ...rest } = found;
    log(JSON.stringify({ read: name, ...rest, ...(found.error && { step }), items: Array.isArray(data) ? data.length : undefined, fields: fields(data), ms: Date.now() - began, times, correlation_id: login.correlation }));
    return found;
  }

  async function answer(request, response) {
    const { pathname, searchParams } = new URL(request.url, "http://logins");
    const [, id, what, ...more] = pathname.split("/");
    const reply = (status, data) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(data && JSON.stringify(data));
    };
    if (id === "" && what === undefined) {
      if (request.method === "DELETE") {
        // Before the person logs in again, because logging off can end more than the old login.
        await next(() => now && close(now, "another"));
        return reply((await tunnelIsUp(tunnel)) ? 200 : 503);
      }
      if (request.method !== "POST") return reply(404);
      let given;
      try {
        let sent = "";
        for await (const part of request.setEncoding("utf8")) if ((sent += part).length > MOST) return reply(413);
        given = JSON.parse(sent);
        if (!valid(given)) return reply(400);
      } catch {
        return reply(400);
      }
      return reply(200, { id: await next(() => open(given, correlationId(request))) });
    }
    const login = now;
    if (!login || login.id !== id) return reply(404);
    if (what === "read" && more.length === 1 && request.method === "GET") {
      const recipe = Object.hasOwn(READS, more[0]) ? READS[more[0]] : null;
      if (!recipe || !within(recipe.host, login.given.allowed)) return reply(404);
      const right = asked(recipe, searchParams);
      if (!right) return reply(400);
      login.used = Date.now();
      const found = await readWith(login, more[0], recipe, right);
      login.used = Date.now();
      return reply(200, found);
    }
    if (more.length) return reply(404);
    if (what === "mcp") return mcp(login, request, response);
    if (what === undefined && request.method === "GET") {
      login.used = Date.now(); // the server still needs it, also when the person only talks
      return reply(200, { stopped: login.stopped });
    }
    if (what === undefined && request.method === "DELETE") return reply(200, { logged_off: await next(() => close(login, "done")) });
    return reply(404);
  }

  const server = http.createServer((request, response) =>
    answer(request, response).catch(() => (response.headersSent ? response.destroy() : response.writeHead(500).end())),
  );
  server.on("close", () => clearInterval(timer));
  /** Logs off, for when the app is turned off. */
  server.stop = () => ((stopping = true), next(() => now && close(now, "stopped")));
  return server;
}
