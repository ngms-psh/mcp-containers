// A made-up Enable Banking and a made-up key vault, over HTTP. Everyone and every number is made up.
import { generateKeyPairSync, privateEncrypt, verify } from "node:crypto";
import http from "node:http";

export const APP = "11111111-2222-3333-4444-555555555555";
export const SECRETS = ["Erna Eksempel", "DK5000400440116243", "DK9520000123456789", "Lønkonto", "4321.09", "4321,09", "1234.5"];
export const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

async function serve(answer) {
  const server = http.createServer(async (request, response) => {
    let sent = "";
    for await (const part of request) sent += part;
    const [status, data, headers] = await answer(request, sent && JSON.parse(sent));
    response.writeHead(status, headers).end(typeof data === "string" ? data : JSON.stringify(data));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => (server.close(), server.closeAllConnections()) };
}

/** It signs, and never gives the private key away. */
export async function fakeVault({ key = privateKey } = {}) {
  const vault = { saved: null, writes: 0, down: false, slow: [], failures: 0, failWrites: false };
  const { url, close } = await serve(async (request, sent) => {
    const { pathname } = new URL(request.url, "http://x");
    if (vault.down) return [500, {}];
    if (pathname === "/token") return request.headers["x-identity-header"] === "h" ? [200, { access_token: "t", expires_on: "9999999999" }] : [401, {}];
    if (request.headers.authorization !== "Bearer t") return [401, {}];
    const kid = `${url}/keys/enable-banking/v1`;
    if (request.method === "GET" && pathname === "/keys/enable-banking") return [200, { key: { ...publicKey.export({ format: "jwk" }), kid, key_ops: ["sign"] } }];
    if (request.method === "POST" && pathname === "/keys/enable-banking/v1/sign" && sent.alg === "RS256") {
      // As the real one: it gets the digest, and puts the name of the algorithm in front itself.
      const prefix = Buffer.from("3031300d060960864801650304020105000420", "hex");
      const digest = Buffer.from(sent.value, "base64url");
      return [200, { kid, value: privateEncrypt(key, Buffer.concat([prefix, digest])).toString("base64url") }];
    }
    if (pathname === "/secrets/enable-banking" && request.method === "GET") {
      const answer = vault.saved ? [200, { value: vault.saved }] : [404, {}];
      await new Promise((late) => setTimeout(late, vault.slow.shift() ?? 0));
      return answer;
    }
    if (pathname === "/secrets/enable-banking" && request.method === "PUT") {
      if (vault.failWrites || vault.failures-- > 0) return [500, {}];
      vault.saved = sent.value;
      vault.writes += 1;
      return [200, {}];
    }
    return [404, {}];
  });
  return Object.assign(vault, { url, close, env: { IDENTITY_ENDPOINT: `${url}/token`, IDENTITY_HEADER: "h" } });
}

export const session = (id = "s1", uids = ["u1", "u2"]) => ({
  session_id: id,
  aspsp: { name: "Testbanken", country: "DK" },
  psu_type: "personal",
  access: { valid_until: "2027-06-01T00:00:00.000000+00:00" },
  accounts: [
    { uid: uids[0], name: "Erna Eksempel", product: "Lønkonto", currency: "DKK", cash_account_type: "CACC", identification_hash: "h1", account_id: { iban: "DK5000400440116243" } },
    { uid: uids[1], product: "Opsparing", currency: "DKK", identification_hash: "h2", account_id: { other: { identification: "DK9520000123456789", scheme_name: "BBAN" } } },
  ],
});

const balance = (balance_type, amount, more) => ({ balance_type, balance_amount: { currency: "DKK", amount }, ...more });
export const BALANCES = {
  u1: [balance("XPCD", "14321.09", { name: "Available" }), balance("CLBD", "4321.09", { name: "Booked", reference_date: "2026-12-30" })],
  u2: [balance("ITAV", "1234.50")],
};

/** `replies` are answers by "METHOD /path", which take the place of the usual ones. */
export async function fakeBank({ key = publicKey } = {}) {
  const bank = { replies: {}, asked: [], refused: [] };
  const { url, close } = await serve(async (request, sent) => {
    const path = new URL(request.url, "http://x");
    const what = `${request.method} ${path.pathname}`;
    bank.asked.push({ what, sent, headers: request.headers, query: Object.fromEntries(path.searchParams) });
    const [head, body, signature] = (request.headers.authorization ?? "").replace("Bearer ", "").split(".");
    const [header, claims] = [head, body].map((part) => JSON.parse(Buffer.from(part, "base64url")));
    const now = Date.now() / 1_000;
    const good =
      verify("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url")) &&
      header.alg === "RS256" && header.kid === APP && claims.iss === "enablebanking.com" && claims.aud === "api.enablebanking.com" &&
      claims.iat <= now + 1 && claims.exp > now && claims.exp - claims.iat <= 86_400; // prettier-ignore
    if (!good) return [401, { error: "UNAUTHORIZED" }];
    const reply = bank.replies[what];
    if (reply) return typeof reply === "function" ? reply() : reply;
    if (what === "GET /aspsps") return [200, { aspsps: [{ name: "Testbanken", country: "DK", psu_types: ["personal"], maximum_consent_validity: 15_552_000 }] }];
    if (what === "POST /auth") return [200, { url: `https://bank.example/login?state=${sent.state}`, authorization_id: "a", psu_id_hash: "p" }];
    if (what === "POST /sessions") return sent.code === "good" ? [200, session()] : [422, { error: "WRONG_AUTHORIZATION_CODE" }];
    const id = /^GET \/accounts\/(\w+)\/balances$/.exec(what)?.[1];
    if (id && BALANCES[id]) return [200, { balances: BALANCES[id] }];
    if (what === "DELETE /sessions/s1") return [200, { message: "OK" }];
    if (what === "GET /sessions/s1") return [200, { status: "AUTHORIZED", accounts: ["u1", "u2"] }];
    return [404, { error: "NOT_FOUND" }];
  });
  return Object.assign(bank, { url, close });
}
