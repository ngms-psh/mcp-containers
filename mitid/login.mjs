// Logs in with MitID and a code display: user ID, code, password, in that order.
//
// The page is read before every step. If it is not what we expect, the login stops, and it never
// tries to get around MitID. What the page says and what the browser reports as errors can hold
// what was typed, so neither leaves this file. Only a reason, a step, MitID's own words and, when it stops, what was
// expected and what was seen do, and where MitID's own programs are. `seen` and `program` make sure that nothing private is in that.
import { openGate, tunnelIsUp, within } from "./gate.mjs";
import { loggedIn, logOff, until } from "./site.mjs";
import { agreed, SESSION_ENDED } from "./terms.mjs";

export const CODE_TRIES = 2; // three wrong codes in a row lock the code display for a while

const isHttps = (url) => url.startsWith("https:");

/** Why a login stopped. */
export const REASONS = {
  no_network: "the tunnel is down",
  no_page: "the site did not answer",
  wrong_address: "the site wanted to go somewhere that it may not",
  qr: "MitID wants a phone",
  wrong_user: "MitID does not know the user ID",
  no_code: "nobody typed a code in time",
  wrong_code: "MitID refused the last code",
  expired_code: "the last code was too old",
  wrong_password: "MitID refused the password, which is only tried once",
  locked: "MitID says that something is blocked",
  changed: "the page is not one we know",
  terms: "MitID has new terms that the person has not accepted",
  expired: "MitID ended the login while the person was asked about the terms",
  program_refused: "MitID refused this program, whoever logs in",
  unknown_error: "MitID gave an error code that we do not know",
  cancelled: "someone stopped it",
  no_code_display: "MitID does not offer a code display to the person",
  ended_by_mitid: "MitID ended the login",
  not_handed_over: "the app that should have the login did not get it, or the site did not accept it there",
  service_down: "the login could not be finished, and a new one does not help right now",
  failed: "an error in this program",
};

// The same for everyone, so they can be in the log. They show how far a login came.
const WORDS = ["bruger-id", "engangskode", "kodeviser", "adgangskode", "fortsæt", "godkend", "vælg", "skift",
  "identifikationsmiddel", "qr", "forkert", "udløbet", "spærret", "allerede logget ind"]; // prettier-ignore
const LOCKED_NOW = /\b(er|blevet)\s+(\S+\s+)?(spærret|blokeret)/i; // and not that it will be after more wrong ones
const QR = /\bqr\b/i;
const LOCKED = /spærret|blokeret/i;
export const LOCKED_CODE = /lock|block|suspend/i; // in the error codes of MitID
const EXPIRED = /udløbet|for gammel/i;
const WRONG = /forkert|ugyldig|ikke korrekt|ikke gyldig|findes ikke|prøv igen/i;
const TEXT = 'input:not([type]), input[type="text"], input[type="tel"], input[type="number"]';
const PASSWORD = 'input[type="password"]';
const BOX = ".mitid-notification__content";
const RETRY = "#mitid-retry-button"; // what MitID shows after an error when one may try again. There is no field until it is pressed

// NemLog-in asks who somebody logs in as, when they also can for a company. Seen by other projects, at /loginoption.
const IDENTITY = "a[data-loginoptions]";
const COMPANY = /\bcvr\b|(?<!\d)\d{8}(?!\d)|(?<![\p{L}\d])(aps|ivs|a\/s|i\/s|k\/s|p\/s|[af]\.?m\.?b\.?a|s\.?m\.?b\.?a|holding)(?![\p{L}\d])/iu;

const AGREE = "#mitid-accept-terms-check"; // the box before the button
const ACCEPT = "#mitid-accept-terms-button";
const TERMS = Symbol("new terms");

const MITID = ["mitid.dk"];
const NEXT = /\/authentication-sessions\/([^/]+)\/next$/; // where MitID's page asks what the person must do next

export class Stop extends Error {
  /** `unexpected` is the name of what was not as it should be, for the log. `code` is MitID's own, for `unknown_error`. */
  constructor(reason, unexpected, code) {
    super(reason);
    Object.assign(this, { reason, unexpected, code });
  }
}

