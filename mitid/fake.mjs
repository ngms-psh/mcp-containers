// A made-up MitID for the tests, with the same words and order as the real one, behind a made-up
// tunnel. Everything typed is made up too.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const USER = "opdigtet-bruger";
export const PASSWORD = "Opdigtet+kode%ord 9";
export const CODE = "481516";
const MITID = "https://nemlog-in.mitid.dk";

export async function fakeSite() {
  const site = {
    typed: [], // what the site received, as [host, field, value]
    asked: [], // every address asked for
    up: true,
    service: "Sundhed.dk",
    code: CODE, // the one that is right
    wrong: "Koden er forkert. Prøv igen.",
    digits: false, // a field for each digit
    pages: {}, // instead of the usual ones
    session: false,
    logsOff: true,
  };
  const top = () => `<!doctype html><meta charset=utf-8><h1>Log på hos ${site.service}</h1>`;
  const form = (action, label, input, button, error = "") =>
    `${top()}<p>${error}</p><form method=post action="${action}"><label>${label} ${input}</label><button>${button}</button></form>`;
  const user = (error) => form("/user", "BRUGER-ID", "<input name=user>", "FORTSÆT", error) + "Glemt bruger-ID?";
  const code = (error) =>
    form("/code", "ENGANGSKODE", site.digits ? '<input name=code type=tel maxlength=1 style="width:1em">'.repeat(6) : "<input name=code type=tel>", "FORTSÆT", error) +
    "Tryk på din kodeviser";
  const password = (error) => form("/password", "ADGANGSKODE", "<input name=password type=password>", "GODKEND", error);
  const page = {
    "www.sundhed.dk/login/unsecure/logon.ashx": () => ({ to: "https://login.nemlog-in.dk/" }),
    "login.nemlog-in.dk/": () => `<a id=mitIDConfirmation href="${MITID}/">Fortsæt til login</a>`,
    "nemlog-in.mitid.dk/": () => user(""),
    "nemlog-in.mitid.dk/user": (sent) => (sent.user === USER ? code("") : user("Bruger-ID findes ikke.")),
    "nemlog-in.mitid.dk/code": (sent) => (sent.code === site.code ? password("") : code(site.wrong)),
    "nemlog-in.mitid.dk/password": (sent) => {
      if (sent.password !== PASSWORD) return password("Adgangskoden er forkert.");
      site.session = true;
      return { to: "https://www.sundhed.dk/borger/min-side/" };
    },
    "www.sundhed.dk/borger/min-side/": () => "<h1>Min side</h1>Hemmelig-medicin <a href=/af>Log af</a>",
    "www.sundhed.dk/af": () => {
      if (site.logsOff) site.session = false;
      return "<h1>Du er logget af</h1>";
    },
    "www.sundhed.dk/api/login/isloggedin": () => JSON.stringify({ IsLoggedIn: site.session }),
  };

  const dir = mkdtempSync(join(tmpdir(), "mitid-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=fake",
    "-keyout", join(dir, "key"), "-out", join(dir, "cert")], { stdio: "ignore" }); // prettier-ignore
  const web = https.createServer({ key: readFileSync(join(dir, "key")), cert: readFileSync(join(dir, "cert")) }, async (request, response) => {
    let text = "";
    for await (const part of request) text += part;
    const host = request.headers.host;
    const path = new URL(request.url, "https://x").pathname;
    site.asked.push(host + path);
    const sent = {};
    for (const [name, value] of new URLSearchParams(text)) sent[name] = (sent[name] ?? "") + value;
    for (const [name, value] of Object.entries(sent)) site.typed.push([host, name, value]);
    const made = (site.pages[host + path] ?? page[host + path])?.(sent);
    if (made?.to) return response.writeHead(303, { Location: made.to }).end();
    response.writeHead(made === undefined ? 404 : 200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(made ?? "");
  });
  rmSync(dir, { recursive: true });
  const tunnel = http.createServer((request, response) => response.writeHead(site.up ? 200 : 503).end());
  tunnel.on("connect", (request, browser) => {
    const out = net.connect(web.address().port, "127.0.0.1", () => {
      browser.write("HTTP/1.1 200 OK\r\n\r\n");
      browser.pipe(out).pipe(browser);
    });
    for (const socket of [out, browser]) socket.on("error", () => (out.destroy(), browser.destroy()));
  });
  for (const server of [web, tunnel]) await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return Object.assign(site, {
    parts: { user, code, password, top },
    tunnel: `http://127.0.0.1:${tunnel.address().port}`,
    close() {
      for (const server of [web, tunnel]) server.close(), server.closeAllConnections();
    },
  });
}
