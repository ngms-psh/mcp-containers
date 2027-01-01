"""handle-mcp over HTTP, with the store's login from a key vault.

Entra ID in front of the app decides who gets in, and Access asks the same again, so a mistake in
one of them is not enough. Only the tools in TOOLS exist here. None of them can order or pay.
"""

import asyncio
import json
import logging
import os
import re
import time

import httpx
import jwt
import uvicorn
from handle_mcp import app
from handle_mcp.server import mcp
from mcp.server.transport_security import TransportSecuritySettings
from starlette.requests import Request
from starlette.responses import PlainTextResponse

TOOLS = {"search_products", "get_cart", "set_cart_quantities", "get_orders", "get_order"}
VAULT = os.environ.get("VAULT_URL", "").rstrip("/")
STORES = [s for s in os.environ.get("HANDLE_STORES", "").split(",") if s]
AGAIN = 60  # seconds before a login is read again, so a new password works right away
KEYS_LAST = 24 * 3600  # seconds
KEYS_AGAIN = 60  # seconds before an unknown key asks Entra ID again

log = logging.getLogger("groceries")


class Access:
    """Who may call: only the identity with the object ID `caller`."""

    def __init__(
        self, client: httpx.AsyncClient, *, tenant: str, audience: str, caller: str
    ) -> None:
        if not (tenant and audience and caller):
            raise ValueError("TENANT_ID, CLIENT_ID and CALLER are needed")
        self._client, self._tenant, self._audience, self._caller = client, tenant, audience, caller
        self._authority = f"https://login.microsoftonline.com/{tenant}"
        self._keys: dict[str, jwt.PyJWK] = {}
        self._read = float("-inf")
        self._lock = asyncio.Lock()

    async def check(self, authorization: str) -> int:
        """200, 401 for a token that is not valid, or 403 for one that belongs to someone else."""
        kind, _, token = authorization.partition(" ")
        if kind != "Bearer":
            return 401
        try:
            key = await self._key(jwt.get_unverified_header(token).get("kid"))
            if key is None:
                return 401
            claims = jwt.decode(
                token,
                key,
                algorithms=["RS256"],
                audience=self._audience,
                issuer=f"{self._authority}/v2.0",
                leeway=60,
                options={"require": ["exp", "nbf"], "strict_aud": True},
            )
        except jwt.InvalidTokenError:
            return 401
        if claims.get("tid") != self._tenant:
            return 401
        return 200 if claims.get("oid") == self._caller else 403

    async def _key(self, kid: str | None) -> jwt.PyJWK | None:
        async with self._lock:
            age = time.monotonic() - self._read
            if age > KEYS_LAST or kid not in self._keys and age > KEYS_AGAIN:
                answer = await self._client.get(f"{self._authority}/discovery/v2.0/keys")
                answer.raise_for_status()
                found = jwt.PyJWKSet.from_dict(answer.json()).keys
                self._keys = {key.key_id: key for key in found if key.key_id}
                self._read = time.monotonic()
        return self._keys.get(kid)


class Logins:
    """The logins, which handle-mcp reads from the environment of this process."""

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client, self._read, self._token, self._until = client, 0.0, "", 0.0

    async def refresh(self) -> None:
        if not VAULT or self._read and time.monotonic() - self._read < AGAIN:
            return
        for store in STORES:
            login = await self._secret(store)
            names = [f"HANDLE_{store.upper()}_{part}" for part in ("EMAIL", "PASSWORD")]
            if login != [os.environ.get(name, "") for name in names]:
                os.environ.update(zip(names, login, strict=True))
                app._instances.pop(store, None)  # it is still logged in with the old one
        self._read = time.monotonic()

    async def _secret(self, store: str) -> list[str]:
        """Empty when there is no login. Saved as JSON, so both parts change at the same time."""
        answer = await self._client.get(
            f"{VAULT}/secrets/{store}",
            params={"api-version": "7.4"},
            headers={"Authorization": f"Bearer {await self._access()}"},
        )
        if answer.status_code == 404:
            return ["", ""]
        answer.raise_for_status()
        try:
            login = json.loads(answer.json()["value"])
            return [str(login["email"]), str(login["password"])]
        except (ValueError, KeyError, TypeError):  # the login has been deleted
            return ["", ""]

    async def _access(self) -> str:
        if time.time() > self._until - 300:
            answer = await self._client.get(
                os.environ["IDENTITY_ENDPOINT"],
                params={"resource": "https://vault.azure.net", "api-version": "2019-08-01"},
                headers={"X-IDENTITY-HEADER": os.environ["IDENTITY_HEADER"]},
            )
            answer.raise_for_status()
            data = answer.json()
            self._token, self._until = data["access_token"], float(data["expires_on"])
        return self._token


def correlation_id(request: Request) -> str | None:
    """The random ID of the phone call that the caller is in, so that one search finds all that was
    logged about it."""
    given = request.headers.get("X-Correlation-Id", "")
    return given if re.fullmatch("[a-z]{10}", given) else None


def web(logins: Logins, access: Access):
    """The web app. Every request stands alone, so the container may be turned off at any time."""
    for tool in [t.name for t in mcp._tool_manager.list_tools()]:
        if tool not in TOOLS:
            mcp.remove_tool(tool)

    @mcp.custom_route("/health", methods=["GET"])
    async def health(_: Request) -> PlainTextResponse:
        return PlainTextResponse("ok")

    inner = mcp.streamable_http_app(
        json_response=True,
        stateless_http=True,
        # Protects a server on a person's own computer. This one checks who calls.
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )

    async def outer(scope, receive, send):
        if scope["type"] != "http" or scope["path"] == "/health":
            await inner(scope, receive, send)
            return
        began, status = time.monotonic(), 0

        async def answer(message):
            nonlocal status
            status = message.get("status", status)
            await send(message)

        try:
            await let_in(scope, receive, answer)
        finally:
            line = {"call": scope["path"], "status": status}
            line["ms"] = round((time.monotonic() - began) * 1000)
            line["correlation_id"] = correlation_id(Request(scope))
            log.info(json.dumps(line))

    async def let_in(scope, receive, send):
        try:
            status = await access.check(Request(scope).headers.get("Authorization", ""))
        except (httpx.HTTPError, jwt.PyJWTError, ValueError) as exc:
            log.error("The keys of Entra ID could not be read: %s", type(exc).__name__)
            status = 503
        if status != 200:
            await PlainTextResponse("", status)(scope, receive, send)
            return
        if scope["path"] == "/mcp":
            try:
                await logins.refresh()
            except (httpx.HTTPError, KeyError, ValueError) as exc:
                log.error("The login could not be read: %s", type(exc).__name__)
                await PlainTextResponse("", 503)(scope, receive, send)
                return
        await inner(scope, receive, send)

    return outer


def only_our_log() -> None:
    """The libraries write what is searched for, addresses and the store's own text."""
    handler = logging.StreamHandler()
    handler.addFilter(logging.Filter(log.name))
    # Only the message, so a line of JSON is one.
    logging.basicConfig(level=logging.INFO, handlers=[handler], force=True, format="%(message)s")


def main() -> None:
    only_our_log()
    client = httpx.AsyncClient(timeout=10)
    access = Access(
        client,
        tenant=os.environ.get("TENANT_ID", ""),
        audience=os.environ.get("CLIENT_ID", ""),
        caller=os.environ.get("CALLER", ""),
    )
    log.info("Ready")
    uvicorn.run(
        web(Logins(client), access),
        host="0.0.0.0",
        port=8080,
        log_config=None,
        access_log=False,
    )


if __name__ == "__main__":
    main()
