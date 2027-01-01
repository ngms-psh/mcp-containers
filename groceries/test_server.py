import asyncio
import json
import logging
import time
from pathlib import Path

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from handle_mcp import app, stores

import server

ENTRA = "https://login.microsoftonline.com/made-up-tenant"
OURS, THEIRS = (rsa.generate_private_key(public_exponent=65537, key_size=2048) for _ in range(2))
ASK = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}


class Entra:
    """Entra ID and its keys. The tenant and the identities are made up."""

    def __init__(self):
        self.keys, self.status, self.asked = {"k1": OURS}, 200, 0

    async def answer(self, request):
        assert str(request.url) == f"{ENTRA}/discovery/v2.0/keys"
        self.asked += 1
        await asyncio.sleep(0)  # others get a turn, as with a real answer
        public = [
            jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True) | {"kid": kid}
            for kid, key in self.keys.items()
        ]
        return httpx.Response(self.status, json={"keys": public})


def token(key=OURS, kid="k1", algorithm="RS256", **more):
    now = time.time()
    claims = {
        "iss": f"{ENTRA}/v2.0",
        "aud": "made-up-app",
        "tid": "made-up-tenant",
        "oid": "made-up-server",
        "nbf": now - 10,
        "exp": now + 3600,
    }
    return jwt.encode(
        {k: v for k, v in (claims | more).items() if v is not None},
        key,
        algorithm,
        {"kid": kid} if kid else None,
    )


def access(entra):
    client = httpx.AsyncClient(transport=httpx.MockTransport(entra.answer))
    return server.Access(
        client, tenant="made-up-tenant", audience="made-up-app", caller="made-up-server"
    )


def statuses(entra, *tokens, between=lambda number: None):
    """What the server answers to a call with each token."""

    async def run():
        answers = []
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(server.web(logins(Vault()), access(entra))),
            base_url="https://any.host",
        ) as http:
            for number, value in enumerate(tokens):
                between(number)
                headers = {"Authorization": f"Bearer {value}"} if value is not None else {}
                answers.append((await http.post("/mcp", json=ASK, headers=headers)).status_code)
        return answers

    return asyncio.run(run())


class Vault:
    """The key vault and the identity. The login is made up."""

    def __init__(self):
        self.value, self.status, self.asked = "", 200, 0

    def answer(self, request):
        if request.url.path == "/token":
            assert request.headers["X-IDENTITY-HEADER"] == "h"
            return httpx.Response(200, json={"access_token": "t", "expires_on": "9999999999"})
        assert request.url.path == "/secrets/bilkatogo"
        assert request.headers["Authorization"] == "Bearer t"
        self.asked += 1
        return httpx.Response(self.status, json={"value": self.value})

    def save(self, password):
        self.value = json.dumps({"email": "a@example.com", "password": password})


@pytest.fixture
def vault(monkeypatch):
    for name in ("EMAIL", "PASSWORD"):
        monkeypatch.setenv(f"HANDLE_BILKATOGO_{name}", "")
    monkeypatch.setenv("IDENTITY_ENDPOINT", "http://identity/token")
    monkeypatch.setenv("IDENTITY_HEADER", "h")
    monkeypatch.setattr(server, "VAULT", "https://vault")
    monkeypatch.setattr(server, "STORES", ["bilkatogo"])
    app._instances.clear()
    return Vault()


def logins(vault):
    return server.Logins(httpx.AsyncClient(transport=httpx.MockTransport(vault.answer)))


def test_a_new_password_is_used_and_the_old_session_is_forgotten(vault, monkeypatch):
    async def run():
        one = logins(vault)
        vault.save("first")
        await one.refresh()
        assert stores.load_login("bilkatogo")["password"] == "first"
        app._instances["bilkatogo"] = "logged in"
        await one.refresh()
        assert vault.asked == 1 and app._instances
        vault.save("second")
        monkeypatch.setattr(server, "AGAIN", 0)
        await one.refresh()
        assert stores.load_login("bilkatogo")["password"] == "second" and not app._instances

    asyncio.run(run())


@pytest.mark.parametrize("gone", ["missing", "deleted"])
def test_without_a_login_there_is_none(vault, gone):
    vault.status, vault.value = (404, "") if gone == "missing" else (200, "slettet")
    asyncio.run(logins(vault).refresh())
    assert not stores.has_login("bilkatogo")


