// A made-up MitID for the tests, with the same words and order as the real one, behind a made-up
// tunnel. Everything typed is made up too.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertion, mitidApi, TERMS } from "./fake_api.mjs";

export const USER = "opdigtet-bruger";
export const PASSWORD = "Opdigtet+kode%ord 9";
export const CODE = "481516";
export const SID = "hemmelig-session";
export const APP = "eboksdk://ngdpoidc/callback?code=hemmelig-engangskode&state=s1";
// The real page has several of these around the one that a person can see.
const HIDDEN = "<input type=text style=visibility:hidden>";
export const STOP = "https://app.example/bank";
const MITID = "https://nemlog-in.mitid.dk";
export const NEXT = "/mitid-core-client-backend/v2/authentication-sessions/secret-session/next";

export async function fakeSite() {
  const site = {
    typed: [], // what the site received, as [host, field, value]
    asked: [], // every address asked for
    card: '[{"Drug": "Hemmelig-medicin", "Dosage": {"Text": "1 tablet"}}]', // what the API of the medicine card answers
    up: true,
    service: "Sundhed.dk",
    code: CODE, // the one that is right
    wrong: "Koden er forkert. Prøv igen.",
    digits: false, // a field for each digit
    framed: true, // the code and the password are in a frame that comes a little later, as at the real MitID
    quiet: false, // only the frame says what it is for
    buttonMs: 0, // before the button before MitID does something
    pages: {}, // instead of the usual ones
    session: false,
    logsOff: true,
    moves: true, // the login also works in another browser
  };
  const top = () => `<!doctype html><meta charset=utf-8><h1>Log på hos ${site.service}</h1>`;
  const form = (action, label, input, button, error = "") =>
    `${top()}<p>${error}</p><form method=post action="${action}"><label>${label} ${input}</label><button>${button}</button></form>`;
  const user = (error) => form("/user", "BRUGER-ID", `${HIDDEN}<input name=user>${HIDDEN}`, "FORTSÆT", error) + "Glemt bruger-ID?";
  const inFrame = (says, html) =>
    site.framed
      ? `${top()}<h2 class=mitid-core-authenticator__header>${site.quiet ? "" : says}</h2><a href=/skift>Skift MitID identifikationsmiddel</a><iframe></iframe><script>
        setTimeout(() => (document.querySelector("iframe").contentDocument.body.innerHTML = ${JSON.stringify(html.replace("<form", "<form target=_top"))}), 400);</script>`
      : html;
  const code = (error) => inFrame("Engangskode", codeForm(error));
  const codeForm = (error) =>
    form("/code", "ENGANGSKODE", site.digits ? '<input name=code type=tel maxlength=1 style="width:1em">'.repeat(6) : "<input name=code type=tel>", "FORTSÆT", error) +
    "Tryk på din kodeviser";
  const password = (error) => inFrame("Adgangskode", passwordForm(error));
  const passwordForm = (error) => form("/password", "ADGANGSKODE", "<input name=password type=password>", "GODKEND", error);
  // What MitID's own program shows after an error: a box and a button, and no field until the button is pressed.
  // The words are made up. The names of the parts are the real ones.
  const box = (text, code, button = true) => {
    const shown = `<div class="mitid-notification__content mitid-notification--error" role=alert><p class=mitid-notification__message>${text}</p></div>
      ${button ? `<button id=mitid-retry-button onclick="location='/igen'">Prøv igen</button>` : ""}`;
    return `${top()}<h2 class=mitid-core-authenticator__header>Engangskode</h2><div id=box></div><a href=/skift>Skift MitID identifikationsmiddel</a>
      <script>fetch("${NEXT}?error=${code}", { method: "POST" }).then((answer) => answer.text()).then(() => (document.getElementById("box").innerHTML = ${JSON.stringify(shown)}))</script>`;
  };
  /** New terms in place of the next step, with a button that can only be pressed when the box is ticked. */
  const newTerms = (given, { box: has = true } = {}) => `${top()}<div class=mitid-core-terms>Koden er forkert. MitID kan være spærret. Bruger-id, engangskode, adgangskode.</div>
    ${has ? '<label for=mitid-accept-terms-check><input id=mitid-accept-terms-check type=checkbox style="opacity:0;position:absolute" onchange="document.getElementById(`mitid-accept-terms-button`).disabled = !this.checked">Ja</label>' : ""}
    <button id=mitid-accept-terms-button ${has ? "disabled" : ""}>Fortsæt</button><script>
    const next = () => fetch("${NEXT}?terms=${given}", { method: "POST" }).then((answer) => answer.json());
    next();
    document.getElementById("mitid-accept-terms-button").onclick = async () => {
      const sent = await fetch("${NEXT.replace("/v2/", "/v1/").replace("/next", "/legaldocument")}", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documentType: "${given}" }) });
      if (sent.ok && !(await next()).terms) location = "/igen";
    };</script>`;
  const page = {
    "www.mitid.dk/vilkaar": () => `<nav>Menu</nav><main><h1>Vilk&#xE5;r</h1><script>x</script><p>Koden er <b>kun</b> din.</p></main>`,
    "nemlog-in.mitid.dk/igen": () => code(""),
    [`nemlog-in.mitid.dk${NEXT.replace("/v2/", "/v1/").replace("/next", "/legaldocument")}`]: (_, { json }) => {
      if (site.ended) return { html: JSON.stringify({ userMessage: { supportErrorId: "CCL002" } }), status: 400 };
      site.accepted.push(json.documentType);
      return { html: "{}" };
    },
    [`nemlog-in.mitid.dk${NEXT}`]: (_, { query }) => query.get("terms") ? JSON.stringify(site.accepted.includes(query.get("terms")) ? {} : { terms: { ...TERMS, type: query.get("terms") } }) : JSON.stringify({ errors: [{ errorCode: query.get("error"), message: "Example Person", userMessage: { supportErrorId: "TOK123" } }] }),
    "www.sundhed.dk/login/unsecure/logon.ashx": () => ({ to: "https://login.nemlog-in.dk/" }),
    "login.nemlog-in.dk/": () => ({ to: `${MITID}/login/mitid` }),
    // The button is at MitID's own address, on a page that does not say which site the login is to.
    "nemlog-in.mitid.dk/login/mitid": (sent, { method }) => method === "POST" ? assertion(sent) : ({ cookie: ["SessionUuid=uuid-secret; Secure; Path=/", "Challenge=challenge-secret; Secure; Path=/"], html: `<!doctype html><meta charset=utf-8><h1>Log på med MitID</h1>
      <form action="/login/mitid" method="post"><input type="hidden" name="__RequestVerificationToken" value="verification-secret"><input type="hidden" name="MitIDUseConfirmed" value="False"><input type="hidden" name="MitIDAuthCode" value=""></form>
      <button id=mitIDConfirmation type=button>Fortsæt til login</button><h1>Driftstatus</h1><script>
      setTimeout(() => (mitIDConfirmation.onclick = () => (location = "/")), ${site.buttonMs});</script>` }),
    "nemlog-in.mitid.dk/": () => user(""),
    "nemlog-in.mitid.dk/user": (sent) => (sent.user === USER ? code("") : user("Bruger-ID findes ikke.")),
    "nemlog-in.mitid.dk/code": (sent) => (sent.code === site.code ? password("") : code(site.wrong)),
    "nemlog-in.mitid.dk/password": (sent) => {
      if (sent.password !== PASSWORD) return password("Adgangskoden er forkert.");
      site.session = true;
      return { to: site.after ?? "https://www.sundhed.dk/borger/min-side/" };
    },
    // The person is only logged in with the cookie. The page also shows what the browser remembers.
    "www.sundhed.dk/borger/min-side/": (_, { cookie }) => ({
      ...(!cookie && { cookie: `sid=${SID}; HttpOnly; Secure; Path=/` }),
      html: `<h1>Min side</h1>Hemmelig-medicin <a href=/>Min Side / Log af</a><a href=/medicin>Medicinkort</a><p id=has></p><script>
        const open = indexedDB.open("x");
        open.onupgradeneeded = () => open.result.createObjectStore("s");
        open.onsuccess = () => {
          const had = open.result.transaction("s").objectStore("s").get("k");
          had.onsuccess = () => {
            has.textContent = ["had", localStorage.k, sessionStorage.k, had.result].join(" ");
            ${cookie ? "" : 'localStorage.k = "local"; sessionStorage.k = "session"; open.result.transaction("s", "readwrite").objectStore("s").put("indexed", "k");'}
          };
        };</script>`,
    }),
    "www.sundhed.dk/medicin": (_, { cookie }) => (cookie ? "<h1>Medicinkort</h1><a href=https://www.example.com/>Andet sted</a>" : "<h1>Log ind</h1>"),
    // As on sundhed.dk, the API wants a header that the page has made.
    "www.sundhed.dk/borger/min-side/min-sundhedsjournal/medicinkortet/": () => `<script>fetch("/app/medicinkort2borger/api/v1/ordinations/overview/", { headers: { "x-page": "made-here" } })</script>`,
    "www.sundhed.dk/app/medicinkort2borger/api/v1/ordinations/overview/": () => "{}",
    "www.sundhed.dk/app/medicinkort2borger/api/v1/ordinations/": (_, { cookie, headers }) => (cookie && headers["x-page"] === "made-here" ? site.card : "<h1>Log ind</h1>"),
    ...Object.fromEntries(
      [
        ["medicinkortet", "medicinkort2borger", "prescriptions/", "connected"],
        ["laboratoriesvar", "proevesvarportal", "svaroversigt", "fra"],
        ["vaccinationer", "vaccination", "effectuatedvaccinations/", "orderBy"],
        ["henvisninger", "DenNationaleHenvisningsformidling", "henvisninger", ""],
      ].flatMap(([page, app, path, needs]) => [
        // The page writes the address its own way, and it is not always with the same capitals.
        ...(page === "medicinkortet" ? [] : [[`www.sundhed.dk/borger/min-side/min-sundhedsjournal/${page}/`, () => `<script>fetch("/app/${app.toLowerCase()}/api/v1/first", { headers: { "x-page": "${app}" } })</script>`]]),
        [
          `www.sundhed.dk/app/${app}/api/v1/${path}`,
          (_, { cookie, headers, query }) =>
            cookie && headers["x-page"] === (page === "medicinkortet" ? "made-here" : app) && (!needs || query.get(needs)) ? JSON.stringify([{ Id: `Hemmelig-${path}` }]) : "<h1>Log ind</h1>",
        ],
      ]),
    ),
    "www.sundhed.dk/login/unsecure/logout.ashx": () => ({ to: "https://login.sundhed.dk/Auth/Logout" }),
    "login.sundhed.dk/Auth/Logout": () => {
      if (site.logsOff) site.session = false;
      return { to: "https://www.sundhed.dk/service/logget-af-sundheddk/" };
    },
    "www.sundhed.dk/service/logget-af-sundheddk/": () => "<h1>Du er logget af</h1>",
    "www.sundhed.dk/api/login/isloggedin": (_, { cookie, moved }) => JSON.stringify({ IsLoggedIn: Boolean(site.session && cookie && (site.moves || !moved)) }),
    // A login that ends at an address of an app, which a browser cannot open.
    "gateway.digitalpost.dk/auth/oauth/authorize": () => ({ to: "https://login.nemlog-in.dk/" }),
    "gateway.digitalpost.dk/auth/callback": () => ({ to: APP }),
    // Another site with another MitID name, no button first, and no way to see whether one is logged in.
    "consent.bank.example/start": () => ({ to: "https://bank.mitid.example/" }),
    "bank.mitid.example/": () => user(""),
    "bank.mitid.example/user": () => code(""),
    "bank.mitid.example/code": () => password(""),
    "bank.mitid.example/password": () => ({ to: "https://consent.bank.example/accounts" }),
    "consent.bank.example/accounts": () => "<h1>Vælg konti</h1><a href=/approve>Godkend</a>",
    "consent.bank.example/approve": () => ({ to: `${STOP}?code=hemmelig-kode&state=s1` }),
  };

  Object.assign(page, mitidApi(site, { user: USER, password: PASSWORD }));

  const dir = mkdtempSync(join(tmpdir(), "mitid-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=fake",
    "-keyout", join(dir, "key"), "-out", join(dir, "cert")], { stdio: "ignore" }); // prettier-ignore
  const web = https.createServer({ key: readFileSync(join(dir, "key")), cert: readFileSync(join(dir, "cert")) }, async (request, response) => {
    let text = "";
    for await (const part of request) text += part;
    const host = request.headers.host;
    const { pathname: path, searchParams: query } = new URL(request.url, "https://x");
    site.asked.push(host + path);
    const sent = {};
    const isJson = request.headers["content-type"] === "application/json";
    for (const [name, value] of new URLSearchParams(isJson ? "" : text)) sent[name] = (sent[name] ?? "") + value;
    for (const [name, value] of Object.entries(sent)) site.typed.push([host, name, value]);
    const about = { cookie: (request.headers.cookie ?? "").includes(SID), moved: Boolean(request.headers["x-moved"]), headers: request.headers, query, method: request.method };
    about.cookies = Object.fromEntries((request.headers.cookie ?? "").split("; ").map((one) => one.split("=")));
    if (isJson) about.json = JSON.parse(text || "{}");
    if (about.moved) site.onMoved?.();
    const made = (site.pages[host + path] ?? page[host + path])?.(sent, about);
    if (made?.to) return response.writeHead(303, { Location: made.to }).end();
    response.writeHead(made?.status ?? (made == null ? 404 : 200), { "Content-Type": made?.type ?? "text/html; charset=utf-8", ...(made?.cookie && { "Set-Cookie": made.cookie }) });
    response.end(made?.html ?? made ?? "");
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
    parts: { user, code, password, box, newTerms, top, codeForm, passwordForm },
    tunnel: `http://127.0.0.1:${tunnel.address().port}`,
    close() {
      for (const server of [web, tunnel]) server.close(), server.closeAllConnections();
    },
  });
}
