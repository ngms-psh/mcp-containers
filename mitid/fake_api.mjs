// The requests that MitID's own page sends, answered by the made-up MitID in fake.mjs. It has MitID's side of SRP, so a
// login only gets further with a proof that is right.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

import { start } from "./proof.mjs";

export const AUTHENTICATION = "0a1b2c3d-0000-4000-8000-secret-session";
const HASH = Buffer.alloc(32, 7).toString("base64"); // of MitID's programs
const CORE = "www.mitid.dk/mitid-core-client-backend";
const CODE_ID = "token-1-secret";
const PASSWORD_ID = "password-1-secret";
const ABOUT = { brokerSecurityContext: "broker", referenceTextHeader: "Log på", referenceTextBody: "", serviceProviderName: "Sundhed.dk" };

const { N } = start;
const K = 0x80511ad84c42c069b85c6755b36e939a87cd717d2891007f474bd1a75b4a7165n; // as in MitID's own program
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const number = (hex) => BigInt(`0x${hex}`);
const long = (value) => Buffer.from(value.toString(16).padStart(768, "0"), "hex");
const base64 = (text) => Buffer.from(text).toString("base64");
const power = (base, exponent) => (exponent === 0n ? 1n : (power((base * base) % N, exponent >> 1n) * (exponent & 1n ? base : 1n)) % N);

/** MitID's side. `password` is hex. */
function exchange(password, randomA) {
  const salt = randomBytes(16).toString("hex");
  const A = number(randomA);
  const b = number(randomBytes(32).toString("hex"));
  const verifier = power(2n, number(sha256(salt + password)));
  const B = (K * verifier + power(2n, b)) % N;
  const u = number(sha256(Buffer.concat([long(A), long(B)])));
  const key = sha256(String(power((A * power(verifier, u)) % N, b)));
  const proof = (id) => sha256(`${number(sha256(String(N))) ^ number(sha256("2"))}${sha256(id)}${salt}${A}${B}${key}`);
  const answer = (m1) => sha256(`${A}${number(m1)}${key}`);
  return { salt, B: B.toString(16), key, proof, answer };
}