def test_only_our_tools_over_http(vault, caplog):
    async def run():
        outer = server.web(logins(vault), access(Entra()))
        headers = {
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {token()}",
        }
        transport = httpx.ASGITransport(outer)
        async with (
            server.mcp.session_manager.run(),
            httpx.AsyncClient(transport=transport, base_url="https://any.host") as http,
        ):
            assert (await http.get("/health")).text == "ok"
            assert vault.asked == 0
            vault.save("first")
            headers["X-Correlation-Id"] = "bcdfghjkmn"
            caplog.set_level("INFO", "groceries")
            answer = await http.post("/mcp", json=ASK, headers=headers)
            line = json.loads(caplog.messages[-1])
            assert (line["status"], line["correlation_id"]) == (200, "bcdfghjkmn")
            assert {t["name"] for t in answer.json()["result"]["tools"]} == server.TOOLS
            vault.status = 500
            server.AGAIN = 0
            assert (await http.post("/mcp", json=ASK, headers=headers)).status_code == 503

    asyncio.run(run())


def test_a_call_without_a_token_is_refused_before_the_login_is_read(vault):
    async def run():
        outer = server.web(logins(vault), access(Entra()))
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(outer), base_url="https://any.host"
        ) as http:
            return (await http.post("/mcp", json=ASK)).status_code, (
                await http.get("/anything")
            ).status_code

    assert asyncio.run(run()) == (401, 401)
    assert vault.asked == 0


def test_only_a_token_from_entra_id_for_this_app_gets_in(vault):
    now, good = time.time(), token()
    head, claims, signature = good.split(".")
    public = OURS.public_key().public_numbers().n.to_bytes(256)
    wrong = {
        "another issuer": token(iss=f"{ENTRA}/v1.0"),
        "another app": token(aud="another-app"),
        "a list of apps": token(aud=["made-up-app"]),
        "another tenant": token(tid="another"),
        "too old": token(exp=now - 70),
        "no end": token(exp=None),
        "not yet": token(nbf=now + 70),
        "no start": token(nbf=None),
        "another key": token(THEIRS),
        "an unknown key": token(THEIRS, kid="k2"),
        "no key ID": token(kid=None),
        "not signed": token(None, algorithm="none"),
        "another algorithm": token(public, algorithm="HS256"),
        "changed": f"{head}.{claims[:-4]}AAAA.{signature}",
        "no token": "x",
        "empty": "",
    }
    answers = statuses(Entra(), *wrong.values())
    assert dict(zip(wrong, answers, strict=True)) == dict.fromkeys(wrong, 401)


def test_only_our_server_may_use_the_tools(vault):
    entra = Entra()
    assert (
        statuses(entra, token(oid="another"), token(oid=None), token(oid="made-up-server "))
        == [403] * 3
    )
    assert entra.asked == 1


def test_calls_at_the_same_time_read_the_keys_once():
    entra = Entra()

    async def run():
        one = access(entra)
        return await asyncio.gather(*(one.check(f"Bearer {token()}") for _ in range(5)))

    assert asyncio.run(run()) == [200] * 5
    assert entra.asked == 1


def test_new_keys_are_found_but_unknown_ones_dont_ask_entra_id_all_the_time(vault, monkeypatch):
    entra = Entra()

    def between(number):
        if number == 1:
            entra.keys["k2"] = THEIRS
        if number == 2:
            monkeypatch.setattr(server, "KEYS_AGAIN", 0)

    new = token(THEIRS, kid="k2", oid="another")  # 403 shows that the token itself is good
    assert statuses(entra, token(oid="another"), new, new, between=between) == [403, 401, 403]
    assert entra.asked == 2


def test_nobody_gets_in_when_the_keys_cant_be_read_or_nothing_is_set(vault, monkeypatch):
    entra = Entra()
    entra.status = 500
    assert statuses(entra, token()) == [503]
    with pytest.raises(ValueError):
        server.Access(
            httpx.AsyncClient(), tenant="made-up-tenant", audience="", caller="made-up-server"
        )


def test_nothing_is_counted_for_the_publisher():
    dockerfile = Path(__file__).with_name("Dockerfile").read_text()
    assert "HANDLE_TELEMETRY=0" in dockerfile


def test_the_log_never_has_what_the_libraries_write(capsys):
    server.only_our_log()
    for name in ("mcp.server.mcpserver.server", "httpx", "handle_mcp", "uvicorn.error"):
        logging.getLogger(name).error("cucumber")
    server.log.error("ours")
    assert "cucumber" not in (said := capsys.readouterr().err) and "ours" in said
