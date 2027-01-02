import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import { after, before, beforeEach, mock, test } from "node:test";

import { entra } from "./access.mjs";

const TENANT = "made-up-tenant";
const AUDIENCE = "made-up-container";
const WEB = "made-up-web-app";
const NOW = 1_800_000_000_000;
const ours = generateKeyPairSync("rsa", { modulusLength: 2048 });
const theirs = generateKeyPairSync("rsa", { modulusLength: 2048 });

let server, authority, published, asked, down; // prettier-ignore
before(async () => {
  server = http.createServer((request, response) => {
    asked.push(request.url);
    response.writeHead(down ? 500 : 200).end(JSON.stringify({ keys: published }));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  authority = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  published = [{ ...ours.publicKey.export({ format: "jwk" }), kid: "k1" }];
  [asked, down] = [[], false];
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: NOW });
});

const pack = (data) => Buffer.from(JSON.stringify(data)).toString("base64url");
const claims = (more) => ({
  iss: `${authority}/${TENANT}/v2.0`, aud: AUDIENCE, tid: TENANT, oid: WEB, nbf: NOW / 1e3 - 10, exp: NOW / 1e3 + 3600, ...more,
}); // prettier-ignore
function token(more = {}, { key = ours.privateKey, head = {} } = {}) {
  const text = `${pack({ alg: "RS256", kid: "k1", ...head })}.${pack(claims(more))}`;
  return `${text}.${sign("RSA-SHA256", Buffer.from(text), key).toString("base64url")}`;
}
const door = (callers = { [WEB]: ["login"] }) => entra({ tenant: TENANT, audience: AUDIENCE, callers, authority });
const asks = (may, value, what = "login") => may({ headers: { authorization: value && `Bearer ${value}` } }, what);

test("an identity may do what it is listed for, and nothing else", async () => {
  const may = door();
  assert.equal(await asks(may, token()), 200);
  assert.equal(await asks(may, token(), "check"), 403);
  for (const oid of ["another-identity", "constructor", undefined]) assert.equal(await asks(may, token({ oid })), 403);
  assert.deepEqual(asked, [`/${TENANT}/discovery/v2.0/keys`]);
});

test("a token for someone else, from someone else or from another time is refused", async () => {
  const may = door();
  for (const wrong of [
    { iss: `${authority}/another/v2.0` },
    { aud: "another-container" },
    { aud: [AUDIENCE] },
    { tid: "another" },
    { exp: NOW / 1e3 - 61 },
    { exp: undefined },
    { nbf: NOW / 1e3 + 61 },
    { nbf: undefined },
  ]) {
    assert.equal(await asks(may, token(wrong)), 401, JSON.stringify(wrong));
  }
});

test("a token that Entra ID did not sign is refused", async () => {
  const may = door();
  const good = token();
  const [head, , signature] = good.split(".");
  const none = `${pack({ alg: "none", kid: "k1" })}.${pack(claims())}`;
  // The public key must not work as the secret of another algorithm.
  const mixed = `${pack({ alg: "HS256", kid: "k1" })}.${pack(claims())}`;
  const secret = ours.publicKey.export({ type: "spki", format: "pem" });
  for (const wrong of [
    undefined,
    "x",
    "a.b.c",
    `${good}.x`,
    token({}, { key: theirs.privateKey }),
    token({}, { head: { kid: "k2" } }),
    token({}, { head: { kid: undefined } }),
    `${head}.${pack(claims({ oid: WEB, more: 1 }))}.${signature}`,
    `${none}.`,
    `${none}.${signature}`,
    `${mixed}.${createHmac("sha256", secret).update(mixed).digest("base64url")}`,
  ]) {
    assert.equal(await asks(may, wrong), 401, wrong);
  }
});

test("new keys are found, but unknown ones don't ask Entra ID all the time", async () => {
  const may = door();
  assert.equal(await asks(may, token()), 200);
  const next = token({}, { key: theirs.privateKey, head: { kid: "k2" } });
  published.push({ ...theirs.publicKey.export({ format: "jwk" }), kid: "k2" });
  assert.equal(await asks(may, next), 401);
  assert.equal(asked.length, 1);
  mock.timers.tick(61_000);
  assert.equal(await asks(may, next), 200);
  assert.equal(asked.length, 2);
});

test("the keys are fetched while the program starts, and again if that failed", async () => {
  down = true;
  const may = door();
  for (let i = 0; i < 200 && !asked.length; i++) await new Promise((again) => setTimeout(again, 5));
  down = false;
  assert.equal(await asks(may, token()), 200);
  assert.equal(await asks(may, token()), 200);
  assert.equal(asked.length, 2);
});

test("nobody gets in when the keys can't be read, or nothing is set", async () => {
  down = true;
  await assert.rejects(asks(door(), token()));
  assert.throws(() => door({}));
  assert.throws(() => entra({ tenant: TENANT, callers: { [WEB]: ["login"] } }));
});
