// Logs in with MitID and a code display without a browser: the same steps and the same answers as login.mjs, with the
// requests that MitID's own page would send. Written after mitid_connect and nickknissen/aula, see LICENSES.
//
// Every answer is checked before the next step. If it is not what we expect, the login stops. It never tries to get
// around MitID, it says nothing false about what it is, and the code and the password are never sent again by itself.
import { openGate, tunnelIsUp, within } from "./gate.mjs";
import { CODE_TRIES, errorOf, program, Stop } from "./login.mjs";
import { codeProof, passwordProof, start } from "./proof.mjs";
import { client, forms } from "./requests.mjs";
import { until } from "./site.mjs";

const MITID = "https://www.mitid.dk";
const CORE = `${MITID}/mitid-core-client-backend`;
const CODE_DISPLAY = "S1"; // MitID's name for a code display and then the password
const LOCKED = /lock|block|suspend/i;
const WRONG_PASSWORD = ["PASSWORD_INVALID", "core.psd2.error"]; // the last one is what other projects have seen

/** Takes the same as logIn in login.mjs, apart from the browser, and gives the same. It always logs off again. */
export async function logInByHttp({ service, credentials, askForCode, tries = CODE_TRIES, tunnel, signal, ...options }) {
  const { waitMs = 30_000, requestMs = 20_000, trust } = options;
  const began = Date.now();
  const report = { step: "network", times: {} };
  const time = (name) => (report.times[name] = Math.round((Date.now() - began) / 100) / 10);
  const last = { typed: false, known: new Set() }; // where it is, for the log
  let gate, web;
  try {
    if (!(await until(() => tunnelIsUp(tunnel), waitMs, signal))) throw new Stop("no_network");
    report.step = "start";
    gate = await openGate([...service.allowed], tunnel);
    const may = (url) => {
      last.url = url;
      const way = last.typed || !service.way ? service.allowed : [...service.way, service.mitid, "www.mitid.dk"];
      const right = url.protocol === "https:" && !url.port && !url.username && (last.typed ? within(url.hostname, way) : way.includes(url.hostname));
      if (!right) throw new Stop("wrong_address");
      if (!last.typed) for (const part of url.pathname.split("/")) last.known.add(part);
    };
    web = client({ gate: gate.address, allowed: service.allowed, may, signal, trust, ms: requestMs });
    await steps({ web, service, credentials, askForCode, tries, signal, waitMs, report, time, last });
    return { ok: true, ...report };
  } catch (error) {
    const reason = signal?.aborted ? "cancelled" : error instanceof Stop ? error.reason : error?.code || error?.name === "TimeoutError" || error?.name === "AbortError" ? "no_page" : "failed";
    return { ok: false, reason, ...report, ...(reason !== "cancelled" && { saw: seen(last, credentials) }) };
  } finally {
    web?.close();
    gate?.close();
  }
}

/** The last address it asked for, without what can be an ID or private, as in login.mjs. */
function seen({ url, status, typed, known }, credentials) {
  if (!url) return null;
  const secret = (part) => Object.values(credentials).some((value) => part.toLowerCase().includes(value.toLowerCase()));
  const hidden = (part, before) => /-sessions$/.test(before) || /\d{3}|%|.{35}/.test(part) || secret(part) || (typed && !known.has(part) && !/^[a-z0-9-]{2,30}$/.test(part));
  return { host: url.hostname, path: url.pathname.split("/").map((part, i, all) => (part && hidden(part, all[i - 1]) ? "..." : part)).join("/"), status };
}

