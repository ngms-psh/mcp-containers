// Logs in with MitID and a code display without a browser: the same steps and the same answers as login.mjs, with the
// requests that MitID's own page would send. Written after mitid_connect and nickknissen/aula, see LICENSES.
//
// Every answer is checked before the next step. If it is not what we expect, the login stops. It never tries to get
// around MitID, it says nothing false about what it is, and the code and the password are never sent again by itself.
import { openGate, tunnelIsUp, within } from "./gate.mjs";
import { ABOUT_A_SITE, CODE_TRIES, errorOf, LOCKED_CODE, program, siteOf, Stop, unfamiliar, WRONG_PASSWORD } from "./login.mjs";
import { codeProof, passwordProof, start } from "./proof.mjs";
import { client, forms, NoAnswer } from "./requests.mjs";
import { until } from "./site.mjs";
import { SESSION_ENDED, termsOf } from "./terms.mjs";

const MITID = "https://www.mitid.dk";
const CORE = `${MITID}/mitid-core-client-backend`;
const CODE_DISPLAY = "S1"; // MitID's name for a code display and then the password

/** Takes the same as logIn in login.mjs, apart from the browser, and gives the same. When it got in, it always logs off again. */
export async function logInByHttp({ service, credentials, askForCode, askForTerms, tries = CODE_TRIES, tunnel, signal, ...options }) {
  const { waitMs = 30_000, requestMs = 20_000, trust } = options;
  const start = Date.now();
  const report = { step: "network", times: {} };
  const time = (name) => (report.times[name] = Math.round((Date.now() - start) / 100) / 10);
  const last = { typed: false, known: new Set() }; // where it is, for the log
  let gate, web;
  try {
    if (!(await until(() => tunnelIsUp(tunnel), waitMs, signal))) throw new Stop("no_network");
    report.step = "start";
    gate = await openGate([...service.allowed], tunnel);
    const may = (url) => {
      last.url = url;
      const way = last.typed || !service.way ? service.allowed : [...service.way, service.mitid, "www.mitid.dk"];
      last.expected = way;
      const right = url.protocol === "https:" && !url.port && !url.username && (last.typed ? within(url.hostname, way) : way.includes(url.hostname));
      if (!right) throw new Stop("wrong_address");
      if (!last.typed) for (const part of url.pathname.split("/")) last.known.add(part);
    };
    web = client({ gate: gate.address, allowed: service.allowed, may, signal, trust, ms: requestMs });
    await steps({ web, service, credentials, askForCode, askForTerms, tries, signal, waitMs, report, time, last });
    return { ok: true, ...report };
  } catch (error) {
    const reason = signal?.aborted ? "cancelled" : error instanceof Stop ? error.reason : error instanceof NoAnswer ? "no_page" : "failed";
    if (error instanceof NoAnswer) report.error = error.code;
    if (error instanceof Stop && error.unexpected) report.unexpected = error.unexpected;
    if (reason === "unknown_error") report.errorCode = error.code;
    if (ABOUT_A_SITE.includes(reason) && last.url) report.site = siteOf(last.url.hostname);
    return { ok: false, reason, ...report, ...(reason !== "cancelled" && { expected: { host: last.expected, name: service.name }, saw: seen(last, credentials) }) };
  } finally {
    web?.close();
    gate?.close();
  }
}

/** The last address it asked for, without what can be an ID or private. After something is typed, only what was there before, and the words in MitID's own API. */
function seen({ url, status, typed, known }, credentials) {
  if (!url) return null;
  const secret = (part) => Object.values(credentials).some((value) => part.toLowerCase().includes(value.toLowerCase()));
  const hidden = (part, before) => /-sessions$/.test(before) || /\d{3}|%|.{35}/.test(part) || secret(part) || (typed && !known.has(part) && url.hostname !== "www.mitid.dk");
  return { host: url.hostname, path: url.pathname.split("/").map((part, i, all) => (part && hidden(part, all[i - 1]) ? "..." : part)).join("/"), status };
}

