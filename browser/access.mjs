// Who may call, and what. Entra ID in front of the container asks the same, so a mistake in one of them
// is not enough to get in.
import { createRemoteJWKSet, errors, jwtVerify } from "jose";

const KEYS_MS = 24 * 3_600_000;
const AGAIN_MS = 60_000; // an unknown key only asks Entra ID again this often
// The keys could not be read, which says nothing about the token. The first is any answer but 200.
const KEY_ERRORS = ["ERR_JOSE_GENERIC", "ERR_JWKS_INVALID", "ERR_JWKS_TIMEOUT"];

/**
 * `callers` maps the object ID of an identity to what it may do, such as `{"<oid>": ["login"]}`.
 * Gives `async (request, what)`: 200, 401 for a token that is not valid, and 403 for anything else.
 * It rejects when the keys of Entra ID can't be read.
 */
export function entra({ tenant, audience, callers, authority = "https://login.microsoftonline.com" }) {
  if (!tenant || !audience || !Object.keys(callers ?? {}).length) throw new Error("TENANT_ID, CLIENT_ID and CALLERS are needed");
  const keys = createRemoteJWKSet(new URL(`${authority}/${tenant}/discovery/v2.0/keys`), {
    cacheMaxAge: KEYS_MS,
    cooldownDuration: AGAIN_MS,
    timeoutDuration: 10_000,
  });
  keys.reload().catch(() => {}); // while the app starts, so the first call does not wait for it. That call tries again if this fails
  const rules = {
    algorithms: ["RS256"],
    issuer: `${authority}/${tenant}/v2.0`,
    audience,
    requiredClaims: ["exp", "nbf"],
    clockTolerance: 60, // seconds
  };

  return async (request, what) => {
    const [, token] = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "") ?? [];
    if (!token) return 401;
    let claims, head;
    try {
      ({ payload: claims, protectedHeader: head } = await jwtVerify(token, keys, rules));
    } catch (error) {
      if (error instanceof errors.JOSEError && !KEY_ERRORS.includes(error.code)) return 401;
      throw error;
    }
    // jose also takes a list of audiences, and no key ID when there is only one key.
    if (!head.kid || claims.aud !== audience || claims.tid !== tenant) return 401;
    return Object.hasOwn(callers, claims.oid ?? "") && callers[claims.oid].includes(what) ? 200 : 403;
  };
}
