// The few things of a browser that a login needs: cookies, redirects and forms that send themselves. Every address is
// checked before anything is sent to it, and the certificate always is. Nothing is sent twice.
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

import { within } from "./gate.mjs";

const MOST = 2_000_000; // bytes of an answer
const HOPS = 15;

/** The site gave no answer. `code` says why, for the log. */
export class NoAnswer extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const noAnswer = (error) => (error instanceof NoAnswer ? error : new NoAnswer(error.code ?? error.name));

/** `gate` is the address of a proxy from gate.mjs. `trust` is only for tests: what else TLS must know. */
function through(gate, trust) {
  const agent = new https.Agent({ keepAlive: true });
  agent.createConnection = ({ host }, done) => {
    const { hostname, port } = new URL(gate);
    const ask = http.request({ host: hostname, port, method: "CONNECT", path: `${host}:443` });
    ask.once("connect", ({ statusCode }, socket) => {
      if (statusCode !== 200) return socket.destroy(), done(new NoAnswer(`TUNNEL_${statusCode}`));
      const safe = tls.connect({ socket, servername: host, minVersion: "TLSv1.2", ALPNProtocols: ["http/1.1"], ...trust });
      const failed = (error) => done(error);
      safe.once("error", failed);
      safe.once("secureConnect", () => (safe.off("error", failed), done(null, safe)));
    });
    ask.once("error", done);
    ask.end();
  };
  return agent;
}

/** The cookies of one login. They are only in memory. */
export class Cookies {
  #all = [];

  keep(url, lines, allowed) {
    for (const line of lines) {
      const [pair, ...rest] = line.split(";").map((part) => part.trim());
      const at = pair.indexOf("=");
      if (at < 1) continue;
      const about = Object.fromEntries(rest.map((part) => [part.split("=")[0].toLowerCase(), part.slice(part.indexOf("=") + 1)]));
      const domain = (about.domain ?? "").replace(/^\./, "").toLowerCase();
      // A site can only set one for itself, and not for all of .dk.
      if (domain && !(within(url.hostname, [domain]) && within(domain, allowed))) continue;
      const cookie = { name: pair.slice(0, at), value: pair.slice(at + 1), host: domain || url.hostname, exact: !domain, path: about.path?.startsWith("/") ? about.path : "/" };
      this.#all = this.#all.filter((one) => !["name", "host", "path", "exact"].every((key) => one[key] === cookie[key]));
      const gone = about["max-age"] !== undefined ? Number(about["max-age"]) <= 0 : Date.parse(about.expires ?? "") < Date.now();
      if (!gone) this.#all.push(cookie);
    }
  }

  for(url) {
    return this.#all.filter(
      ({ host, exact, path }) =>
        (exact ? url.hostname === host : within(url.hostname, [host])) &&
        (url.pathname === path || url.pathname.startsWith(path.endsWith("/") ? path : `${path}/`)),
    );
  }

  get(url, name) {
    return this.for(url).find((one) => one.name === name)?.value;
  }
}

const NAMES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const decoded = (text) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,4}));/gi, (all, hex, number, name) => {
    const point = hex ? parseInt(hex, 16) : Number(number);
    return name ? (NAMES[name.toLowerCase()] ?? all) : point <= 0x10ffff ? String.fromCodePoint(point) : all;
  });
const attributes = (tag) =>
  Object.fromEntries([...tag.matchAll(/([a-z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map(([, name, a, b, c]) => [name.toLowerCase(), decoded(a ?? b ?? c)]));

/** The forms of a page, each with where it goes and its hidden fields. */
export function forms({ url, text }) {
  return [...text.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map(([, tag, inside]) => {
    const inputs = [...inside.matchAll(/<input\b([^>]*)>/gi)].map(([, input]) => attributes(input));
    return {
      to: new URL(attributes(tag).action ?? "", url),
      fields: Object.fromEntries(inputs.filter((one) => one.name && one.type?.toLowerCase() === "hidden").map((one) => [one.name, one.value ?? ""])),
    };
  });
}

/** `may(url)` is asked before anything is sent, and throws when the login may not go there. */
export function client({ gate, allowed, may, signal, trust, ms = 20_000 }) {
  const agent = through(gate, trust);
  const cookies = new Cookies();

  async function ask(method, address, { form, json, headers = {} } = {}) {
    const url = new URL(address);
    may(url);
    const body = form ? new URLSearchParams(form).toString() : json === undefined ? undefined : JSON.stringify(json);
    const type = form ? "application/x-www-form-urlencoded" : "application/json";
    const cookie = cookies.for(url).map(({ name, value }) => `${name}=${value}`).join("; "); // prettier-ignore
    const sent = {
      Accept: json === undefined ? "text/html,application/json" : "application/json",
      "Accept-Language": "da",
      "User-Agent": "python-requests/2.32.3", // an honest automation client, as the reference projects send; MitID's edge refuses a browser User-Agent from a non-browser client

      ...headers,
      ...(cookie && { Cookie: cookie }),
      ...(body !== undefined && { "Content-Type": type, "Content-Length": Buffer.byteLength(body) }),
    };
    const stop = AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
    return new Promise((resolve, reject) => {
      const request = https.request(url, { method, agent, headers: sent, signal: stop }, (response) => {
        const parts = [];
        let size = 0;
        response.on("data", (part) => ((size += part.length) > MOST ? request.destroy(new NoAnswer("TOO_LONG")) : parts.push(part)));
        response.on("error", (error) => reject(noAnswer(error)));
        response.on("end", () => {
          cookies.keep(url, response.headers["set-cookie"] ?? [], allowed);
          const body = Buffer.concat(parts);
          resolve({ url, status: response.statusCode, to: response.headers.location, type: response.headers["content-type"], body, text: body.toString("utf8") });
        });
      });
      request.on("error", (error) => reject(noAnswer(error)));
      request.end(body);
    });
  }

  /** Goes on from an answer, by redirects and by forms with SAML that the page would send itself, to the first real page. */
  async function follow(answer) {
    for (let hops = 0; hops < HOPS; hops++) {
      const { url, status, to } = answer;
      if (status >= 300 && status < 400 && to) {
        const next = new URL(to, url);
        // What was sent is not sent on to somewhere else.
        answer = await ask("GET", next, { headers: {} });
        continue;
      }
      const form = status === 200 && forms(answer).find(({ fields }) => "SAMLResponse" in fields || "SAMLRequest" in fields);
      if (!form) return answer;
      answer = await ask("POST", form.to, { form: form.fields, headers: { Origin: url.origin } });
    }
    throw new NoAnswer("TOO_MANY_REDIRECTS");
  }

  return {
    ask,
    follow,
    open: async (address) => follow(await ask("GET", address)),
    cookie: (url, name) => cookies.get(url, name),
    /** New connections from here on, because one that has not been used for a while may be closed at the other end. */
    close: () => agent.destroy(),
  };
}