/** `site` has `user`, `password` and `code`. Also `error`, what MitID answers when something is refused, in place of the usual. */
export function mitidApi(site, { user, password }) {
  const fresh = { step: "TOKEN", chosen: false, error: null, key: null };
  const now = { ...fresh };
  Object.assign(site, { combinations: ["S1", "S3"], refusals: {}, tokens: 0, passwords: 0, authorized: false, terms: [], termsAt: "TOKEN", accepted: [] });
  const json = (value, status = 200) => ({ html: JSON.stringify(value), status });
  const authenticator = (type) => ({
    authenticatorType: type,
    eafeUrl: `https://www.mitid.dk/mitid-${type.toLowerCase()}/v1/program.js`,
    eafeHash: HASH,
    authenticatorSessionId: { TOKEN: CODE_ID, PASSWORD: PASSWORD_ID }[type] ?? "app-1-secret",
    authenticatorSessionFlowKey: `flow-${type}-secret`,
  });
  const signed = (prefix, type, id) => {
    const about = [id, `flow-${type}-secret`, Buffer.alloc(32, 9).toString("hex"), HASH, sha256("broker"), base64("Log på"), "", base64("Sundhed.dk")];
    return createHmac("sha256", createHash("sha256").update(prefix + now.key.key).digest()).update(about.join(",")).digest("hex");
  };
  const init = (secret, more = {}) => (_, { json: sent }) => {
    now.key = exchange(secret, sent.randomA.value);
    return json({ srpSalt: { value: now.key.salt }, randomB: { value: site.randomB ?? now.key.B }, ...more });
  };
  const right = (sent, prefix, type, id, who = id) => sent.m1.value === now.key.proof(who) && sent.flowValueProof.value === signed(prefix, type, id);
  const salt = "00ff10aa";
  const refused = (name, number) => ({ errorCode: site.refusals[name] ?? name, message: "Example Person", userMessage: { supportErrorId: number } });
  return {
    "nemlog-in.mitid.dk/login/mitid/initialize": (sent, { cookies }) => {
      Object.assign(now, fresh);
      const same = sent.SessionStorageActiveSessionUuid === cookies.SessionUuid && sent.SessionStorageActiveChallenge === cookies.Challenge;
      if (!same || !cookies.Challenge || sent.__RequestVerificationToken !== "verification-secret") return json({}, 400);
      const aux = { coreClient: { checksum: Buffer.alloc(32, 9).toString("base64") }, parameters: { authenticationSessionId: AUTHENTICATION } };
      return json(JSON.stringify({ Aux: base64(JSON.stringify(aux)) }));
    },
    [`${CORE}/v1/authentication-sessions/${AUTHENTICATION}`]: (_, { json: sent, method }) => {
      if (method === "GET") return json(ABOUT);
      return sent.identityClaim === user ? json({}) : json({ errorCode: "control.identity_not_found", message: user }, 400);
    },
    [`${CORE}/v2/authentication-sessions/${AUTHENTICATION}/next`]: (_, { json: sent }) => {
      if (site.terms.length && now.step === site.termsAt) return json({ terms: site.terms[0] });
      if (sent.combinationId === "S1") now.chosen = true;
      const errors = now.error && !site.silent ? [now.error] : [];
      now.error = null;
      if (now.step === "DONE") return json({ errors, nextSessionId: "final-secret" });
      const type = now.step === "TOKEN" && !now.chosen ? "APP" : now.step;
      return json({ errors, combinations: site.combinations.map((id) => ({ id, combinationItems: [{ name: id === "S1" ? "Kodeviser" : "App" }] })), nextAuthenticator: authenticator(type), ...site.next });
    },
    [`${CORE}/v1/authentication-sessions/${AUTHENTICATION}/legaldocument`]: (_, { json: sent, method }) => {
      if (site.ended) return json({ errorCode: "control.session", message: user, userMessage: { supportErrorId: "CCL002" } }, 400);
      if (method !== "PUT" || sent.documentType !== site.terms[0]?.type) return json({}, 400);
      site.accepted.push(site.terms.shift().type);
      return { html: "", status: 204 };
    },
    [`www.mitid.dk/mitid-code-token-auth/v1/authenticator-sessions/${CODE_ID}/codetoken-init`]: init(Buffer.from("flow-TOKEN-secret").toString("hex")),
    [`www.mitid.dk/mitid-code-token-auth/v1/authenticator-sessions/${CODE_ID}/codetoken-prove`]: (_, { json: sent }) => {
      site.tokens++;
      if (right(sent, `OTP${site.code}`, "TOKEN", CODE_ID)) now.step = "PASSWORD";
      else {
        now.error = refused("TOTP_INVALID", "TOK123");
        now.chosen = false;
      }
      return site.m2 ? json({ m2: { value: site.m2 === "right" ? now.key.answer(sent.m1.value) : "wrong" } }) : { html: "", status: 204 };
    },
    [`www.mitid.dk/mitid-password-auth/v1/authenticator-sessions/${PASSWORD_ID}/init`]: (...asked) => init(pbkdf2Sync(password, Buffer.from(salt, "hex"), 20_000, 32, "sha256").toString("hex"), { pbkdf2Salt: { value: salt }, authenticatorId: site.authenticatorId })(...asked),
    [`www.mitid.dk/mitid-password-auth/v1/authenticator-sessions/${PASSWORD_ID}/password-prove`]: (_, { json: sent }) => {
      site.passwords++;
      if (right(sent, "flowValues", "PASSWORD", PASSWORD_ID, site.authenticatorId)) now.step = "DONE";
      else now.error = refused("PASSWORD_INVALID", "PWD123");
      return { html: "", status: 204 };
    },
    [`${CORE}/v1/authentication-sessions/final-secret/finalization`]: () => json({ authorizationCode: "authorization-secret" }),
    "login.nemlog-in.dk/back": (sent) => {
      if (sent.SAMLResponse !== "assertion+secret" || sent.RelayState !== "relay") return json({}, 400);
      site.session = true;
      return { to: site.after ?? "https://www.sundhed.dk/borger/min-side/" };
    },
  };
}
/** New terms, as MitID sends them. The words are made up. */
export const TERMS = {
  type: "terms-and-conditions",
  title: { text: "Nye hemmelige vilkår" },
  summary: "Du må ikke dele din kode.\nMitID kan blive spærret.",
  link: { url: "https://www.mitid.dk/vilkaar", text: "Læs dem" },
  consentText: { text: "Jeg accepterer", textAria: "Jeg accepterer vilkårene" },
};
/** What the page with the login gives when it is sent. */
export const assertion = (sent) =>
  sent.MitIDAuthCode === "authorization-secret" && sent.MitIDUseConfirmed === "True"
    ? `<form method="post" action="https://login.nemlog-in.dk/back"><input type="hidden" name="SAMLResponse" value="assertion&#x2B;secret"><input type="hidden" name="RelayState" value="relay"></form>`
    : null;