export const ABOUT_A_SITE = ["no_page", "changed"]; // the reasons where it matters whose site it was
/** Whose site it was: the service's own, or MitID's with NemLog-in in front of it. */
export const siteOf = (host) => (within(host, ["mitid.dk", "nemlog-in.dk"]) ? "mitid" : "service");
export const WRONG_PASSWORD = ["PASSWORD_INVALID", "core.psd2.error"]; // the last one is what other projects have seen
const FAMILIAR = ["TOTP_INVALID", ...WRONG_PASSWORD]; // what was typed was wrong, which has its own reasons
/** For an answer that we don't know. MitID's own code says more than that it was not as it should be. */
export const unfamiliar = (code, what) =>
  code && code !== "unexpected" && !FAMILIAR.includes(code) ? new Stop("unknown_error", what, code) : new Stop("changed", what);

/**
 * `askForCode(attempt, last)` gives six digits, or nothing when nobody typed them. It is first
 * called when MitID is ready for the code. `last` is why the one before was refused.
 * `askForTerms(terms)` gives true when the person accepts MitID's new terms, from terms.mjs. Without it, they stop the login.
 * `accepted()` is called each time MitID has taken such a yes.
 * `handOver(login)` gets the open login and gives its ID in the other browser, or null. Without it
 * the login is logged off again.
 * `finish({ state, code })` is for a service with `app`, and gives null when our own app could use the one-time code,
 * and otherwise a reason. It is not stopped once it has begun, because the code is then used.
 */
export async function logIn({ chromium, service, credentials, askForCode, askForTerms, accepted, handOver, finish, tries = CODE_TRIES, tunnel, signal, ...options }) {
  const { waitMs = 30_000, stuckMs = 5_000, againMs = 3_000, launch = {}, context = {} } = options;
  const began = Date.now();
  const report = { step: "network", words: [], times: {} };
  const time = (name) => (report.times[name] = Math.round((Date.now() - began) / 100) / 10);
  let gate, launching;
  let see = async () => null; // what was expected and what was seen
  const close = () => launching?.then((browser) => browser.close()).catch(() => {});
  signal?.addEventListener("abort", close, { once: true });
  try {
    // The browser starts while the tunnel does.
    gate = await openGate(service.allowed, tunnel);
    launching = chromium.launch({
      channel: "chromium",
      args: ["--webrtc-ip-handling-policy=disable_non_proxied_udp"],
      ...launch,
      proxy: { server: gate.address },
    });
    launching.then(() => time("browser"), () => {});
    if (!(await until(() => tunnelIsUp(tunnel), waitMs, signal))) throw new Stop("no_network");
    time("network");
    report.step = "start";
    const browser = await launching;
    // Always an empty browser: NemLog-in refuses a login when an old one is half finished.
    const page = await (
      await browser.newContext({ locale: "da-DK", timezoneId: "Europe/Copenhagen", ...context })
    ).newPage();
    page.setDefaultTimeout(5_000);
    await steps({ page, service, credentials, askForCode, askForTerms, accepted, handOver, finish, tries, signal, waitMs, stuckMs, againMs, report, time, onPage: (tell) => (see = tell) });
    delete report.host; // only said when it stops
    return { ok: true, ...report };
  } catch (error) {
    const reason = signal?.aborted ? "cancelled" : error instanceof Stop ? error.reason : "failed";
    const saw = reason === "cancelled" ? null : await see().catch(() => null);
    if (ABOUT_A_SITE.includes(reason) && report.host) report.site = siteOf(report.host);
    return { ok: false, reason, ...(error.code && reason === "unknown_error" && { errorCode: error.code }), ...report, ...saw };
  } finally {
    signal?.removeEventListener("abort", close);
    await close();
    gate?.close();
  }
}

/** What MitID answers when its page asks for the next step, or null for anything else. */
async function nextStep(response) {
  const url = new URL(response.url());
  const session = NEXT.exec(url.pathname)?.[1];
  if (!session || !isHttps(url.href) || !within(url.hostname, MITID)) return null;
  return { session, answer: await response.json().catch(() => null) };
}

/** MitID's own code and number for an error, which are the same for everyone. */
export function errorOf({ answer }, secrets = []) {
  const error = answer?.errors?.[0];
  if (!error) return null;
  const secret = (value) => secrets.some((one) => value.toLowerCase().includes(one.toLowerCase()));
  const known = (value) => (typeof value === "string" && /^[A-Za-z0-9_.-]{1,60}$/.test(value) && !secret(value) ? value : "unexpected");
  return { code: known(error.errorCode), number: known(error.userMessage?.supportErrorId) };
}

