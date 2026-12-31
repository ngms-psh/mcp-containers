// From digitalpost-mcp 49b05ae (packages/digitalpost/src: constants.ts, oauth.ts, eboks-auth.ts and
// eboks-device.ts), see ../LICENSE.digitalpost-mcp. What is sent to log in, renew and register.
//
// Ours differs in this: the secrets of the e-Boks app come from the settings and are not in this public
// repository, and the device has our name.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";

/** Both identify the official e-Boks app, and not a person. They are the same for everyone. */
export interface AppSecrets {
  digitalPost: string;
  eBoks: string;
}
export interface Prepared {
  url: string;
  method: "POST" | "PUT";
  headers: Record<string, string>;
  body: string;
}
export interface Device {
  id: string;
  /** PKCS#8 PEM. Never in an answer. */
  privateKey: string;
  activated: boolean;
}

const AUTHORIZE_URL = "https://gateway.digitalpost.dk/auth/oauth/authorize";
const TOKEN_URL = "https://digitalpost.dk/auth/oauth/token";
export const MAIL_API = "https://gateway.digitalpost.dk/apis/v1";
export const REDIRECT_URI = "eboksdk://ngdpoidc/callback";
const CLIENT_ID = "e-boks-mobile";
const IDP = "nemloginEboksRealm";
const E_BOKS_USER_TOKEN_URL = "https://digitalpostproxy.e-boks.dk/loginservice/v2/connect/usertoken";
const E_BOKS_TOKEN_URL = "https://oauth-dk.e-boks.com/1/connect/token";
export const E_BOKS_API = "https://mobile-api-dk.e-boks.com/2";
const E_BOKS_CLIENT_ID = "MobileApp-Short-Custom-id";
const DEVICE_NAME = "Morbot";

const FORM = "application/x-www-form-urlencoded";
const basic = (secrets: AppSecrets) => `Basic ${Buffer.from(`${CLIENT_ID}:${secrets.digitalPost}`).toString("base64")}`;

export function authorizeUrl(login: { state: string; nonce: string; challenge: string; deviceId: string }): string {
  const query = new URLSearchParams({
    idp: IDP,
    client_id: CLIENT_ID,
    response_type: "code",
    scope: "openid",
    state: login.state,
    code_challenge: login.challenge,
    code_challenge_method: "S256",
    response_mode: "query",
    nonce: login.nonce,
    redirect_uri: REDIRECT_URI,
    deviceName: DEVICE_NAME,
    deviceId: login.deviceId,
  });
  return `${AUTHORIZE_URL}?${query}`;
}

/** As the e-Boks app does it: everything is in the address, and the body is empty. */
export function codeRequest(code: string, verifier: string, secrets: AppSecrets): Prepared {
  const query = new URLSearchParams({
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
    client_id: CLIENT_ID,
    code,
    code_verifier: verifier,
  });
  return { url: `${TOKEN_URL}?${query}`, method: "POST", headers: { authorization: basic(secrets), accept: "application/json" }, body: "" };
}

export function refreshRequest(refreshToken: string, secrets: AppSecrets): Prepared {
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLIENT_ID });
  const headers = { authorization: basic(secrets), accept: "application/json", "content-type": FORM };
  return { url: TOKEN_URL, method: "POST", headers, body: `${body}` };
}

/** Without a body, but with Content-Length: 0. Otherwise e-Boks answers 411. */
export function userTokenRequest(accessToken: string): Prepared {
  return {
    url: E_BOKS_USER_TOKEN_URL,
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
      "content-type": "application/json-patch+json",
      "x-operation-id": "LoginService_UserToken",
    },
    body: "",
  };
}

export function eBoksTokenRequest(userToken: string, deviceId: string, secrets: AppSecrets): Prepared {
  const body = new URLSearchParams({
    usertoken: userToken,
    grant_type: "usertoken",
    scope: "mobileapi offline_access",
    client_id: E_BOKS_CLIENT_ID,
    client_secret: secrets.eBoks,
    deviceid: deviceId,
  });
  return { url: E_BOKS_TOKEN_URL, method: "POST", headers: { accept: "application/json", "content-type": FORM }, body: `${body}` };
}

export function passwordRequest(password: string, token: string): Prepared {
  return {
    url: `${E_BOKS_API}/user/mobileaccess/password/verify`,
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": FORM, accept: "application/json" },
    body: `${new URLSearchParams({ password })}`,
  };
}

export function deviceRequest(device: Device, token: string): Prepared {
  const key = createPublicKey(createPrivateKey(device.privateKey)).export({ type: "spki", format: "der" }).toString("base64");
  return {
    url: `${E_BOKS_API}/user/current/device`,
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ id: device.id, key, name: DEVICE_NAME, os: "linux" }),
  };
}

export function newDevice(): Device {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { id: randomUUID(), privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), activated: false };
}
