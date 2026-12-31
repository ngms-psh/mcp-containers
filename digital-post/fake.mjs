// A made-up Digital Post, e-Boks and key vault, over HTTP. Everyone is made up. How they answer is from
// chime-mu/ebox (docs/how-it-connects.md) and digitalpost-mcp, which have both used the real ones.
import { createHash, createPublicKey } from "node:crypto";
import http from "node:http";

const realFetch = globalThis.fetch; // parity.test.mjs puts ours in its place

export const SECRETS = { digitalPost: "app-secret-one", eBoks: "app-secret-two" };
export const PASSWORD = "hemmelig-mobil";
/** None of these may be in the log. */
export const PRIVATE = [...Object.values(SECRETS), PASSWORD, "Erna Eksempel", "0101401234", "010140-1234", "Skat 2026", "refresh-", "access-", "code-"];

async function serve(answer) {
  const server = http.createServer(async (request, response) => {
    let sent = "";
    for await (const part of request) sent += part;
    const [status, data] = await answer(request, sent);
    response.writeHead(status, { "content-type": "application/json" }).end(typeof data === "string" ? data : JSON.stringify(data));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => (server.close(), server.closeAllConnections()) };
}

/** As the real one, a deleted secret must be purged before its name can be used, and that takes a moment. */
export async function fakeVault() {
  const vault = { secrets: {}, versions: {}, deleted: {}, down: false, stuck: false, wait: 0, slowReads: [], failures: 0 };
  const { url, close } = await serve(async (request, sent) => {
    const { pathname } = new URL(request.url, "http://x");
    if (vault.down) return [500, {}];
    if (pathname === "/token") return request.headers["x-identity-header"] === "h" ? [200, { access_token: "t", expires_on: "9999999999" }] : [401, {}];
    if (request.headers.authorization !== "Bearer t") return [401, {}];
    await new Promise((then) => setTimeout(then, vault.wait));
    const [, kind, name] = pathname.split("/");
    if (kind === "deletedsecrets" && request.method === "DELETE") {
      if (!(name in vault.deleted)) return [404, {}];
      if (vault.stuck || vault.deleted[name]-- > 0) return [409, {}];
      delete vault.deleted[name];
      delete vault.versions[name];
      return [204, ""];
    }
    if (kind !== "secrets") return [404, {}];
    if (request.method === "GET") {
      const found = name in vault.secrets ? [200, { value: vault.secrets[name] }] : [404, {}];
      await vault.slowReads.shift();
      return found;
    }
    if (request.method === "PUT") {
      if (vault.failures-- > 0) return [500, {}];
      if (name in vault.deleted) return [409, {}];
      vault.secrets[name] = JSON.parse(sent).value;
      (vault.versions[name] ??= []).push(vault.secrets[name]);
      return [200, {}];
    }
    if (request.method === "DELETE") {
      if (!(name in vault.secrets)) return [404, {}];
      delete vault.secrets[name];
      vault.deleted[name] = 1;
      return [200, {}];
    }
    return [404, {}];
  });
  return Object.assign(vault, { url, close, env: { IDENTITY_ENDPOINT: `${url}/token`, IDENTITY_HEADER: "h" } });
}

const MAILBOXES = [
  { id: "mb-firm", ownerType: "ORGANISATION", ownerName: "Eksempel ApS", ownerIdentityId: "12345678" },
  { id: "mb-1", ownerType: "CITIZEN", ownerName: "Erna Eksempel", ownerIdentityId: "0101401234" },
];
const FOLDERS = [
  { id: "f-in", name: "Indbakke", folderType: "INBOX" },
  { id: "f-tax", name: "Skat 2026", folderType: "USER_DEFINED", parentFolderId: "f-in" },
];
const E_BOKS_FOLDERS = [
  { id: 7, name: "Indbakke", type: "inbox", folders: [{ id: "8", name: "Bank", type: "folder", folders: [] }] },
  { id: "9", name: "Papirkurv", type: "deleteditems", folders: [] },
];

/**
 * `fetch` sends what is meant for the real addresses here instead. `replies` are answers by "METHOD host/path",
 * which take the place of the usual ones. `secrets` are those of the app that asks.
 */
export async function fakePost({ secrets = SECRETS } = {}) {
  const post = { replies: {}, asked: [], logins: {}, refresh: new Set(), access: new Set(), userTokens: new Set(), eBoks: new Map(), devices: {}, made: 0 };
  const basic = `Basic ${Buffer.from(`e-boks-mobile:${secrets.digitalPost}`).toString("base64")}`;
  const tokens = (refresh) => {
    const token = `access-${(post.made += 1)}`;
    post.access.add(token);
    return [200, { access_token: token, refresh_token: refresh, expires_in: 1_200, token_type: "Bearer" }];
  };
  const { url, close } = await serve(async (request, sent) => {
    const { pathname, searchParams } = new URL(request.url, "http://x");
    const what = `${request.method} ${request.headers["x-real-host"]}${pathname}`;
    post.asked.push(what);
    const reply = post.replies[what];
    if (reply) {
      const given = typeof reply === "function" ? await reply() : reply;
      if (given) return given;
    }
    const bearer = request.headers.authorization?.replace("Bearer ", "");
    if (what === "POST digitalpost.dk/auth/oauth/token") {
      if (request.headers.authorization !== basic) return [401, { error: "invalid_client" }];
      const given = sent ? new URLSearchParams(sent) : searchParams;
      if (given.get("client_id") !== "e-boks-mobile") return [400, { error: "invalid_request" }];
      if (given.get("grant_type") === "refresh_token") {
        return post.refresh.has(given.get("refresh_token")) ? tokens(given.get("refresh_token")) : [400, { error: "invalid_grant" }];
      }
      const login = post.logins[given.get("code")];
      delete post.logins[given.get("code")];
      const challenge = createHash("sha256").update(given.get("code_verifier") ?? "").digest("base64url");
      if (given.get("grant_type") !== "authorization_code") return [400, { error: "unsupported_grant_type" }];
      if (login?.challenge !== challenge || given.get("redirect_uri") !== login.redirect) return [400, { error: "invalid_grant" }];
      const refresh = `refresh-${(post.made += 1)}`;
      post.refresh.add(refresh);
      return tokens(refresh);
    }
    if (what.startsWith("GET gateway.digitalpost.dk/apis/v1/")) {
      if (!post.access.has(bearer)) return [401, {}];
      if (pathname === "/apis/v1/mailboxes/") return [200, { mailboxes: MAILBOXES }];
      if (pathname === "/apis/v1/mailboxes/mb-1/folders/") return [200, { folders: FOLDERS }];
      return [404, {}];
    }
    if (what === "POST digitalpostproxy.e-boks.dk/loginservice/v2/connect/usertoken") {
      if (request.headers["content-length"] !== "0") return [411, {}];
      if (!post.access.has(bearer)) return [401, {}];
      const userToken = `user-${(post.made += 1)}`;
      post.userTokens.add(userToken);
      return [200, { userToken }];
    }
    if (what === "POST oauth-dk.e-boks.com/1/connect/token") {
      const given = new URLSearchParams(sent);
      if (given.get("client_secret") !== secrets.eBoks || !post.userTokens.delete(given.get("usertoken"))) return [400, {}];
      if (given.get("grant_type") !== "usertoken" || given.get("scope") !== "mobileapi offline_access" || given.get("client_id") !== "MobileApp-Short-Custom-id") return [400, {}];
      const token = `e-access-${(post.made += 1)}`;
      post.eBoks.set(token, given.get("deviceid"));
      return [200, { access_token: token, expires_in: 300 }];
    }
    if (what.includes(" mobile-api-dk.e-boks.com/2/")) {
      const device = post.eBoks.get(bearer);
      if (!device) return [401, {}];
      if (what.endsWith("POST mobile-api-dk.e-boks.com/2/user/mobileaccess/password/verify")) {
        return new URLSearchParams(sent).get("password") === PASSWORD ? ((post.verified = device), [200, {}]) : [403, {}];
      }
      if (request.method === "PUT" && pathname === "/2/user/current/device") {
        const { id, key } = JSON.parse(sent);
        if (post.verified !== device || id !== device) return [403, {}];
        post.devices[id] = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }).asymmetricKeyType;
        return [200, {}];
      }
      if (!post.devices[device]) return [403, {}];
      if (what === "GET mobile-api-dk.e-boks.com/2/user/profile") return [200, { name: "Erna Eksempel", identity: "010140-1234" }];
      if (what === "GET mobile-api-dk.e-boks.com/2/mail/folders") return [200, { folders: E_BOKS_FOLDERS }];
      if (what === "GET mobile-api-dk.e-boks.com/2/mail/shares") return [200, { shares: [] }];
    }
    return [404, {}];
  });

  /** The person logs in with MitID. Gives what is in the address that the browser is sent to. */
  const mitId = (address) => {
    const { origin, pathname, searchParams } = new URL(address);
    if (`${origin}${pathname}` !== "https://gateway.digitalpost.dk/auth/oauth/authorize") throw new Error("another address");
    const wanted = { code_challenge_method: "S256", idp: "nemloginEboksRealm", client_id: "e-boks-mobile", scope: "openid", response_type: "code" };
    for (const [name, value] of Object.entries(wanted)) if (searchParams.get(name) !== value) throw new Error(`wrong ${name}`);
    const code = `code-${(post.made += 1)}`;
    post.logins[code] = { challenge: searchParams.get("code_challenge"), redirect: searchParams.get("redirect_uri") };
    return { state: searchParams.get("state"), code };
  };

  const send = (address, init = {}) => {
    const { host, pathname, search, protocol } = new URL(address);
    if (protocol !== "https:") throw new Error("not https");
    return realFetch(`${url}${pathname}${search}`, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-real-host": host } });
  };
  return Object.assign(post, { url, close, mitId, fetch: send });
}