/**
 * Where MitID's own program for a step is, such as the one for the code, and its checksum. They are for the log, so that
 * the program can be read. When something is not as it should be, it only says what, so nothing private is in it.
 */
export function program({ session, answer }, secrets) {
  if (!answer) return { unknown: { unexpected: ["answer"] } };
  const next = answer.nextAuthenticator;
  if (!next) return null; // there is no next step
  const { authenticatorType: type, eafeUrl, eafeHash: hash } = next;
  const url = URL.canParse(eafeUrl) ? new URL(eafeUrl) : null;
  const path = url?.pathname.toLowerCase();
  const ids = [session, answer.nextSessionId, next.authenticatorSessionId, next.authenticatorSessionFlowKey];
  const is = {
    type: /^[A-Z_]{1,30}$/.test(type),
    address: Boolean(url) && isHttps(url.href) && within(url.hostname, MITID),
    path: Boolean(url) && path.length <= 200 && ![...secrets, ...ids].some((one) => one && path.includes(encodeURI(one).toLowerCase())),
    hash: /^[A-Za-z0-9+/_-]{43}=?$/.test(hash),
  };
  const unexpected = Object.keys(is).filter((name) => !is[name]);
  return { [is.type ? type : "unknown"]: unexpected.length ? { unexpected, hashLength: hash?.length } : { url: url.origin + url.pathname, hash } };
}

/**
 * Which of the identities at NemLog-in is the person's own, or -1 when that is not certain. `shape` is for the log: what
 * kinds there were, and the names that NemLog-in has for what is in them, but never what they say.
 */
export function ownIdentity(found) {
  const shape = found.map(({ text, options }) => {
    let names = [];
    try {
      names = Object.keys(JSON.parse(options)).filter((name) => /^[A-Za-z]{1,30}$/.test(name)).slice(0, 12);
    } catch {
      // the log then has no names
    }
    return { private: /\bprivat(person)?\b/i.test(text), company: COMPANY.test(text), names };
  });
  const same = (a, b) => a.text === b.text && a.options === b.options; // the same one can be there twice
  const people = shape.flatMap(({ company }, i) => (company || found.findIndex((one) => same(one, found[i])) < i ? [] : [i]));
  const said = people.filter((i) => shape[i].private);
  const own = said.length ? said : people;
  return { shape, own: own.length === 1 ? own[0] : -1 };
}

/**
 * What was on the page when the login stopped, for the log. Headings and buttons are only from before anything was typed,
 * because a later page can have the person's name. After that, a page only gives the names of its parts and the
 * types of its fields, and the IDs of its buttons, which are the same for everyone. Of the address it is the host and the path, without what can be an ID, and after something
 * was typed only the parts that were also there before, in `known`.
 */
async function seen(page, { url, typed, known, secrets }) {
  const { hostname, pathname } = new URL(url);
  const secret = (one) => secrets.some((value) => one.toLowerCase().includes(value.toLowerCase()));
  const hidden = (part) => /\d|%|.{25}/.test(part) || secret(part) || (typed && !known.has(part));
  const path = pathname.split("/").map((part) => (part && hidden(part) ? "..." : part)).join("/"); // prettier-ignore
  const clean = (all, most) => [...new Set(all)].filter((one) => one && !/\d{3}/.test(one) && !secret(one)).map((one) => one.slice(0, 80)).slice(0, most);
  const said = async (role) => clean((await page.getByRole(role).allInnerTexts().catch(() => [])).map((one) => one.replace(/\s+/g, " ").trim()), 6); // prettier-ignore
  if (!typed) return { host: hostname, path, headings: await said("heading"), buttons: await said("button") };
  const each = async (selector, tell) => (await Promise.all(page.frames().map((frame) => frame.locator(selector).evaluateAll(tell).catch(() => [])))).flat(); // prettier-ignore
  const classes = await each('[class*="mitid-"]:visible', (all) => all.flatMap((one) => [...one.classList]));
  const buttons = await each("button:visible, input[type=submit]:visible, a[role=button]:visible", (all) => all.map((one) => one.id));
  const fields = await each("input:visible", (all) => all.map((one) => `${one.type}${self === top ? "" : " in a frame"}`));
  return { host: hostname, path, parts: clean(classes.filter((name) => /^mitid-[a-z_-]{1,45}$/.test(name)), 40), buttons: clean(buttons.filter((id) => /^[a-z][A-Za-z_-]{1,45}$/.test(id)), 12), fields: fields.slice(0, 12) };
}

