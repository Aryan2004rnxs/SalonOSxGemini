"""app/main.py's /api/ai/live-ws — the handshake, and only the handshake.

Reference: app/live.py's module docstring (why the audio path moved into this service).

WHY THIS FILE EXISTS SEPARATELY FROM test_live.py
--------------------------------------------------------------------------------------------
test_live.py exercises the session against a fake transport. What it cannot reach is the part
that is specific to being a WebSocket, and that part contains two things which fail SILENTLY and
completely:

  1. THE SUBPROTOCOL ECHO. A browser fails the connection outright if the server accepts with a
     subprotocol it did not offer — and also if the server names none while the client offered
     some. There is no error event with a reason; the socket simply never opens. Nothing else in
     the stack checks this, and it is one word.

  2. THE ORIGIN CHECK. CORSMiddleware does not run for WebSocket handshakes, so the ordinary CORS
     configuration provides NOTHING here. Any page on any domain can open this socket. If the
     hand-written check is ever deleted as redundant, no test outside this file notices.

Driven directly as an ASGI app rather than through TestClient, because the accept MESSAGE is the
assertion in (1) and TestClient consumes it.

Run: python -m pytest gemini-orchestrator/tests/test_live_route.py -q
"""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import AuthContext, AuthError  # noqa: E402
from app.main import _WS_PROTOCOL, ALLOWED_ORIGINS, app  # noqa: E402

_GOOD_ORIGIN = "https://hub.hivance.app"
assert _GOOD_ORIGIN in ALLOWED_ORIGINS, "the fixture origin must be one the service allows"


def _auth(role="OWNER"):
    return AuthContext(
        token="tok", user_id="u1", org_id="o1", branch_id="b1", role=role, plan_code="FULL"
    )


class _Driver:
    """A minimal ASGI client: frames in, messages out."""

    def __init__(self, incoming):
        self._incoming = [{"type": "websocket.connect"}, *incoming]
        self.sent: list[dict] = []

    async def receive(self):
        if self._incoming:
            return self._incoming.pop(0)
        return {"type": "websocket.disconnect", "code": 1005}

    async def send(self, message):
        self.sent.append(message)

    # Readers
    def accept(self):
        return next((m for m in self.sent if m["type"] == "websocket.accept"), None)

    def closes(self):
        return [m for m in self.sent if m["type"] == "websocket.close"]

    def frames(self):
        import json

        out = []
        for m in self.sent:
            if m["type"] == "websocket.send" and m.get("text"):
                out.append(json.loads(m["text"]))
        return out


def _drive(*, origin=_GOOD_ORIGIN, subprotocols=None, query=b"", incoming=()):
    headers = [(b"host", b"testserver")]
    if origin is not None:
        headers.append((b"origin", origin.encode()))
    scope = {
        "type": "websocket",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "scheme": "ws",
        "path": "/api/ai/live-ws",
        "raw_path": b"/api/ai/live-ws",
        "query_string": query,
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 51234),
        "server": ("testserver", 80),
        "subprotocols": list(subprotocols if subprotocols is not None else [_WS_PROTOCOL]),
        "state": {},
    }
    driver = _Driver(list(incoming))
    asyncio.run(app(scope, driver.receive, driver.send))
    return driver


@pytest.fixture
def session_stub(monkeypatch):
    """Replaces run_live_session, so these tests are about the handshake and nothing else."""
    seen: dict = {}

    async def _stub(auth, transport):
        seen["auth"] = auth
        await transport.send_json({"type": "ready", "stub": True})

    monkeypatch.setattr("app.main.run_live_session", _stub)
    return seen


@pytest.fixture
def owner(monkeypatch):
    captured: dict = {}

    def _verify(authorization):
        captured["authorization"] = authorization
        if not authorization or "valid" not in authorization:
            raise AuthError("Your session has expired. Please sign in again.")
        return _auth()

    monkeypatch.setattr("app.main.verify_supabase_jwt", _verify)
    return captured


# ── The two things that fail silently ───────────────────────────────────────────────────────


def test_the_server_echoes_back_exactly_the_subprotocol_it_was_offered(owner, session_stub):
    """One word, and getting it wrong means the socket never opens with no error to read.

    A browser rejects an accepted subprotocol it did not offer, and also rejects an accept that
    names none when it offered some. Both present to the user as "the mic does nothing".
    """
    driver = _drive(subprotocols=[_WS_PROTOCOL, "jwt.valid-token"])

    accept = driver.accept()
    assert accept is not None, "the socket was never accepted"
    assert accept["subprotocol"] == _WS_PROTOCOL == "hivance.v1"


