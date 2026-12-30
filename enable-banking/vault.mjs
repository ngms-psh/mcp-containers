// The app's own key vault. It has the key that signs for Enable Banking, which nobody can read, and one
// secret with what must be remembered: the bank consent and the accounts, but never an amount.
import { createHash, createPublicKey } from "node:crypto";

const NAME = "enable-banking"; // of both the key and the secret

/** With words of our own only, so they can be logged. */
export class VaultError extends Error {}

export function keyVault(vault, env = process.env) {
  const base = new URL(vault).origin;
  let token = { value: "", until: 0 };
  let found; // the newest version of the key. Only the public part can be read

  async function access() {
    if (Date.now() / 1_000 > token.until - 300) {
      const query = new URLSearchParams({ "api-version": "2019-08-01", resource: "https://vault.azure.net" });
      const answer = await fetch(`${env.IDENTITY_ENDPOINT}?${query}`, {
        headers: { "X-IDENTITY-HEADER": env.IDENTITY_HEADER },
        signal: AbortSignal.timeout(10_000),
      });
      if (!answer.ok) throw new VaultError("no token");
      const { access_token, expires_on } = await answer.json();
      token = { value: access_token, until: Number(expires_on) };
    }
    return token.value;
  }

  async function ask(method, url, body) {
    const answer = await fetch(`${url}?api-version=7.4`, {
      method,
      headers: { Authorization: `Bearer ${await access()}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (answer.status === 404) return null;
    if (!answer.ok) throw new VaultError(`the key vault answered ${answer.status}`);
    return answer.json();
  }

  async function key() {
    found ??= (await ask("GET", `${base}/keys/${NAME}`))?.key;
    if (!found?.kid.startsWith(`${base}/keys/${NAME}/`)) throw new VaultError("no key");
    return found;
  }

  return {
    /** For the app at Enable Banking, as PEM. */
    async publicKey() {
      const { n, e } = await key();
      return createPublicKey({ key: { kty: "RSA", n, e }, format: "jwk" }).export({ type: "spki", format: "pem" });
    },
    async sign(text) {
      const digest = createHash("sha256").update(text).digest("base64url");
      return Buffer.from((await ask("POST", `${(await key()).kid}/sign`, { alg: "RS256", value: digest })).value, "base64url");
    },
    /** Null when nothing has been saved. */
    async read() {
      const found = await ask("GET", `${base}/secrets/${NAME}`);
      return found && JSON.parse(found.value);
    },
    async write(state) {
      await ask("PUT", `${base}/secrets/${NAME}`, { value: JSON.stringify(state), contentType: "application/json" });
    },
  };
}
