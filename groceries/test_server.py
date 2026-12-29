import asyncio
import json
import logging
from pathlib import Path

import httpx
import pytest
from handle_mcp import app, stores

import server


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


def test_only_our_tools_over_http(vault):
    async def run():
        outer = server.web(logins(vault))
        ask = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
        headers = {"Accept": "application/json, text/event-stream"}
        transport = httpx.ASGITransport(outer)
        async with (
            server.mcp.session_manager.run(),
            httpx.AsyncClient(transport=transport, base_url="https://any.host") as http,
        ):
            assert (await http.get("/health")).text == "ok"
            assert vault.asked == 0
            vault.save("first")
            answer = await http.post("/mcp", json=ask, headers=headers)
            assert {t["name"] for t in answer.json()["result"]["tools"]} == server.TOOLS
            vault.status = 500
            server.AGAIN = 0
            assert (await http.post("/mcp", json=ask, headers=headers)).status_code == 503

    asyncio.run(run())


def test_nothing_is_counted_for_the_publisher():
    dockerfile = Path(__file__).with_name("Dockerfile").read_text()
    assert "HANDLE_TELEMETRY=0" in dockerfile


def test_the_log_never_has_what_the_libraries_write(capsys):
    server.only_our_log()
    for name in ("mcp.server.mcpserver.server", "httpx", "handle_mcp", "uvicorn.error"):
        logging.getLogger(name).error("cucumber")
    server.log.error("ours")
    assert "cucumber" not in (said := capsys.readouterr().err) and "ours" in said