def test_a_cross_origin_handshake_is_refused_before_it_is_accepted(owner, session_stub):
    """CORSMiddleware does not run for WebSockets, so this hand-written check is the only one.

    The same-origin policy does not apply to WebSocket handshakes: any page anywhere can open this
    socket and attach whatever its script says. The JWT is still the gate — this is what keeps a
    leaked one from being usable from an attacker's own page.
    """
    driver = _drive(origin="https://evil.example", subprotocols=[_WS_PROTOCOL, "jwt.valid-token"])

    assert driver.accept() is None
    assert [c["code"] for c in driver.closes()] == [1008]
    # No protocol surface at all: not even a reason, because there is no user to write one for.
    assert driver.frames() == []


def test_a_missing_origin_is_allowed_because_it_is_not_a_browser(owner, session_stub):
    """curl, tests, and a native shell later. Not the threat model the check addresses, and
    refusing them would make this endpoint untestable from anything but a page."""
    driver = _drive(origin=None, subprotocols=[_WS_PROTOCOL, "jwt.valid-token"])

    assert driver.accept() is not None
    assert session_stub["auth"].user_id == "u1"


# ── Where the token comes from ──────────────────────────────────────────────────────────────


def test_the_jwt_travels_in_the_subprotocol_and_is_handed_over_as_a_bearer(owner, session_stub):
    """A browser's WebSocket constructor cannot set headers, so Sec-WebSocket-Protocol is the only
    client-controlled one available — and unlike a query string it is not written into access logs
    by every proxy on the way."""
    _drive(subprotocols=[_WS_PROTOCOL, "jwt.valid-token"])

    assert owner["authorization"] == "Bearer valid-token"


def test_a_token_in_the_query_string_is_not_honoured(owner, session_stub):
    """Belt and braces on the reason above: if the query string ever became an accepted fallback,
    every access log between the phone and Cloud Run would hold a live salon credential."""
    driver = _drive(query=b"token=valid-token", subprotocols=[_WS_PROTOCOL])

    assert owner["authorization"] is None
    assert driver.frames()[0]["reason"] == "not_authenticated"
    assert "auth" not in session_stub


# ── Refusals reach the user as text, on an accepted socket ───────────────────────────────────


def test_an_expired_session_is_a_readable_frame_not_an_opaque_failure(owner, session_stub):
    """Deliberately NOT a pre-accept rejection.

    A rejected handshake reaches the browser as a connection failure with no body, so "sign in
    again" and "voice is switched off" would be indistinguishable at the microphone — which is
    exactly the ambiguity that made the original fault take a week to place. Accepting first costs
    nothing: nothing privileged crosses the socket before the token is verified.
    """
    driver = _drive(subprotocols=[_WS_PROTOCOL, "jwt.expired"])

    assert driver.accept() is not None
    frame = driver.frames()[0]
    assert frame["reason"] == "not_authenticated"
    assert "sign in again" in frame["message"]
    # A normal close, so the client's own handler runs rather than its error path.
    assert [c["code"] for c in driver.closes()] == [1000]
    assert "auth" not in session_stub


def test_staff_are_refused_at_the_socket_as_well_as_in_live_py(monkeypatch, session_stub):
    """Two gates on purpose. This one keeps a stylist's socket from ever reaching the session, and
    live.admit_session refuses again in case anything else ever opens one."""
    monkeypatch.setattr("app.main.verify_supabase_jwt", lambda _a: _auth(role="STAFF"))
    driver = _drive(subprotocols=[_WS_PROTOCOL, "jwt.valid-token"])

    frame = driver.frames()[0]
    assert frame["reason"] == "not_permitted"
    assert "My pay" in frame["message"]
    assert "auth" not in session_stub


# ── What was removed ────────────────────────────────────────────────────────────────────────


def test_the_endpoints_the_proxy_replaced_are_gone():
    """`/api/ai/tool` ran a named tool for whoever asked, and `/api/ai/live-token` handed out a
    Google credential. Both were necessary when the browser drove the session and both are now
    reachable attack surface for no feature. Tools run in-process inside the session instead.
    """
    paths = {getattr(route, "path", "") for route in app.routes}

    assert "/api/ai/live-ws" in paths
    assert "/api/ai/tool" not in paths
    assert "/api/ai/live-token" not in paths
    # Kept for rollout only: a service-worker-cached bundle can still try to return a slot.
    assert "/api/ai/live-session/release" in paths


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
