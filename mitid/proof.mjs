// What proves to MitID that one has the code and the password, without sending either. It is SRP-6a with MitID's own
// details, and only Node's own crypto. Written after mitid_connect and nickknissen/aula (see LICENSES), and checked against
// MitID's own programs for the code and the password.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

const N = BigInt(
  "0x" +
    "db96e5d0bcad96965df2937f8f82844e86ba9905411cdc509cdfa983e9aebe83dfd4a9105fb1362e034d388d48f7422a" +
    "d8b11f4dd1b010cb1e9206bd1c37ef9bd2e27e02f573c8a129c91d89a6b6e9b63e2ba148899492e2d00268703861fd21" +
    "2da53684e63e16687bde453b01edb567686153a8469354c643b5727ce0b70e3582f28c4b76d9ed2b2230d34564955cdd" +
    "02f4f03cf7813ed87ecc9c927c99d891b11fdfa5ae035f4e870717c02a3ce9fbd9740217fe724d785fcc076ea0e75e30" +
    "b8829e59779c0e003111e9978358bb18aca97453e60890caa0c3829c830b8b9f3c895cffb28080bb0336a51418eccdc5" +
    "b2c3f2d1aa4bb413b57a3d88ee5ef5755bbbf07166dd325e9c49f3f8fa92593e84d8a22057b988cdc2433bbb23c575c7" +
    "ef1025d0d346cbcf28c27bdfb699e316c9ae1c65b9e1afb025076bf4cb76232dea785743973b6dbf920e8ad98e29ec37" +
    "522acf26fede8b061577dc5cb017e4509bc7f4dd2aa29fb5dce871c89282e9fe9ba0b360f933e2c0c1bcb0da2772ac53",
);
const G = 2n;
const K = 0x80511ad84c42c069b85c6755b36e939a87cd717d2891007f474bd1a75b4a7165n; // SHA-256 of N and G
const SIZE = 768; // hex digits of N
const ROUNDS = 20_000; // MitID's choice

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const number = (hex) => BigInt(`0x${hex}`);
const padded = (value) => Buffer.from(value.toString(16).padStart(SIZE, "0"), "hex");
const base64 = (text) => Buffer.from(text, "utf8").toString("base64");

function power(base, exponent) {
  let result = 1n;
  for (let square = base % N; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = (result * square) % N;
    square = (square * square) % N;
  }
  return result;
}

/** Throws without the value, which may be private. */
function hex(value, name, most) {
  if (typeof value !== "string" || !/^[0-9a-f]+$/i.test(value) || value.length > most) throw new TypeError(`${name} is not as expected`);
  return value;
}

/** One exchange. `randomA` is sent to MitID. The secret behind it is used for one proof, and it never leaves here. */
export function start(random = randomBytes(32)) {
  let secret = number(random.toString("hex"));
  const A = power(G, secret);
  const srp = { randomA: A.toString(16) };
  /** `password` is hex. Gives the key that both sides have, the proof of it, and the proof `m2` that MitID can answer with. */
  const prove = ({ password, salt, randomB, id }) => {
    if (secret === null) throw new Error("the secret has been used");
    hex(salt, "salt", 1_024);
    const B = number(hex(randomB, "randomB", SIZE));
    if (B <= 0n || B >= N) throw new TypeError("randomB is not as expected");
    const u = number(sha256(Buffer.concat([padded(A), padded(B)])));
    if (u === 0n) throw new TypeError("randomB is not as expected");
    const x = number(sha256(salt + password));
    const base = (((B - K * power(G, x)) % N) + N) % N; // % of a negative number is negative in JavaScript
    const key = sha256(String(power(base, secret + u * x)));
    secret = null;
    const group = number(sha256(String(N))) ^ number(sha256(String(G)));
    const m1 = sha256(`${group}${sha256(id)}${salt}${A}${B}${key}`);
    return { key, m1, m2: sha256(`${A}${number(m1)}${key}`) };
  };
  Object.defineProperty(srp, "prove", { value: prove });
  return srp;
}
start.N = N;

/** What the login is for, so that a proof is no good for anything else. `step` is the code or the password. */
export function context(step, session) {
  return [
    step.id,
    step.flowKey,
    session.clientHash,
    step.programHash,
    sha256(session.broker),
    base64(session.header),
    base64(session.body),
    base64(session.service),
  ].join(",");
}

const sign = (secret, about) => createHmac("sha256", createHash("sha256").update(secret).digest()).update(about).digest("hex");

export function codeProof(srp, { code, salt, randomB, step, session }) {
  const { key, m1, m2 } = srp.prove({ password: Buffer.from(step.flowKey, "utf8").toString("hex"), salt, randomB, id: step.id });
  return { m1, m2, flowValueProof: sign(`OTP${code}${key}`, context(step, session)) };
}

export function hashPassword(password, salt) {
  if (hex(salt, "salt", 1_024).length % 2) throw new TypeError("salt is not as expected");
  return pbkdf2Sync(password, Buffer.from(salt, "hex"), ROUNDS, 32, "sha256").toString("hex");
}

/** MitID's own program uses `authenticatorId` in place of the session's ID if MitID sends one. Only for the password. */
export function passwordProof(srp, { password, passwordSalt, salt, randomB, authenticatorId, step, session }) {
  const { key, m1, m2 } = srp.prove({ password: hashPassword(password, passwordSalt), salt, randomB, id: authenticatorId || step.id });
  return { m1, m2, flowValueProof: sign(`flowValues${key}`, context(step, session)) };
}