async function steps({ page, service, credentials, askForCode, askForTerms, accepted, handOver, finish, tries, signal, waitMs, stuckMs, againMs, report, time, onPage }) {
  const onMitid = () => {
    const url = new URL(page.url());
    return url.protocol === "https:" && (service.mitid.startsWith(".") ? url.hostname.endsWith(service.mitid) : url.hostname === service.mitid);
  };
  const atHome = () => {
    const { hostname } = new URL(page.url());
    if (service.app) return Boolean(ended);
    return service.home ? hostname === service.home : within(hostname, service.allowed) && !onMitid();
  };
  let going = ""; // where the page was last sent
  let typed = false;
  let strayed = ""; // the first address that the login may not pass
  const way = service.way ? [...service.way, service.mitid] : service.allowed;
  const known = new Set(); // the parts of the addresses before anything was typed
  let ended = null; // the address of the app, when the login ends at one
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      going = request.url();
      if (service.app && going.split("?")[0] === service.app) ended = new URL(going);
      report.host = new URL(going).hostname; // never the rest of the address
      if (isHttps(going)) report.hosts = [...new Set([...(report.hosts ?? []), report.host])];
      if (typed) return;
      if (service.way && !(going.startsWith("https:") && way.includes(report.host))) strayed ||= going;
      for (const part of new URL(going).pathname.split("/")) known.add(part);
    }
  });
  // A page may need something from an address that the gate does not let it have.
  page.on("requestfailed", (request) => {
    const url = new URL(request.url());
    if (isHttps(url.href) && !within(url.hostname, service.allowed)) report.blocked = [...new Set([...(report.blocked ?? []), url.hostname])].slice(0, 12);
  });
  let lastError = null; // from MitID, about what was typed last
  let terms = null; // MitID shows them in place of the next step
  let accepting = false; // from the yes until MitID gives the next step
  let expired = false;
  let stoppedByMitid = false;
  let answered = { status: 0, host: "" }; // the last page that the browser went to
  const learn = (step) => {
    lastError = errorOf(step, Object.values(credentials));
    terms = step.answer?.terms ?? null;
    accepting = false;
    stoppedByMitid = Boolean(step.answer?.flowCancelled);
    if (lastError) report.errors = [...(report.errors ?? []), lastError];
    const found = program(step, Object.values(credentials));
    if (found) report.programs = { ...report.programs, ...found };
  };
  page.on("response", (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) answered = { status: response.status(), host: new URL(response.url()).hostname };
  });
  page.on("response", (response) => nextStep(response).then((step) => step && learn(step)).catch(() => {})); // it is mostly for the log, so the login goes on
  page.on("response", async (response) => {
    if (!report.terms || !within(new URL(response.url()).hostname, MITID)) return;
    if (accepting && response.ok() && new URL(response.url()).pathname.endsWith("/legaldocument")) accepted?.();
    if (response.status() < 400) return;
    const answer = await response.json().catch(() => null);
    if (answer?.userMessage?.supportErrorId === SESSION_ENDED) expired = true;
  });
  const failed = () => page.url().startsWith("chrome-error:");
  const refused = () => Boolean(strayed) || (failed() && !within(new URL(going).hostname, service.allowed));
  onPage(async () => {
    const wrongWay = refused() || report.step === "start";
    const after = ["home", "hand_over", "off"].includes(report.step) || (["password", "identity"].includes(report.step) && !onMitid());
    const host = wrongWay ? (typed ? service.allowed : way) : after ? (service.app ?? service.home ?? service.allowed) : service.mitid;
    const url = strayed || (failed() ? going : page.url());
    return { expected: { host, name: service.name }, saw: { ...(await seen(page, { url, typed, known, secrets: Object.values(credentials) })), status: answered.status } };
  });
  /** For what MitID itself does. */
  const wanted = async (look, ms) => {
    const found = await until(look, ms, signal);
    if (signal?.aborted) throw new Stop("cancelled");
    return found;
  };
  /** MitID shows the code in a frame inside its page, with no address of its own, so it has the one of the page. */
  const ownFrame = (frame) => {
    if (!onMitid()) return false;
    if (frame === page.mainFrame()) return true;
    const url = frame.url();
    const own = ["", "about:blank", "about:srcdoc"].includes(url) || (isHttps(url) && within(new URL(url).hostname, MITID));
    return own && Boolean(frame.parentFrame()) && ownFrame(frame.parentFrame());
  };
  const frames = () => page.frames().filter(ownFrame);
  const text = async () => (await Promise.all(frames().map((frame) => frame.locator("body").innerText({ timeout: 1_000 }).catch(() => "")))).join("\n"); // prettier-ignore

  /** Waits for the first of `looks` to find something. They only see MitID's own page. */
  async function wait(looks, elsewhere = () => null) {
    let found, stuck;
    await wanted(async () => {
      // The browser stays on the page it had when it is sent to an app.
      if (ended || !onMitid()) return (found = await elsewhere()) || refused();
      if (expired) return true;
      if (accepting) return; // the page still shows the terms, and nothing in them is about the login
      if (terms) return !askForTerms || (found = (await page.locator(ACCEPT).isVisible().catch(() => false)) && TERMS);
      const said = await text();
      report.words = WORDS.filter((word) => said.toLowerCase().includes(word));
      for (const look of looks) if ((found = await look(said))) return true;
      // Said on its own, and not while the page is still loading.
      const now = QR.test(said) ? "qr" : LOCKED.test(said) ? "locked" : null;
      if (now !== stuck?.reason) stuck = now && { reason: now, since: Date.now() };
      return stuck && Date.now() - stuck.since > stuckMs;
    }, waitMs); // prettier-ignore
    if (found === TERMS) {
      await accept();
      return wait(looks, elsewhere);
    }
    if (found) return found;
    if (refused()) throw new Stop("wrong_address");
    if (expired) throw new Stop("expired");
    if (terms && !askForTerms) await accept(); // which tells why nobody can
    if (terms || accepting) throw new Stop("changed", "terms");
    if (stuck) throw new Stop(stuck.reason);
    if (answered.status === 403 && within(answered.host, MITID)) throw new Stop("program_refused");
    if (answered.status >= 500) throw new Stop("no_page");
    if (stoppedByMitid) throw new Stop("ended_by_mitid");
    throw LOCKED_CODE.test(lastError?.code ?? "") ? new Stop("locked") : unfamiliar(lastError?.code);
  }

  /** It is for the person to accept new terms. */
  async function accept() {
    const given = terms;
    await agreed(given, { askForTerms, report, signal });
    if (!onMitid()) throw new Stop("wrong_address");
    if (terms !== given) throw new Stop("changed", "terms"); // the person said yes to others
    accepting = true;
    // The box is only there for some kinds. The page hides the real one behind a drawing.
    for (const box of await page.locator(AGREE).all()) if (!(await box.isChecked())) await box.evaluate((one) => one.click());
    if (!(await page.locator(ACCEPT).click({ timeout: 2_000 }).then(() => true, () => false))) throw new Stop("changed", "terms"); // prettier-ignore
  }

  /** The visible fields of a step, which MitID names on the page. */
  const step = (name, selector) => async (said) => {
    if (!name.test(said)) return null;
    for (const frame of frames()) {
      const seen = [];
      for (const field of await frame.locator(selector).all().catch(() => [])) {
        if (await field.isVisible().catch(() => false)) seen.push(field);
      }
      if (seen.length) return seen;
    }
    return null;
  };
  const userField = step(/bruger-id/i, TEXT);
  const codeField = step(/engangskode/i, TEXT);
  const passwordField = step(/adgangskode/i, PASSWORD);

  /** The only place where anything is typed. */
  async function enter(fields, value, button) {
    if (!typed) report.name = /^log på hos (.{1,60})$/im.exec(await text())?.[1];
    // The code can have a field for each digit.
    const parts = fields.length > 1 && fields.length === value.length ? [...value] : [value];
    let inside = page.mainFrame();
    for (const [i, part] of parts.entries()) {
      // The handle is for the page it was found on, so nothing is typed when the page is on its way to another address.
      const field = await fields[i].elementHandle({ timeout: 2_000 }).catch(() => null);
      inside = (await field?.ownerFrame().catch(() => null)) ?? inside;
      if (strayed || !ownFrame(inside)) throw new Stop("wrong_address");
      typed = true;
      lastError = null;
      if (!(await field?.fill(part).then(() => true, () => false))) throw new Stop(onMitid() ? "changed" : "wrong_address"); // prettier-ignore
    }
    // The page may go on by itself after the last digit.
    if (await fields[0].isVisible().catch(() => false)) {
      // The button can be in the same frame as the field, or outside it.
      for (const place of new Set([inside, page.mainFrame()])) {
        const found = place.getByRole("button", { name: button });
        // The page can have gone on by itself, and the next one also has a button.
        if (!(await fields[0].isVisible().catch(() => false))) break;
        if (ownFrame(place) && (await found.click({ timeout: 2_000 }).then(() => true, () => false))) break; // prettier-ignore
      }
    }
  }

  /** If MitID suggests something else first, the code display is chosen. */
  const clicked = new Set();
  let empty = 0; // since when the field for the code has been on its way
  async function chooseCodeDisplay(said) {
    // The field comes a little after the rest of the page, in a frame that is empty until then.
    const coming = (/engangskode/i.test(said) || frames().length > 1) && !QR.test(said);
    if (!coming) empty = 0;
    else if (Date.now() - (empty ||= Date.now()) < 3 * againMs) return;
    for (const name of [/kodeviser/i, /skift.*identifikationsmiddel/i]) {
      const choice = ["button", "link", "radio"]
        .map((role) => page.getByRole(role, { name }))
        .reduce((a, b) => a.or(b))
        .first();
      if (clicked.has(name.source) || !(await choice.isVisible().catch(() => false))) continue;
      clicked.add(name.source);
      await choice.click().catch(() => {});
      return;
    }
  }

  const mayRetry = async () => onMitid() && page.locator(RETRY).isVisible().catch(() => false);
  /** What was refused, when MitID shows a box with a button in place of the field. Null when it is about something else. */
  async function refusedInBox() {
    if (!(await mayRetry())) return null;
    const box = await page.locator(BOX).first().innerText({ timeout: 1_000 }).catch(() => "");
    const { code } = lastError ?? {};
    if (LOCKED_NOW.test(box)) return "locked";
    const wrong = WRONG.test(box) || EXPIRED.test(box);
    if (WRONG_PASSWORD.includes(code) || (code !== "TOTP_INVALID" && wrong && /adgangskode/i.test(box))) return "wrong_password";
    if (code === "TOTP_INVALID" || (wrong && /engangskode|kodeviser/i.test(box))) return EXPIRED.test(box) ? "expired_code" : "wrong_code";
    return null;
  }
  let retried = 0;
  /** Presses the button that MitID shows after a refused code, and waits for the field. */
  async function retry() {
    if (Date.now() - retried < againMs) return true;
    if (!(await mayRetry())) return false;
    retried = Date.now();
    await page.locator(RETRY).click({ timeout: 2_000 }).catch(() => {});
    return true;
  }

  let chosen = 0;
  /** The person logs in as themselves, and never as a company. */
  async function chooseIdentity() {
    if (Date.now() - chosen < 3 * againMs || !onMitid()) return; // it sends a form, so not twice by mistake
    if (await page.evaluate(() => document.readyState !== "complete").catch(() => true)) return; // all of them must be there
    const all = page.locator(`${IDENTITY}:visible`);
    const found = await all.evaluateAll((each) => each.map((one) => ({ text: one.innerText, options: one.dataset.loginoptions }))).catch(() => []);
    if (!found.length) return;
    const { shape, own } = ownIdentity(found);
    Object.assign(report, { step: "identity", identities: shape });
    if (own < 0) throw new Stop("changed", "identity");
    await all.nth(own).click({ timeout: 2_000 }).catch(() => {});
    chosen = Date.now(); // when it is still there after a while, the page was not ready for it
  }

  /** Why MitID wants the code again. An old message can still be there just after a new code. */
  function codeRefused(before) {
    const sent = Date.now();
    let gone = !EXPIRED.test(before) && !WRONG.test(before);
    return async (said) => {
      const reason = EXPIRED.test(said) ? "expired_code" : WRONG.test(said) ? "wrong_code" : null;
      if (!reason) gone = true;
      const boxed = await refusedInBox();
      if (boxed) return { again: boxed };
      if (!reason || !(gone || Date.now() - sent > 4_000) || !(await codeField(said))) return null;
      return { again: LOCKED.test(said) ? "locked" : reason };
    };
  }

  await page.goto(service.start, { waitUntil: "domcontentloaded", timeout: waitMs }).catch(() => {
    throw new Stop(within(new URL(going).hostname, service.allowed) ? "no_page" : "wrong_address");
  });
  time("page");
  report.step = "user";
  const left = [...(service.before ?? [])];
  let pressed = 0;
  const confirm = async () => {
    if (!service.confirm || Date.now() - pressed < againMs) return;
    const button = page.locator(service.confirm);
    if (!(await button.isVisible().catch(() => false))) return;
    await button.click().catch(() => {});
    pressed = Date.now(); // when it is still there after a while, the page was not ready for it
  };
  const user = await wait([userField, confirm], async () => {
    if (!left.length || !(await page.locator(left[0]).isVisible().catch(() => false))) return;
    const selector = left.shift();
    await page.locator(selector).click().catch(() => left.unshift(selector));
  });
  await enter(user, credentials.user, /fortsæt/i);

  let last = null;
  for (let attempt = 1; ; attempt++) {
    report.step = "code";
    empty = 0;
    let fields = await wait([
      codeField,
      async (said) => {
        if (attempt > 1 && (await retry())) return;
        if (!(await userField(said))) await chooseCodeDisplay(said);
        else if (WRONG.test(said)) throw new Stop("wrong_user");
      },
    ]);
    time("ready");
    const code = await askForCode(attempt, last);
    if (signal?.aborted) throw new Stop("cancelled");
    if (!code) throw new Stop("no_code");
    // The page can have changed while the person found the code display.
    const said = await text();
    fields = onMitid() && (await codeField(said));
    if (!fields) throw new Stop("changed");
    for (const field of fields) await field.fill("").catch(() => {});
    const again = codeRefused(said);
    await enter(fields, code, /fortsæt|godkend/i);
    let next = await wait([async (said) => (await passwordField(said)) && {}, again]);
    if (!next.again) {
      report.step = "password";
      await enter(await passwordField(await text()), credentials.password, /godkend|fortsæt/i);
      next = await wait(
        [again, async (said) => WRONG.test(said) && (await passwordField(said)) && { again: "wrong_password" }, chooseIdentity],
        () => atHome() && {},
      );
    }
    if (!next.again) break;
    last = next.again;
    if (!last.endsWith("_code") || attempt >= tries) throw new Stop(last);
  }

  if (service.app) {
    report.step = "hand_over";
    const [state, code] = ["state", "code"].map((name) => ended.searchParams.get(name));
    if (!state || !code) throw new Stop("not_handed_over");
    const failed = await finish({ state, code }).catch(() => "service_down");
    if (failed) throw new Stop(failed);
    return time("loggedIn");
  }
  report.step = "home";
  if (service.check && !(await wanted(async () => (await loggedIn(page, service.check)) === true, waitMs))) throw new Stop("changed");
  time("loggedIn");
  if (handOver) {
    report.step = "hand_over";
    await page.waitForLoadState().catch(() => {}); // it can still be getting what it remembers
    report.held = await everything(page, service).then(handOver).catch(() => null);
    if (report.held) return time("handedOver");
  }
  report.step = "off";
  report.loggedOff = await logOff(page, service, 5_000, signal);
  if (signal?.aborted) throw new Stop("cancelled");
  if (handOver) throw new Stop("not_handed_over");
}

/** All that makes the page logged in, for a browser that has nothing. */
async function everything(page, { allowed, check, logOff, stop, longest }) {
  return {
    allowed,
    check,
    logOff,
    stop,
    longest_minutes: longest,
    address: page.url(),
    state: await page.context().storageState({ indexedDB: true }),
    session: await page.evaluate(() => ({ ...sessionStorage })),
  };
}
