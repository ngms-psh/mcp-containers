import assert from "node:assert/strict";
import dgram from "node:dgram";
import { readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { afterEach, beforeEach, test } from "node:test";

import { chromium } from "playwright-core";

import { APP, CODE, fakeSite, NEXT, PASSWORD, USER } from "./fake.mjs";
import { logIn, REASONS } from "./login.mjs";
import { SERVICES } from "./services.mjs";

const WRONG = "000000";
const MITID = "nemlog-in.mitid.dk";
let site;
beforeEach(async () => (site = await fakeSite()));
afterEach(() => site.close());

/** Logs in with these codes, one for each time it asks. */
async function login(codes = [CODE], options = {}) {
  const asked = [];
  const result = await logIn({
    chromium,
    service: SERVICES.sundhed,
    credentials: { user: USER, password: PASSWORD },
    askForCode: async (attempt, last) => {
      asked.push([attempt, last, site.typed.length]);
      return codes[attempt - 1];
    },
    tunnel: site.tunnel,
    waitMs: 4_000,
    stuckMs: 500,
    context: { ignoreHTTPSErrors: true },
    ...options,
  });
  // Nothing that was typed, and nothing from the site, is in what goes to the log.
  for (const secret of [USER, PASSWORD, CODE, WRONG, "medicin"]) {
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  if (!result.ok) assert.ok(result.reason in REASONS);
  return { ...result, asked };
}
const fields = () => site.typed.map(([, name]) => name);
const never = (name) => assert.ok(!fields().includes(name), `${name} was typed`);

test("user ID, code, password, and logged off again", async () => {
  const result = await login();
  assert.deepEqual([result.ok, result.loggedOff], [true, true]);
  assert.deepEqual(site.typed, [[MITID, "user", USER], [MITID, "code", CODE], [MITID, "password", PASSWORD]]);
  assert.deepEqual(result.asked, [[1, null, 1]]); // not before the user ID was accepted
  assert.equal(site.session, false);
  const { browser, network, page, ready, loggedIn } = result.times; // so the log shows where the time goes
  assert.deepEqual([browser, network, page, ready, loggedIn].sort((a, b) => a - b).slice(2), [page, ready, loggedIn]);
});

test("the button before MitID is pressed again when the page was not ready for it", async () => {
  site.buttonMs = 600;
  assert.equal((await login([CODE], { againMs: 500 })).ok, true);
});

test("the code and the password on the page itself", async () => {
  site.framed = false;
  assert.equal((await login()).ok, true);
  assert.deepEqual(fields(), ["user", "code", "password"]);
});

test("it waits for the code field and does not choose something else", async () => {
  site.quiet = true;
  assert.equal((await login([WRONG, CODE])).ok, true);
  assert.ok(!site.asked.includes(`${MITID}/skift`));
});

test("nothing is typed in a frame from another address", async () => {
  for (const host of ["login.nemlog-in.dk", "other.sundhed.dk"]) {
    site.pages[`${MITID}/user`] = () => `${site.parts.top()}Engangskode<iframe src="https://${host}/frame"></iframe>`;
    site.pages[`${host}/frame`] = () => site.parts.codeForm("");
    const { reason, saw } = await login();
    assert.deepEqual([reason, saw.fields], ["changed", ["tel in a frame"]]);
  }
  never("code");
});

test("a field for each digit", async () => {
  site.digits = true;
  assert.equal((await login()).ok, true);
  assert.equal(site.typed[1][2], CODE);
});

test("the second code can be right", async () => {
  const result = await login([WRONG, CODE]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.asked.map(([attempt, last]) => [attempt, last]), [[1, null], [2, "wrong_code"]]);
});

test("it stops after two wrong codes, so the code display is not locked", async () => {
  const result = await login([WRONG, WRONG, CODE]);
  assert.equal(result.reason, "wrong_code");
  assert.deepEqual(fields(), ["user", "code", "code"]);
});

test("it can be given fewer tries", async () => {
  assert.equal((await login([WRONG, CODE], { tries: 1 })).reason, "wrong_code");
  assert.deepEqual(fields(), ["user", "code"]);
});

test("a code that is too old", async () => {
  site.wrong = "Koden er udløbet.";
  const result = await login([WRONG, WRONG]);
  assert.deepEqual([result.reason, result.asked[1][1]], ["expired_code", "expired_code"]);
});

test("MitID can refuse the code after the password", async () => {
  const usual = site.parts;
  let first = true;
  site.pages[`${MITID}/password`] = () => {
    if (!first) return (site.session = true), { to: "https://www.sundhed.dk/borger/min-side/" };
    first = false;
    return usual.code("Koden er forkert.");
  };
  assert.equal((await login([CODE, CODE])).ok, true);
});

const WARNING = "Engangskoden er forkert. Taster du forkert tre gange, bliver din kodeviser spærret.";
const refusal = { code: "TOTP_INVALID", number: "TOK123" };

test("after a refused code MitID shows a box with a button, and the second code can be right", async () => {
  const { password, box } = site.parts;
  for (const code of ["TOTP_INVALID", "something.new"]) {
    site.pages[`${MITID}/code`] = (sent) => (sent.code === CODE ? password("") : box(WARNING, code));
    const result = await login([WRONG, CODE]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.asked.map(([attempt, last]) => [attempt, last]), [[1, null], [2, "wrong_code"]]);
    assert.deepEqual(result.errors, [{ ...refusal, code }]);
  }
  assert.ok(!site.asked.includes(`${MITID}/skift`));
});

test("a box about the last code is a wrong code and not a lock, and the button is not pressed", async () => {
  site.pages[`${MITID}/code`] = () => site.parts.box(WARNING, "TOTP_INVALID");
  const result = await login([WRONG], { tries: 1 });
  assert.deepEqual([result.reason, result.errors], ["wrong_code", [refusal]]);
  assert.ok(!site.asked.includes(`${MITID}/igen`));
  assert.ok(!JSON.stringify(result).includes("Example"));
});

for (const button of [true, false])
  test(`a box that says it is locked stops the login, ${button ? "also with" : "and without"} a button`, async () => {
    site.pages[`${MITID}/code`] = () => site.parts.box("Koden er forkert. Din kodeviser er midlertidigt spærret.", "TOTP_INVALID", button);
    assert.equal((await login([WRONG, CODE])).reason, "locked");
    assert.deepEqual(fields(), ["user", "code"]);
  });

test("a box about the password stops the login, also when it has words about the code", async () => {
  for (const code of ["PASSWORD_INVALID", "something.new"]) {
    site.typed.length = 0;
    site.pages[`${MITID}/password`] = () => site.parts.box("Adgangskoden er forkert. Brug ikke din engangskode her.", code);
    assert.equal((await login([CODE, CODE])).reason, "wrong_password");
    assert.deepEqual(fields(), ["user", "code", "password"]);
  }
});

test("a box about something else is not a refused code", async () => {
  site.pages[`${MITID}/code`] = () => site.parts.box("Der skete en teknisk fejl.", "core.unavailable");
  const result = await login([CODE, CODE]);
  assert.deepEqual([result.reason, result.errorCode, result.errors[0].code], ["unknown_error", "core.unavailable", "core.unavailable"]);
  assert.deepEqual(fields(), ["user", "code"]);
});

test("new terms, a login that MitID ends, a page that is down and a refused program have their own reasons", async () => {
  const code = site.pages[`${MITID}/code`];
  site.pages[`${MITID}/code`] = () => `<h1>Nye vilkår</h1><p>MitID kan blive spærret</p><script>fetch("${NEXT}", { method: "POST" })</script>`;
  const next = site.pages[`${MITID}${NEXT}`];
  site.pages[`${MITID}${NEXT}`] = () => JSON.stringify({ terms: { title: "secret" } });
  const result = await login();
  assert.equal(result.reason, "terms");
  assert.ok(!JSON.stringify(result).includes("secret"));
  site.pages[`${MITID}/code`] = () => `<h1>Login</h1><script>fetch("${NEXT}", { method: "POST" })</script>`;
  site.pages[`${MITID}${NEXT}`] = () => JSON.stringify({ flowCancelled: true });
  assert.equal((await login()).reason, "ended_by_mitid");
  Object.assign(site.pages, { [`${MITID}/code`]: code, [`${MITID}${NEXT}`]: next });
  site.pages[`${MITID}/user`] = () => ({ html: "Down", status: 503 });
  site.pages["login.nemlog-in.dk/"] = () => ({ to: `https://${MITID}/user` });
  const down = await login();
  assert.deepEqual([down.reason, down.site], ["no_page", "mitid"]);
  site.pages[`${MITID}/user`] = () => ({ html: "Access Denied", status: 403 });
  assert.equal((await login()).reason, "program_refused");
});

test("nobody types the code", async () => {
  assert.equal((await login([null])).reason, "no_code");
  never("code");
});

test("the password is only tried once", async () => {
  const result = await login([CODE, CODE], { credentials: { user: USER, password: "forkert-ord" } });
  assert.equal(result.reason, "wrong_password");
  assert.ok(!JSON.stringify(result).includes("forkert-ord"));
  assert.equal(fields().filter((name) => name === "password").length, 1);
});

test("an unknown user ID", async () => {
  assert.equal((await login([], { credentials: { user: "en-anden", password: PASSWORD } })).reason, "wrong_user");
});

test("what MitID calls the site is only written down", async () => {
  site.service = "Sundhed";
  const result = await login();
  assert.deepEqual([result.ok, result.name], [true, "Sundhed"]);
});

test("a login that passes another address gets nothing, also one of the same domain", async () => {
  for (const host of ["other.sundhed.dk", "other.nemlog-in.dk", "www.mitid.dk"]) {
    site.pages["login.nemlog-in.dk/"] = () => ({ to: `https://${host}/` });
    site.pages[`${host}/`] = () => ({ to: `https://${MITID}/` });
    const { reason, saw, expected } = await login();
    assert.deepEqual([reason, saw.host], ["wrong_address", host]);
    assert.deepEqual(expected.host, ["www.sundhed.dk", "login.sundhed.dk", "login.nemlog-in.dk", MITID]);
  }
  assert.deepEqual(site.typed, []);
});

test("the log has what was expected and what was seen when it stops", async () => {
  site.pages[`${MITID}/`] = () => `${site.parts.top()}<button>Noget nyt</button>`;
  const { expected, saw } = await login();
  assert.deepEqual(expected, { host: MITID, name: "Sundhed.dk" });
  assert.deepEqual(saw, { host: MITID, path: "/", headings: ["Log på hos Sundhed.dk"], buttons: ["Noget nyt"], status: 200 });
});

test("the log has no ID from the address, and nothing that was typed", async () => {
  const long = "a".repeat(30);
  site.pages["login.nemlog-in.dk/"] = () => ({ to: `https://${MITID}/session/${long}/a1b2/side?token=hemmelig` });
  site.pages[`${MITID}/session/${long}/a1b2/side`] = () => `<h1>Hej ${USER.toUpperCase()}</h1><h1>Sag 123456</h1><h1>Noget nyt</h1>`;
  assert.deepEqual((await login()).saw, { host: MITID, path: "/session/.../.../side", headings: ["Noget nyt"], buttons: [], status: 200 });
});

test("after something was typed, the log has nothing that a page says, and no new part of an address", async () => {
  const name = "<h1 class=mitid-core-new>Hej Example Person</h1><button>Example Person</button>";
  site.pages["www.sundhed.dk/borger/min-side/"] = () => name;
  let { reason, saw, expected } = await login();
  assert.deepEqual([reason, saw, expected.host], ["changed", { host: "www.sundhed.dk", path: "/.../.../", parts: ["mitid-core-new"], buttons: [], fields: [], status: 200 }, "www.sundhed.dk"]);
  site.pages[`${MITID}/code`] = () => ({ to: `https://${MITID}/login/Example-Person` });
  site.pages[`${MITID}/login/Example-Person`] = () => name;
  ({ reason, saw } = await login());
  assert.deepEqual([reason, saw], ["changed", { host: MITID, path: "/login/...", parts: ["mitid-core-new"], buttons: [], fields: [], status: 200 }]);
});

/** MitID's answer about what comes next, which its page asks for. The order and the names are those of the real one. */
function asksNext(page, ...answers) {
  const was = site.parts[page];
  const ask = answers.map((_, i) => `fetch("${NEXT}?${page}=${i}", { method: "POST" });`).join("");
  site.pages[`${MITID}/${{ code: "user", password: "code" }[page]}`] = () => `${was("")}<script>${ask}</script>`;
  const before = site.pages[MITID + NEXT];
  site.pages[MITID + NEXT] = (sent, about) =>
    about.query.has(page)
      ? JSON.stringify({ errors: [], nextSessionId: "secret-next", nextAuthenticator: { authenticatorSessionFlowKey: "secret-flow", authenticatorSessionId: "secret-step", ...answers[about.query.get(page)] } })
      : before(sent, about);
}
const HASH = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";

test("the log has where MitID's programs for the code and the password are, and nothing else from that answer", async () => {
  asksNext("code", { authenticatorType: "TOKEN", eafeUrl: "https://www.mitid.dk/code/v1/code.js?session=secret", eafeHash: HASH });
  asksNext("password", { authenticatorType: "PASSWORD", eafeUrl: "https://www.mitid.dk/password/v1/password.js", eafeHash: HASH });
  const result = await login();
  assert.equal(result.ok, true);
  assert.deepEqual(result.programs, {
    TOKEN: { url: "https://www.mitid.dk/code/v1/code.js", hash: HASH },
    PASSWORD: { url: "https://www.mitid.dk/password/v1/password.js", hash: HASH },
  });
  assert.ok(!JSON.stringify(result).includes("secret"));
});

test("when MitID's answer is not as expected, the log only says what, and the login goes on", async () => {
  const right = { authenticatorType: "TOKEN", eafeUrl: "https://www.mitid.dk/code.js", eafeHash: HASH };
  const wrong = [
    [{ eafeUrl: "https://www.mitid.dk.example/code.js" }, "address"],
    [{ eafeUrl: "http://www.mitid.dk/code.js" }, "address"],
    [{ eafeUrl: undefined }, "address", "path"],
    [{ eafeUrl: `https://www.mitid.dk/${USER}/code.js` }, "path"],
    [{ eafeUrl: "https://www.mitid.dk/secret-session/code.js" }, "path"],
    [{ eafeUrl: "https://www.mitid.dk/secret-flow/code.js" }, "path"],
    [{ eafeHash: "Example Person" }, "hash"],
    [{ eafeHash: undefined }, "hash"],
    [{ authenticatorType: "Example Person" }, "type"],
  ];
  const names = wrong.map((_, i) => `STEP_${"ABCDEFGHI"[i]}`);
  asksNext("code", ...wrong.map(([one], i) => ({ ...right, authenticatorType: names[i], ...one })));
  const result = await login();
  assert.equal(result.ok, true);
  for (const [i, [, ...unexpected]] of wrong.entries()) {
    assert.deepEqual(result.programs[unexpected[0] === "type" ? "unknown" : names[i]].unexpected, unexpected);
  }
  assert.ok(!/secret|example|www/i.test(JSON.stringify(result.programs)));
});

test("the rest of the code is not typed when the page goes to another address", async () => {
  site.digits = true;
  const page = (at) => `${site.parts.codeForm("")}<script>document.querySelectorAll("input")[1].oninput = () => (${at});</script>`;
  site.pages[`${MITID}/user`] = () => page('location = "https://other.sundhed.dk/x"');
  site.pages["other.sundhed.dk/x"] = () => site.parts.codeForm("") + "<script>for (const one of document.querySelectorAll('input')) one.oninput = () => fetch('/got');</script>";
  assert.equal((await login()).ok, false);
  assert.ok(!site.asked.includes("other.sundhed.dk/got"));
});

test("the address is checked again before the code and the password", async () => {
  const { code, password } = site.parts;
  site.pages["login.nemlog-in.dk/code"] = () => password("");
  site.pages["login.nemlog-in.dk/user"] = () => code("");
  site.pages[`${MITID}/code`] = () => ({ to: "https://login.nemlog-in.dk/code" });
  assert.equal((await login()).reason, "changed");
  site.pages[`${MITID}/user`] = () => ({ to: "https://login.nemlog-in.dk/user" });
  assert.equal((await login()).reason, "changed");
  assert.deepEqual(fields(), ["user", "code", "user"]);
});

test("the same page on another address gets nothing", async () => {
  site.pages["login.nemlog-in.dk/"] = () => site.parts.user("");
  assert.equal((await login()).reason, "changed");
  assert.deepEqual(site.typed, []);
});

test("an address that is not the login's own is never opened", async () => {
  site.pages["login.nemlog-in.dk/"] = () => ({ to: "https://nemlog-in.mitid.dk.example/" });
  assert.equal((await login()).reason, "wrong_address");
  site.pages["login.nemlog-in.dk/"] = undefined;
  site.pages[`${MITID}/user`] = () =>
    `${site.parts.code("")}<img src="https://spy.example/?a">`;
  assert.equal((await login()).ok, true);
  assert.ok(!site.asked.some((address) => address.includes("example")));
});

test("the site does not answer", async () => {
  site.pages["www.sundhed.dk/login/unsecure/logon.ashx"] = () => ({ to: "https://www.sundhed.dk:81/" });
  assert.equal((await login()).reason, "no_page");
});

test("the page can't go around the tunnel", async () => {
  let around = 0;
  const web = net.createServer((socket) => (around++, socket.destroy()));
  await new Promise((ready) => web.listen(0, ready));
  const stun = dgram.createSocket("udp4").on("message", () => around++);
  await new Promise((ready) => stun.bind(0, ready));
  const own = Object.values(os.networkInterfaces()).flat().map((one) => one.address);
  const addresses = [...own.filter((one) => one.includes(".")), "localhost"];
  site.pages[`${MITID}/user`] = () => `${site.parts.code("")}<script>
    for (const host of ${JSON.stringify(addresses)}) {
      fetch("https://" + host + ":${web.address().port}/", {mode: "no-cors"}).catch(() => 0);
      new WebSocket("wss://" + host + ":${web.address().port}/");
      const pc = new RTCPeerConnection({iceServers: [{urls: "stun:" + host + ":${stun.address().port}"}]});
      pc.createDataChannel("x");
      pc.setLocalDescription();
    }</script>`;
  const wait = () => new Promise((later) => setTimeout(() => later(CODE), 2_000));
  try {
    assert.equal((await login([], { askForCode: wait })).ok, true);
    assert.equal(around, 0);
  } finally {
    web.close();
    stun.close();
  }
});

/** Nordea as we think it is, behind Enable Banking. Nobody has seen the real pages yet. */
function nordea() {
  site.service = "Nordea";
  const { user, code, password } = site.parts;
  Object.assign(site.pages, {
    "tilisy.enablebanking.com/ais/start": () => "<button>Afbryd</button><button onclick=\"location='https://login.nordea.dk/'\">Fortsæt godkendelse</button>",
    "login.nordea.dk/": () => "<h1>Log på</h1><a href=/app>Nordea ID-app</a><a href=https://nordea.mitid.dk/>MitID</a>",
    "nordea.mitid.dk/": () => user(""),
    "nordea.mitid.dk/user": () => code(""),
    "nordea.mitid.dk/code": () => password(""),
    "nordea.mitid.dk/password": () => ({ to: "https://consent.nordea.com/accounts" }),
    "consent.nordea.com/accounts": () => "<h1>Vælg konti</h1>",
  });
  return { ...SERVICES.nordea, start: "https://tilisy.enablebanking.com/ais/start?sessionid=1" };
}

test("Nordea: on from Enable Banking, MitID is chosen, and it ends at the bank", async () => {
  let open;
  const result = await login([CODE], { service: nordea(), handOver: async (login) => ((open = login), "id") });
  assert.deepEqual([result.ok, result.held], [true, "id"]);
  assert.equal(open.address, "https://consent.nordea.com/accounts");
  assert.deepEqual(site.typed.map(([host, name]) => [host, name]), [["nordea.mitid.dk", "user"], ["nordea.mitid.dk", "code"], ["nordea.mitid.dk", "password"]]);
});

test("Nordea: where it stopped is told, without the address, and nothing is typed", async () => {
  const service = nordea();
  site.pages["login.nordea.dk/"] = () => "<h1>Noget nyt</h1>";
  let result = await login([CODE], { service });
  assert.deepEqual([result.reason, result.host], ["changed", "login.nordea.dk"]);
  site.pages["login.nordea.dk/"] = () => ({ to: "https://other.example/secret?medicin=1" });
  result = await login([CODE], { service });
  assert.deepEqual([result.reason, result.host], ["wrong_address", "other.example"]);
  assert.deepEqual(site.typed, []);
});

test("a QR code stops it", async () => {
  site.pages[`${MITID}/user`] = () => `${site.parts.top()}Åbn MitID app og scan QR-koden`;
  const result = await login();
  assert.equal(result.reason, "qr");
  assert.deepEqual(result.asked, []);
});

test("the code display is chosen when MitID suggests the app", async () => {
  site.pages[`${MITID}/user`] = () => `${site.parts.top()}Åbn MitID app og scan QR-koden <a href=/skift>Skift MitID identifikationsmiddel</a>`;
  site.pages[`${MITID}/skift`] = () => `${site.parts.top()}<a href=/app>MitID app</a><a href=/viser>MitID kodeviser</a>`;
  site.pages[`${MITID}/viser`] = () => site.parts.code("");
  assert.equal((await login([CODE], { stuckMs: 1_500 })).ok, true);
});

test("a page we do not know stops it", async () => {
  site.pages[`${MITID}/code`] = () => `${site.parts.top()}Noget helt nyt`;
  const result = await login();
  assert.deepEqual([result.reason, result.step], ["changed", "code"]);
  never("password");
});

test("MitID is locked", async () => {
  site.wrong = "Forkert kode. Din kodeviser er spærret.";
  assert.equal((await login([WRONG, CODE])).reason, "locked");
  assert.deepEqual(fields(), ["user", "code"]);
});

test("the home network is down", async () => {
  site.up = false;
  // The browser starts while the tunnel does, and is closed again when there is no network.
  let opened;
  const watched = { launch: async (options) => (opened = await chromium.launch(options)) };
  assert.equal((await login([], { waitMs: 500, chromium: watched })).reason, "no_network");
  assert.equal(opened.isConnected(), false);
  assert.deepEqual(site.asked, []);
});

test("it works, but could not log off", async () => {
  site.logsOff = false;
  const result = await login();
  assert.deepEqual([result.ok, result.loggedOff], [true, false]);
});

test("an error when logging off is not taken for being logged off", async () => {
  site.pages["login.sundhed.dk/Auth/Logout"] = () => "<h1>Fejl</h1>";
  assert.equal((await login()).loggedOff, false);
});

test("someone stops it while it waits for the code", async () => {
  const stop = new AbortController();
  const result = await login([], { signal: stop.signal, askForCode: async () => (stop.abort(), CODE) });
  assert.equal(result.reason, "cancelled");
  never("code");
});

test("an error in the program says nothing about what was typed", async () => {
  const result = await login([], { askForCode: () => Promise.reject(new Error(PASSWORD)) });
  assert.equal(result.reason, "failed");
});

test("no pictures, no recordings and no error texts", () => {
  const code = readFileSync(new URL("login.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(code, /screenshot|tracing|recordVideo|recordHar|console\.|\.message|\.stack/);
  assert.equal(code.match(/\.fill\((?!"")/g).length, 1); // after the address and the name are checked
});

/** e-Boks, where the login ends at an address of its app. */
async function post(pages = {}, finish, after = "https://gateway.digitalpost.dk/auth/callback") {
  site.service = "e-Boks";
  site.after = after;
  Object.assign(site.pages, pages);
  const given = [];
  const start = "https://gateway.digitalpost.dk/auth/oauth/authorize?state=s1";
  const { asked, ...result } = await login([CODE], {
    service: { ...SERVICES.eboks, start },
    finish: finish ?? (async (answer) => void given.push(answer)),
  });
  assert.ok(!JSON.stringify(result).includes("hemmelig"));
  return { result, given };
}
const script = (code) => () => `<script>${code}</script>`;

for (const [how, pages] of [
  ["a redirect", {}],
  ["a script", { "gateway.digitalpost.dk/auth/callback": script(`location.href = "${APP}"`) }],
  ["a form", { "gateway.digitalpost.dk/auth/callback": () => `<form id=f method=post action="/auth/last"></form><script>f.submit()</script>`, "gateway.digitalpost.dk/auth/last": () => ({ to: APP }) }],
])
  test(`a login that ends in an app by ${how} gives only the one-time code`, async () => {
    const { result, given } = await post(pages);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(given, [{ state: "s1", code: "hemmelig-engangskode" }]);
  });

test("a login that the app did not get is not one that worked", async () => {
  const { result } = await post({}, async () => "not_handed_over");
  assert.deepEqual([result.ok, result.reason, result.step], [false, "not_handed_over", "hand_over"]);
});

test("nobody is asked to log in again when the app does not answer", async () => {
  const { result } = await post({}, async () => Promise.reject(new Error("timeout")));
  assert.deepEqual([result.ok, result.reason], [false, "service_down"]);
});

test("a login that was refused at the end gives no code", async () => {
  const { result, given } = await post({ "gateway.digitalpost.dk/auth/callback": () => ({ to: "eboksdk://ngdpoidc/callback?error=access_denied&state=s1" }) });
  assert.deepEqual([result.ok, result.reason], [false, "not_handed_over"]);
  assert.equal(given.length, 0);
});

test("another app's address is not where the login ends", async () => {
  const { result, given } = await post({ "gateway.digitalpost.dk/auth/callback": () => ({ to: "other://ngdpoidc/callback?code=hemmelig&state=s1" }) });
  assert.equal(result.ok, false);
  assert.equal(given.length, 0);
});

test("a page after MitID that we do not know stops the login, also on the right site", async () => {
  const { result, given } = await post({ "gateway.digitalpost.dk/auth/callback": () => "<h1>Vælg bruger</h1>" });
  assert.deepEqual([result.ok, result.reason, result.host], [false, "changed", "gateway.digitalpost.dk"]);
  assert.equal(given.length, 0);
});

/** Where NemLog-in asks who the person logs in as. The address is the same after the choice. */
const identities = (...texts) => ({
  "nemlog-in.mitid.dk/loginoption": ({ chosen }) =>
    chosen === undefined
      ? `<h1>Vælg</h1><form id=f method=post><input type=hidden name=chosen></form>${texts.map((text, i) => `<a class=list-link href="#" data-loginoptions='{"Cpr": "secret", "n": "${text}"}' onclick="f.chosen.value = ${i}; f.submit()"><div class=list-link-text>${text}</div></a>`).join("<br>")}`
      : { to: "https://gateway.digitalpost.dk/auth/callback" },
});
for (const [texts, chosen] of [
  [["Example ApS CVR 12345678", "Log på som privatperson"], "1"],
  [["Example Person", "Example ApS (12345678)", "Other ApS (87654321)"], "0"],
  [["Example Person"], "0"],
  [["Example Person", "Privat Pleje ApS CVR 12345678"], "0"],
  [["Example Person", "Example Person", "Example A/S"], "0"],
])
  test(`the person logs in as themselves and not as a company, when asked: ${texts.join(", ")}`, async () => {
    const { result, given } = await post(identities(...texts), undefined, "https://nemlog-in.mitid.dk/loginoption");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(given.length, 1);
    assert.deepEqual(site.typed.filter(([, name]) => name === "chosen").map(([, , value]) => value), [chosen]);
    assert.deepEqual(result.identities[0].names, ["Cpr", "n"]);
    assert.ok(!/Example|secret|1234/.test(JSON.stringify(result)));
  });

for (const texts of [["Example One", "Example Two"], ["Example ApS CVR 12345678"], ["Example ApS CVR 12345678", "Other ApS"]])
  test(`nobody is chosen when it is not certain which one is the person: ${texts.join(", ")}`, async () => {
    const { result, given } = await post(identities(...texts), undefined, "https://nemlog-in.mitid.dk/loginoption");
    assert.deepEqual([result.ok, result.reason, result.step, result.identities.length], [false, "changed", "identity", texts.length]);
    assert.deepEqual([given, site.typed.filter(([, name]) => name === "chosen")], [[], []]);
    assert.ok(!/Example|Other|1234/.test(JSON.stringify(result)));
  });

test("the log has the hosts that the login passed, also when it worked", async () => {
  const { result } = await post();
  assert.deepEqual(result.hosts, ["gateway.digitalpost.dk", "login.nemlog-in.dk", "nemlog-in.mitid.dk"]);
});

test("the log has the status and the button of a page after MitID that we do not know", async () => {
  const { result } = await post({ "gateway.digitalpost.dk/auth/callback": () => ({ status: 404, html: "<button id=accept-terms>Example Person</button><button id=p1234>x</button><script src=https://scripts.example/a.js?id=secret></script>" }) });
  assert.deepEqual([result.saw.status, result.saw.buttons, result.blocked], [404, ["accept-terms"], ["scripts.example"]]);
  assert.equal(result.expected.host, "eboksdk://ngdpoidc/callback");
  assert.ok(!JSON.stringify(result).includes("Example"));
});

test("the one-time code is not taken before the person has logged in", async () => {
  const { result, given } = await post({ "gateway.digitalpost.dk/auth/oauth/authorize": () => ({ to: APP }) });
  assert.equal(result.ok, false);
  assert.equal(given.length, 0);
});

test("new terms are for the person to accept, and then the login goes on", async () => {
  const at = { user: () => site.parts.newTerms("terms-and-conditions"), code: () => site.parts.newTerms("privacy-policy", { box: false }) };
  site.pages[`${MITID}/user`] = at.user;
  const asked = [];
  const askForTerms = async (terms) => (asked.push(terms.kind, terms.link), true);
  let accepted = 0;
  const result = await login([CODE], { askForTerms, accepted: () => accepted++ });
  assert.equal(accepted, 1);
  assert.deepEqual([result.ok, result.terms, asked], [true, ["terms-and-conditions"], ["terms-and-conditions", "https://www.mitid.dk/vilkaar"]]);
  site.accepted = [];
  site.pages[`${MITID}/user`] = at.code;
  assert.deepEqual([(await login([CODE], { askForTerms })).ok, site.accepted], [true, ["privacy-policy"]]);
});

test("terms are never accepted without a yes, or when nobody can be asked", async () => {
  site.pages[`${MITID}/user`] = () => site.parts.newTerms("terms-and-conditions");
  for (const askForTerms of [undefined, async () => false, async () => null]) {
    const result = await login([CODE], { askForTerms });
    assert.deepEqual([result.reason, result.asked, site.accepted], ["terms", [], []]);
  }
  site.ended = true;
  assert.equal((await login([CODE], { askForTerms: async () => true })).reason, "expired");
});