const text = (value) => {
  if (typeof value !== "string" || !value) throw new Stop("changed");
  return value;
};
const fromBase64 = (value) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text(value))) throw new Stop("changed");
  return Buffer.from(value, "base64");
};
function parsed(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function steps({ web, service, credentials, askForCode, tries, signal, waitMs, report, time, last }) {
  const page = { Origin: `https://${service.mitid}`, Referer: `https://${service.mitid}/` };

  /** Asks MitID, and gives the status and the JSON of the answer. */
  async function mitid(method, address, json) {
    if (signal?.aborted) throw new Stop("cancelled");
    const { status, text: body } = await web.ask(method, address, { json, headers: page });
    last.status = status;
    const answer = parsed(body);
    if (status >= 400) report.errors = [...(report.errors ?? []), errorOf({ answer: { errors: [answer ?? {}] } })];
    return { status, answer };
  }
  const refused = ({ answer }) => new Stop(LOCKED.test(answer?.errorCode ?? "") ? "locked" : "changed");

  /** What the person must do next, and why the last thing was refused, if it was. */
  async function next(session, combinationId = "") {
    const got = await mitid("POST", `${CORE}/v2/authentication-sessions/${session}/next`, { combinationId });
    if (got.status !== 200 || !got.answer) throw refused(got);
    const { answer } = got;
    const found = program({ session, answer }, Object.values(credentials));
    if (found) report.programs = { ...report.programs, ...found };
    const error = errorOf({ answer });
    if (error) report.errors = [...(report.errors ?? []), error];
    if (answer.flowCancelled) throw new Stop("ended_by_mitid");
    if (answer.terms) {
      report.terms = true;
      throw new Stop("changed"); // it is not for us to accept them
    }
    if (error && LOCKED.test(error.code)) throw new Stop("locked");
    return { ...answer, refused: error?.code };
  }

  /** Gives MitID a proof of the code or the password. */
  async function prove(kind, paths, authenticator, makeProof) {
    if (authenticator?.authenticatorType !== kind) throw new Stop("changed");
    const step = { id: text(authenticator.authenticatorSessionId), flowKey: text(authenticator.authenticatorSessionFlowKey), programHash: text(authenticator.eafeHash) };
    const address = `${MITID}/mitid-${paths.app}/v1/authenticator-sessions/${encodeURIComponent(step.id)}`;
    let spent = -performance.now();
    const srp = start();
    spent += performance.now();
    const init = await mitid("POST", `${address}/${paths.init}`, { randomA: { value: srp.randomA } });
    if (init.status !== 200 || !init.answer) throw refused(init);
    spent -= performance.now();
    let proof;
    try {
      const given = { salt: init.answer.srpSalt?.value, passwordSalt: init.answer.pbkdf2Salt?.value, randomB: init.answer.randomB?.value, step, session: about };
      proof = makeProof(srp, given);
    } catch {
      throw new Stop("changed"); // the error could hold something private
    }
    spent += performance.now();
    const { m1, flowValueProof } = proof;
    const sent = await mitid("POST", `${address}/${paths.prove}`, { m1: { value: m1 }, flowValueProof: { value: flowValueProof }, frontEndProcessingTime: Math.round(spent) });
    if (sent.status !== 204 && sent.status !== 200) throw refused(sent);
  }

  // From the site to MitID's own page.
  let at = await web.open(service.start);
  last.status = at.status;
  if (at.url.hostname !== service.mitid) throw new Stop(at.status >= 500 ? "no_page" : "changed");
  const first = at.url;
  const form = at.status === 200 && forms(at).find(({ fields }) => fields.__RequestVerificationToken);
  if (!form || form.to.hostname !== service.mitid) throw new Stop("changed");
  const storage = { SessionStorageActiveSessionUuid: text(web.cookie(first, "SessionUuid")), SessionStorageActiveChallenge: text(web.cookie(first, "Challenge")) };
  at = await web.ask("POST", new URL("/login/mitid/initialize", first), {
    form: { __RequestVerificationToken: form.fields.__RequestVerificationToken, ...storage },
    headers: { Origin: first.origin, Referer: first.origin + first.pathname, "X-Requested-With": "XMLHttpRequest" },
  });
  last.status = at.status;
  let began = at.status === 200 ? parsed(at.text) : null;
  if (typeof began === "string") began = parsed(began); // it is JSON in a JSON string
  const aux = parsed(fromBase64(began?.Aux).toString("utf8"));
  const session = encodeURIComponent(text(aux?.parameters?.authenticationSessionId));
  const clientHash = fromBase64(aux.coreClient?.checksum).toString("hex");

  report.step = "user";
  const got = await mitid("GET", `${CORE}/v1/authentication-sessions/${session}`);
  if (got.status !== 200 || !got.answer) throw refused(got);
  const about = {
    clientHash,
    broker: text(got.answer.brokerSecurityContext),
    header: got.answer.referenceTextHeader ?? "",
    body: got.answer.referenceTextBody ?? "",
    service: text(got.answer.serviceProviderName),
  };
  if (typeof about.header !== "string" || typeof about.body !== "string") throw new Stop("changed");
  report.name = about.service.slice(0, 60);
  last.typed = true;
  const user = await mitid("PUT", `${CORE}/v1/authentication-sessions/${session}`, { identityClaim: credentials.user });
  if (user.answer?.errorCode === "control.identity_not_found") throw new Stop("wrong_user");
  if (user.status !== 200) throw refused(user);

  report.step = "code";
  let now = await next(session);
  if (now.refused) throw new Stop("changed");
  const offered = (Array.isArray(now.combinations) ? now.combinations : []).map(({ id }) => String(id)).filter((id) => /^[A-Z]\d{1,2}$/.test(id));
  report.combinations = offered;
  if (!offered.includes(CODE_DISPLAY)) throw new Stop("no_code_display");
  const choose = async () => {
    if (now.nextAuthenticator?.authenticatorType !== "TOKEN") now = await next(session, CODE_DISPLAY);
  };
  await choose();
  if (now.nextAuthenticator?.authenticatorType !== "TOKEN") throw new Stop("changed");

  let why = null;
  for (let attempt = 1; ; attempt++) {
    time("ready");
    const code = await askForCode(attempt, why);
    if (signal?.aborted) throw new Stop("cancelled");
    if (!code) throw new Stop("no_code");
    time("typed");
    await prove("TOKEN", { app: "code-token-auth", init: "codetoken-init", prove: "codetoken-prove" }, now.nextAuthenticator, (srp, given) => codeProof(srp, { code, ...given }));
    now = await next(session);
    if (!now.refused) break;
    if (now.refused !== "TOTP_INVALID") throw new Stop("changed");
    why = "wrong_code"; // MitID does not say when it was only too old
    if (attempt >= tries) throw new Stop(why);
    await choose();
  }

  report.step = "password";
  await prove("PASSWORD", { app: "password-auth", init: "init", prove: "password-prove" }, now.nextAuthenticator, (srp, given) => passwordProof(srp, { password: credentials.password, ...given }));
  now = await next(session);
  if (now.refused) throw new Stop(WRONG_PASSWORD.includes(now.refused) ? "wrong_password" : "changed");
  const ended = await mitid("PUT", `${CORE}/v1/authentication-sessions/${encodeURIComponent(text(now.nextSessionId))}/finalization`, {});
  if (ended.status !== 200) throw refused(ended);

  // Back to the site, as MitID's page would do it.
  report.step = "home";
  at = await web.follow(
    await web.ask("POST", form.to, {
      form: { ...form.fields, ...storage, MitIDUseConfirmed: "True", MitIDAuthCode: text(ended.answer?.authorizationCode) },
      headers: { Origin: first.origin, Referer: first.origin + first.pathname },
    }),
  );
  last.status = at.status;
  if (at.url.hostname !== service.home) throw new Stop("changed");
  const home = at.url;
  const isIn = async () => {
    const { status, text: body } = await web.ask("GET", new URL(service.check.path, home), { headers: { Accept: "application/json" } });
    last.status = status;
    return status === 200 ? parsed(body)?.[service.check.field] : null;
  };
  const inside = await until(async () => (await isIn()) === true, Math.min(waitMs, 10_000), signal);
  if (inside) time("loggedIn");

  report.step = "off";
  report.loggedOff = false;
  await web.open(new URL(service.logOff, home));
  report.loggedOff = await until(async () => (await isIn()) === false, 5_000, signal);
  if (signal?.aborted) throw new Stop("cancelled");
  if (!inside) {
    report.step = "home";
    throw new Stop("changed");
  }
}
