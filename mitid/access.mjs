// Who may call, and what. Entra ID in front of the container asks the same, so a mistake in one of them
// is not enough to get in.
import { createPublicKey, verify } from "node:crypto";

const SKEW = 60; // seconds
const KEYS_MS = 24 * 3_600_000;
const AGAIN_MS = 60_000; // an unknown key only asks Entra ID again this often

/**
 * `callers` maps the object ID of an identity to what it may do, such as `{"<oid>": ["login"]}`.
 * Gives `async (request, what)`: 200, 401 for a token that is not valid, and 403 for anything else.
 */
export function entra({ tenant, audience, callers, authority = "https://login.microsoftonline.com", now = Date.now }) {
  if (!tenant || !audience || !Object.keys(callers ?? {}).length) throw new Error("TENANT_ID, CLIENT_ID and CALLERS are needed");
  const issuer = `${authority}/${tenant}/v2.0`;
  let keys = new Map();
  let read = -Infinity;

  async function key(kid) {
    const age = now() - read;
    if (age > KEYS_MS || (!keys.has(kid) && age > AGAIN_MS)) {
      const found = await fetch(`${authority}/${tenant}/discovery/v2.0/keys`, { signal: AbortSignal.timeout(10_000) });
      if (!found.ok) throw new Error("no keys");
      keys = new Map((await found.json()).keys.filter((one) => one.kty === "RSA").map((one) => [one.kid, one]));
      read = now();
    }
    return keys.get(kid);
  }

  return async (request, what) => {
    const parts = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(request.headers.authorization ?? "");
    if (!parts) return 401;
    let head, claims;
    try {
      [head, claims] = parts.slice(1, 3).map((part) => JSON.parse(Buffer.from(part, "base64url")));
    } catch {
      return 401;
    }
    if (head?.alg !== "RS256" || typeof head.kid !== "string") return 401;
    const jwk = await key(head.kid);
    if (!jwk) return 401;
    const signed = Buffer.from(`${parts[1]}.${parts[2]}`);
    if (!verify("RSA-SHA256", signed, createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(parts[3], "base64url"))) return 401;
    const seconds = now() / 1_000;
    if (claims?.iss !== issuer || claims.aud !== audience || claims.tid !== tenant) return 401;
    if (!(claims.exp > seconds - SKEW) || !(claims.nbf < seconds + SKEW)) return 401;
    return Object.hasOwn(callers, claims.oid ?? "") && callers[claims.oid].includes(what) ? 200 : 403;
  };
}
