// Logs in with MitID and a code display: user ID, code, password, in that order.
//
// The page is read before every step. If it is not what we expect, the login stops, and it never
// tries to get around MitID. What the page says and what the browser reports as errors can hold
// what was typed, so neither leaves this file: only a reason, a step and MitID's own words do.
import { openGate, tunnelIsUp, within } from "./gate.mjs";

export const CODE_TRIES = 2; // three wrong codes in a row lock the code display for a while

/** Why a login stopped. */
export const REASONS = {
  no_network: "the tunnel is down",
  no_page: "the site did not answer",
  wrong_address: "the site wanted to go somewhere that it may not",
  wrong_service: "MitID does not say that the login is to this site",
  qr: "MitID wants a phone",
  wrong_user: "MitID does not know the user ID",
  no_code: "nobody typed a code in time",
  wrong_code: "MitID refused the last code",
  expired_code: "the last code was too old",
  wrong_password: "MitID refused the password, which is only tried once",
  locked: "MitID says that something is blocked",
  changed: "the page is not one we know",
  cancelled: "someone stopped it",
  failed: "an error in this program",
};

// The same for everyone, so they can be in the log. They show how far a login came.
const WORDS = ["bruger-id", "engangskode", "kodeviser", "adgangskode", "fortsæt", "godkend", "vælg", "skift",
  "identifikationsmiddel", "qr", "forkert", "udløbet", "spærret", "allerede logget ind"]; // prettier-ignore
const QR = /\bqr\b/i;
const LOCKED = /spærret|blokeret/i;
const EXPIRED = /udløbet|for gammel/i;
const WRONG = /forkert|ugyldig|ikke korrekt|ikke gyldig|findes ikke|prøv igen/i;
const TEXT = 'input:not([type]), input[type="text"], input[type="tel"], input[type="number"]';
const PASSWORD = 'input[type="password"]';

class Stop extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * `askForCode(attempt, last)` gives six digits, or nothing when nobody typed them. It is first
 * called when MitID is ready for the code. `last` is why the one before was refused.
 */
export async function logIn({ chromium, service, credentials, askForCode, tries = CODE_TRIES, tunnel, signal, ...options }) {
  const { waitMs = 30_000, stuckMs = 5_000, launch = {}, context = {} } = options;
  const began = Date.now();
  const report = { step: "network", words: [], times: {} };
  const time = (name) => (report.times[name] = Math.round((Date.now() - began) / 100) / 10);
  let gate, browser;
  const close = () => browser?.close().catch(() => {});
  signal?.addEventListener("abort", close, { once: true });
  try {
    if (!(await until(() => tunnelIsUp(tunnel), waitMs, signal))) throw new Stop("no_network");
    report.step = "start";
    gate = await openGate(service.allowed, tunnel);
    browser = await chromium.launch({
      channel: "chromium",
      args: ["--webrtc-ip-handling-policy=disable_non_proxied_udp"],
      ...launch,
      proxy: { server: gate.address },
    });
    // Always an empty browser: NemLog-in refuses a login when an old one is half finished.
    const page = await (
      await browser.newContext({ locale: "da-DK", timezoneId: "Europe/Copenhagen", ...context })
    ).newPage();
    page.setDefaultTimeout(5_000);
    await steps({ page, service, credentials, askForCode, tries, signal, waitMs, stuckMs, report, time });
    return { ok: true, ...report };
  } catch (error) {
    const reason = signal?.aborted ? "cancelled" : error instanceof Stop ? error.reason : "failed";
    return { ok: false, reason, ...report };
  } finally {
    signal?.removeEventListener("abort", close);
    await close();
    gate?.close();
  }
}