const changed = (what) => new Stop("changed", what);
const text = (value, what) => {
  if (typeof value !== "string" || !value) throw changed(what);
  return value;
};
const fromBase64 = (value, what) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text(value, what))) throw changed(what);
  return Buffer.from(value, "base64");
};
function parsed(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function steps({ web, service, credentials, askForCode, askForTerms, tries, signal, waitMs, report, time, last }) {
  const page = { Origin: `https://${service.mitid}`, Referer: `https://${service.mitid}/` };

  /** Asks MitID, and gives the status and the JSON of the answer. */
  async function mitid(method, address, json) {
    if (signal?.aborted) throw new Stop("cancelled");
    const { status, text: body } = await web.ask(method, address, { json, headers: page });
    last.status = status;
    const answer = parsed(body);
    if (answer?.errorCode !== undefined) report.refused = true; // whatever else it says, it is for MitID to decide
    if (status >= 400) report.errors = [...(report.errors ?? []), errorOf({ answer: { errors: [answer ?? {}] } }, Object.values(credentials))];
    if (report.terms && [answer, answer?.errors?.[0]].some((one) => one?.userMessage?.supportErrorId === SESSION_ENDED)) throw new Stop("expired");
    return { status, answer };
  }
  const refused = ({ status, answer }, what) => {
    if (status === 403 && !answer) return new Stop("program_refused", what); // from what stands in front of MitID
    const code = answer && errorOf({ answer: { errors: [answer] } }, Object.values(credentials)).code;
    if (LOCKED_CODE.test(code ?? "")) return new Stop("locked");
    return status >= 500 ? new Stop("no_page") : unfamiliar(code, what);
  };

  /** It is for the person to accept new terms, each kind once. Without `askForTerms` nobody can ask them. */
  async function accept(given, session) {
    const terms = termsOf(given);
    const before = report.terms ?? [];
    report.terms = [...before, terms?.kind ?? "unexpected"];
    if (!askForTerms) throw new Stop("terms");
    if (!terms || before.includes(terms.kind)) throw changed("terms");
    const yes = await askForTerms(terms);
    if (signal?.aborted) throw new Stop("cancelled");
    if (yes !== true) throw new Stop("terms");
    const sent = await mitid("PUT", `${CORE}/v1/authentication-sessions/${session}/legaldocument`, { documentType: terms.kind });
    if (sent.status < 200 || sent.status > 299) throw refused(sent, "legaldocument");
  }

  /** What the person must do next, and why the last thing was refused, if it was. */
  async function next(session, combinationId = "") {
    const got = await mitid("POST", `${CORE}/v2/authentication-sessions/${session}/next`, { combinationId });
    if (got.status !== 200 || !got.answer) throw refused(got, "next");
    const { answer } = got;
    const found = program({ session, answer }, Object.values(credentials));
    if (found) report.programs = { ...report.programs, ...found };
    const error = errorOf({ answer }, Object.values(credentials));
    if (error) Object.assign(report, { refused: true, errors: [...(report.errors ?? []), error] });
    if (answer.flowCancelled) throw new Stop("ended_by_mitid");
    if (answer.terms) {
      await accept(answer.terms, session);
      return next(session, combinationId);
    }
    if (error && LOCKED_CODE.test(error.code)) throw new Stop("locked");
    return { ...answer, refused: error?.code };
  }

  /** Gives MitID a proof of the code or the password. */
  async function prove(kind, paths, authenticator, makeProof) {
    if (authenticator?.authenticatorType !== kind) throw changed("authenticatorType");
    const step = { id: text(authenticator.authenticatorSessionId, "authenticatorSessionId"), flowKey: text(authenticator.authenticatorSessionFlowKey, "authenticatorSessionFlowKey"), programHash: text(authenticator.eafeHash, "eafeHash") };
    const address = `${MITID}/mitid-${paths.app}/v1/authenticator-sessions/${encodeURIComponent(step.id)}`;
    let spent = -performance.now();
    const srp = start();
    spent += performance.now();
    const init = await mitid("POST", `${address}/${paths.init}`, { randomA: { value: srp.randomA } });
    if (init.status !== 200 || !init.answer) throw refused(init, paths.init);
    spent -= performance.now();
    let proof;
    try {
      const given = { salt: init.answer.srpSalt?.value, passwordSalt: init.answer.pbkdf2Salt?.value, randomB: init.answer.randomB?.value, authenticatorId: init.answer.authenticatorId, step, session: about };
      proof = makeProof(srp, given);
    } catch {
      throw changed(`${paths.init} numbers`); // the error could hold something private
    }
    spent += performance.now();
    const { m1, m2, flowValueProof } = proof;
    const sent = await mitid("POST", `${address}/${paths.prove}`, { m1: { value: m1 }, flowValueProof: { value: flowValueProof }, frontEndProcessingTime: Math.round(spent) });
    if (sent.status !== 204 && sent.status !== 200) throw refused(sent, paths.prove);
    if (sent.answer?.m2 && sent.answer.m2.value !== m2) throw changed("m2"); // MitID does not send its own proof today
  }

  // From the site to MitID's own page.
  let at = await web.open(service.start);
  last.status = at.status;
  if (at.url.hostname !== service.mitid) throw at.status >= 500 ? new Stop("no_page") : changed("way to MitID");
  const first = at.url;
  if (at.status === 403) throw new Stop("program_refused", "form");
  const form = at.status === 200 && forms(at).find(({ fields }) => fields.__RequestVerificationToken);
  if (at.status >= 500) throw new Stop("no_page");
  if (!form || form.to.hostname !== service.mitid) throw changed("form");
  const storage = { SessionStorageActiveSessionUuid: text(web.cookie(first, "SessionUuid"), "SessionUuid"), SessionStorageActiveChallenge: text(web.cookie(first, "Challenge"), "Challenge") };
  at = await web.ask("POST", new URL("/login/mitid/initialize", first), {
    form: { __RequestVerificationToken: form.fields.__RequestVerificationToken, ...storage },
    headers: { Origin: first.origin, Referer: first.origin + first.pathname, "X-Requested-With": "XMLHttpRequest" },
  });
  last.status = at.status;
  if (at.status >= 500) throw new Stop("no_page");
  if (at.status === 403) throw new Stop("program_refused", "initialize");
  let begun = at.status === 200 ? parsed(at.text) : null;
  if (typeof begun === "string") begun = parsed(begun); // it is JSON in a JSON string
  const aux = parsed(fromBase64(begun?.Aux, "Aux").toString("utf8"));
  const session = encodeURIComponent(text(aux?.parameters?.authenticationSessionId, "authenticationSessionId"));
  const clientHash = fromBase64(aux.coreClient?.checksum, "checksum").toString("hex");

  report.step = "user";
  const got = await mitid("GET", `${CORE}/v1/authentication-sessions/${session}`);
  if (got.status !== 200 || !got.answer) throw refused(got, "session");
  const about = {
    clientHash,
    broker: text(got.answer.brokerSecurityContext, "brokerSecurityContext"),
    header: got.answer.referenceTextHeader ?? "",
    body: got.answer.referenceTextBody ?? "",
    service: text(got.answer.serviceProviderName, "serviceProviderName"),
  };
  if (typeof about.header !== "string" || typeof about.body !== "string") throw changed("referenceText");
  report.name = about.service.slice(0, 60);
  last.typed = true;
  const user = await mitid("PUT", `${CORE}/v1/authentication-sessions/${session}`, { identityClaim: credentials.user });
  if (user.answer?.errorCode === "control.identity_not_found") throw new Stop("wrong_user");
  if (user.status < 200 || user.status > 299) throw refused(user, "user");

  report.step = "code";
  let now = await next(session);
  if (now.refused) throw unfamiliar(now.refused, "user refused");
  const offered = Array.isArray(now.combinations) ? now.combinations : [];
  const known = (value) => (/^[\p{L}\d_-]{1,20}$/u.test(value) ? String(value) : "unexpected");
  report.combinations = offered.map((one) => [one?.id, ...(one?.combinationItems ?? []).map((item) => item?.name)].map(known).join(" ")).slice(0, 12);
  if (!offered.some((one) => one?.id === CODE_DISPLAY)) throw new Stop("no_code_display");
  const choose = async () => {
    if (now.nextAuthenticator?.authenticatorType !== "TOKEN") now = await next(session, CODE_DISPLAY);
  };
  await choose();
  if (now.refused) throw unfamiliar(now.refused, "code display refused");
  if (now.nextAuthenticator?.authenticatorType !== "TOKEN") throw changed("code display");

  let why = null;
  for (let attempt = 1; ; attempt++) {
    time("ready");
    const code = await askForCode(attempt, why);
    if (signal?.aborted) throw new Stop("cancelled");
    if (!code) throw new Stop("no_code");
    time("typed");
    web.close();
    await prove("TOKEN", { app: "code-token-auth", init: "codetoken-init", prove: "codetoken-prove" }, now.nextAuthenticator, (srp, given) => codeProof(srp, { code, ...given }));
    now = await next(session);
    if (!now.refused) break;
    if (now.refused !== "TOTP_INVALID") throw unfamiliar(now.refused, "code refused");
    why = "wrong_code"; // MitID does not say when it was only too old
    if (attempt >= tries) throw new Stop(why);
    await choose();
  }

  // Until MitID asks for the password, nobody knows that the code was accepted.
  if (now.nextAuthenticator?.authenticatorType !== "PASSWORD") throw changed("password");
  report.step = "password";
  await prove("PASSWORD", { app: "password-auth", init: "init", prove: "password-prove" }, now.nextAuthenticator, (srp, given) => passwordProof(srp, { password: credentials.password, ...given }));
  now = await next(session);
  if (now.refused) throw WRONG_PASSWORD.includes(now.refused) ? new Stop("wrong_password") : unfamiliar(now.refused, "password refused");
  const ended = await mitid("PUT", `${CORE}/v1/authentication-sessions/${encodeURIComponent(text(now.nextSessionId, "nextSessionId"))}/finalization`, {});
  if (ended.status !== 200) throw refused(ended, "finalization");

  // Back to the site, as MitID's page would do it.
  report.step = "home";
  at = await web.follow(
    await web.ask("POST", form.to, {
      form: { ...form.fields, ...storage, MitIDUseConfirmed: "True", MitIDAuthCode: text(ended.answer?.authorizationCode, "authorizationCode") },
      headers: { Origin: first.origin, Referer: first.origin + first.pathname },
    }),
  );
  last.status = at.status;
  if (at.url.hostname !== service.home) throw at.status >= 500 ? new Stop("no_page") : changed("way home");
  const home = at.url;
  /** Null when the site does not say. */
  const isIn = async () => {
    const answer = await web.ask("GET", new URL(service.check.path, home), { headers: { Accept: "application/json" } }).catch(() => null);
    last.status = answer?.status;
    return answer?.status === 200 ? parsed(answer.text)?.[service.check.field] : null;
  };
  const inside = await until(async () => (await isIn()) === true, Math.min(waitMs, 10_000), signal);
  if (inside) time("loggedIn");

  report.step = "off";
  report.loggedOff = false;
  await web.open(new URL(service.logOff, home)).catch(() => {}); // the site tells whether it worked
  report.loggedOff = await until(async () => (await isIn()) === false, 5_000, signal);
  if (signal?.aborted) throw new Stop("cancelled");
  if (!inside) {
    report.step = "home";
    throw changed("not logged in");
  }
}