async function steps({ page, service, credentials, askForCode, tries, signal, waitMs, stuckMs, report, time }) {
  const onMitid = () => {
    const url = new URL(page.url());
    return url.protocol === "https:" && url.hostname === service.mitid;
  };
  let going = ""; // where the page was last sent
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) going = request.url();
  });
  const refused = () => page.url().startsWith("chrome-error:") && !within(new URL(going).hostname, service.allowed);
  const text = () => page.locator("body").innerText({ timeout: 1_000 }).catch(() => ""); // prettier-ignore

  /** Waits for the first of `looks` to find something. They only see MitID's own page. */
  async function wait(looks, elsewhere = () => null) {
    let found, stuck;
    await until(async () => {
      if (!onMitid()) return (found = await elsewhere()) || refused();
      const said = await text();
      report.words = WORDS.filter((word) => said.toLowerCase().includes(word));
      for (const look of looks) if ((found = await look(said))) return true;
      // Said on its own, and not while the page is still loading.
      const now = QR.test(said) ? "qr" : LOCKED.test(said) ? "locked" : null;
      if (now !== stuck?.reason) stuck = now && { reason: now, since: Date.now() };
      return stuck && Date.now() - stuck.since > stuckMs;
    }, waitMs, signal); // prettier-ignore
    if (found) return found;
    if (refused()) throw new Stop("wrong_address");
    if (onMitid() && !service.named.test(await text())) throw new Stop("wrong_service");
    throw new Stop(stuck?.reason ?? "changed");
  }

  /** The visible fields of a step, which MitID names on the page. */
  const step = (name, selector) => async (said) => {
    if (!name.test(said)) return null;
    const seen = [];
    for (const field of await page.locator(selector).all()) {
      if (await field.isVisible().catch(() => false)) seen.push(field);
    }
    return seen.length ? seen : null;
  };
  const userField = step(/bruger-id/i, TEXT);
  const codeField = step(/engangskode/i, TEXT);
  const passwordField = step(/adgangskode/i, PASSWORD);

  /** The only place where anything is typed. */
  async function enter(fields, value, button) {
    if (!onMitid()) throw new Stop("wrong_address");
    if (!service.named.test(await text())) throw new Stop("wrong_service");
    // The code can have a field for each digit.
    const parts = fields.length > 1 && fields.length === value.length ? [...value] : [value];
    for (const [i, part] of parts.entries()) await fields[i].fill(part);
    // The page may go on by itself after the last digit.
    if (await fields[0].isVisible()) {
      await page.getByRole("button", { name: button }).click({ timeout: 2_000 }).catch(() => {}); // prettier-ignore
    }
  }

  /** If MitID suggests something else first, the code display is chosen. */
  const clicked = new Set();
  async function chooseCodeDisplay() {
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

  /** Why MitID wants the code again. An old message can still be there just after a new code. */
  function codeRefused(before) {
    const sent = Date.now();
    let gone = !EXPIRED.test(before) && !WRONG.test(before);
    return async (said) => {
      const reason = EXPIRED.test(said) ? "expired_code" : WRONG.test(said) ? "wrong_code" : null;
      if (!reason) gone = true;
      if (!reason || !(gone || Date.now() - sent > 4_000) || !(await codeField(said))) return null;
      return { again: LOCKED.test(said) ? "locked" : reason };
    };
  }

  await page.goto(service.start, { waitUntil: "domcontentloaded", timeout: waitMs }).catch(() => {
    throw new Stop(within(new URL(going).hostname, service.allowed) ? "no_page" : "wrong_address");
  });
  report.step = "user";
  let onTheWay = false;
  const user = await wait([userField], async () => {
    const button = page.locator(service.before);
    if (onTheWay || !(await button.isVisible().catch(() => false))) return;
    onTheWay = true;
    await button.click().catch(() => (onTheWay = false));
  });
  await enter(user, credentials.user, /fortsæt/i);

  let last = null;
  for (let attempt = 1; ; attempt++) {
    report.step = "code";
    let fields = await wait([
      codeField,
      async (said) => {
        if (!(await userField(said))) await chooseCodeDisplay();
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
    for (const field of fields) await field.fill("");
    const again = codeRefused(said);
    await enter(fields, code, /fortsæt/i);
    let next = await wait([async (said) => (await passwordField(said)) && {}, again]);
    if (!next.again) {
      report.step = "password";
      await enter(await passwordField(await text()), credentials.password, /godkend|fortsæt/i);
      next = await wait(
        [again, async (said) => WRONG.test(said) && (await passwordField(said)) && { again: "wrong_password" }],
        () => new URL(page.url()).hostname === service.home && {},
      );
    }
    if (!next.again) break;
    last = next.again;
    if (!last.endsWith("_code") || attempt >= tries) throw new Stop(last);
  }

  report.step = "home";
  const loggedIn = () => service.loggedIn(page).catch(() => null);
  if (!(await until(async () => (await loggedIn()) === true, waitMs, signal))) throw new Stop("changed");
  time("loggedIn");
  report.step = "off";
  const off = ["link", "button"].map((role) => page.getByRole(role, { name: service.logOff }));
  await off[0].or(off[1]).first().click().catch(() => {}); // prettier-ignore
  report.loggedOff = await until(async () => (await loggedIn()) === false, 5_000, signal);
}

async function until(look, ms, signal) {
  for (const end = Date.now() + ms; ; await new Promise((again) => setTimeout(again, 200))) {
    if (signal?.aborted) throw new Stop("cancelled");
    if (await look()) return true;
    if (Date.now() > end) return false;
  }
}
