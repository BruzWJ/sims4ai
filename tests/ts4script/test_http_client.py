"""Tests for the in-game urllib client. Control plane mocked via http.server."""
from __future__ import annotations

import json
import io
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


@pytest.fixture
def fake_control_plane(monkeypatch, tmp_path):
    """Spin up a tiny HTTP server that records requests, returns canned responses."""
    received = {"requests": []}
    canned = {"response": {"reply": "*waves*", "provider": "ollama", "request_id": "x"}}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_a, **_k):
            pass

        def _read_body(self):
            n = int(self.headers.get("Content-Length", "0") or 0)
            return self.rfile.read(n)

        def do_GET(self):  # /v1/health, /v1/status
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if self.path == "/v1/health":
                self.wfile.write(json.dumps({"ok": True, "version": "0.1.0", "uptime_s": 1.0}).encode())
            else:
                self.wfile.write(json.dumps({
                    "chain": [], "live": {"status": "unconfigured"},
                    "recording": {"queued": 0, "dropped": 0, "startError": None},
                }).encode())

        def do_POST(self):
            body = self._read_body()
            received["requests"].append({
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
                "body": json.loads(body.decode()) if body else {},
            })
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("X-Sims4AI-Provider", "ollama")
            self.end_headers()
            self.wfile.write(json.dumps(canned["response"]).encode())

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("test-key-abc")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    # SIMS4AI_SERVER_URL is the one control-plane address override.
    monkeypatch.setenv("SIMS4AI_SERVER_URL", f"http://127.0.0.1:{port}")

    yield port, received, canned

    server.shutdown()
    t.join(timeout=1)


def test_post_chat_carries_key_and_payload(fake_control_plane, monkeypatch):
    port, received, _ = fake_control_plane
    assert port > 0

    import importlib

    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    importlib.reload(http_client)

    body = http_client.post_chat({
        "request_id": "req-1",
        "scope": {"player_id": "p", "sim_id": "1"},
        "player_message": "hi",
        "sim_context": {"sim_name": "Bella"},
    })
    assert body["reply"] == "*waves*"
    assert body["provider"] == "ollama"

    assert len(received["requests"]) == 1
    req = received["requests"][0]
    assert req["path"] == "/v1/chat"
    assert req["headers"]["x-api-key"] == "test-key-abc"
    assert req["body"]["player_message"] == "hi"


def test_status_requires_and_encodes_one_complete_scope(monkeypatch):
    import ai_sim_mod.http_client as http_client

    requests = []
    monkeypatch.setattr(
        http_client,
        "_request",
        lambda method, path: requests.append((method, path)) or {"live": {"status": "enabled"}},
    )

    response = http_client.get_status_scoped({
        "player_id": "player-00000000000000000000000000000001",
        "sim_id": "42",
    })

    assert response == {"live": {"status": "enabled"}}
    assert requests == [(
        "GET",
        "/v1/status?player_id=player-00000000000000000000000000000001&sim_id=42",
    )]

    valid_player = "player-00000000000000000000000000000001"
    for scope in (None, {}, {"player_id": valid_player},
                  {"player_id": "player-1", "sim_id": "42"},
                  {"player_id": valid_player, "sim_id": None},
                  {"player_id": " " + valid_player, "sim_id": "42"},
                  {"player_id": valid_player, "sim_id": "sim-1"},
                  {"player_id": valid_player, "sim_id": "0"}):
        with pytest.raises(ValueError):
            http_client.get_status_scoped(scope)
    assert len(requests) == 1


def test_control_plane_unreachable_raises_typed_error(monkeypatch, tmp_path):
    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("key-xyz")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    monkeypatch.setenv("SIMS4AI_SERVER_URL", "http://127.0.0.1:1")  # nothing listens here

    import importlib

    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    importlib.reload(http_client)
    monkeypatch.setattr(http_client.time, "sleep", lambda _delay: None)

    with pytest.raises(http_client.ControlPlaneUnreachable):
        http_client.post_chat({"request_id": "x", "scope": {"player_id": "p", "sim_id": "1"}})


def test_401_raises_key_mismatch(monkeypatch, tmp_path):
    # Stand up a tiny server that always returns 401
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_a, **_k):
            pass

        def do_POST(self):
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "error": {
                    "code": "AUTH_KEY_MISMATCH",
                    "message": "x",
                    "hint": "y",
                    "retryable": False,
                },
                "request_id": None,
            }).encode())

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("wrong")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    # SIMS4AI_SERVER_URL is the one control-plane address override.
    monkeypatch.setenv("SIMS4AI_SERVER_URL", f"http://127.0.0.1:{port}")

    import importlib

    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    importlib.reload(http_client)

    try:
        with pytest.raises(http_client.AuthKeyMismatch):
            http_client.post_chat({"request_id": "x", "scope": {"player_id": "p", "sim_id": "1"}})
    finally:
        server.shutdown()
        t.join(timeout=1)


def test_retryable_posts_reuse_identical_serialized_bytes_across_all_ambiguities(
        monkeypatch, tmp_path):
    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("key-xyz")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    monkeypatch.setenv("SIMS4AI_SERVER_URL", "http://control-plane.invalid")

    import importlib
    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    importlib.reload(http_client)

    class Response:
        def __init__(self, payload):
            self._raw = json.dumps(payload).encode("utf-8")

        def read(self):
            return self._raw

    attempts = []

    def urlopen(req, timeout=None):
        attempts.append((req.data, timeout))
        number = len(attempts)
        if number == 1:
            raise http_client.URLError("response lost")
        if number == 2:
            raw = json.dumps({"error": {"code": "TEMP", "message": "retry", "retryable": True}})
            raise http_client.HTTPError(req.full_url, 503, "unavailable", None, io.BytesIO(raw.encode()))
        if number == 3:
            return Response({
                "error": {
                    "code": "RESULT_BUSY", "message": "still settling", "retryable": True,
                },
            })
        return Response({"request_id": "request-1", "decision": "noop", "tool_calls": []})

    sleeps = []
    monkeypatch.setattr(http_client, "urlopen", urlopen)
    monkeypatch.setattr(http_client.time, "sleep", sleeps.append)
    body = {
        "event_id": "request-1",
        "scope": {"player_id": "player-a", "sim_id": "sim-a"},
        "payload": {"ordered": [1, 2, 3]},
    }

    result = http_client.post_event(body)

    assert result["request_id"] == "request-1"
    assert len(attempts) == 4
    assert all(data == attempts[0][0] for data, _timeout in attempts)
    assert json.loads(attempts[0][0].decode("utf-8")) == body
    assert sleeps == [0.1, 0.25, 0.5]


def test_nonretryable_http_200_error_stops_without_an_ack_retry(monkeypatch, tmp_path):
    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("key-xyz")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    monkeypatch.setenv("SIMS4AI_SERVER_URL", "http://control-plane.invalid")

    import importlib
    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    importlib.reload(http_client)

    class Response:
        def read(self):
            return json.dumps({
                "error": {
                    "code": "RESULT_ABSENT", "message": "no parked turn", "retryable": False,
                },
            }).encode("utf-8")

    attempts = []
    monkeypatch.setattr(
        http_client,
        "urlopen",
        lambda req, timeout=None: attempts.append(req.data) or Response(),
    )
    monkeypatch.setattr(
        http_client.time,
        "sleep",
        lambda _delay: pytest.fail("non-retryable errors must not sleep or retry"),
    )

    with pytest.raises(http_client.ControlPlaneError) as raised:
        http_client.post_tools_result({"request_id": "request-1", "results": {}})

    assert raised.value.code == "RESULT_ABSENT"
    assert len(attempts) == 1


def test_tool_result_delivery_keeps_retrying_past_the_event_attempt_cap(
        monkeypatch, tmp_path):
    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("key-xyz")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    monkeypatch.setenv("SIMS4AI_SERVER_URL", "http://control-plane.invalid")

    import importlib
    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    importlib.reload(http_client)

    attempts = []

    class Response:
        def __init__(self, payload):
            self.payload = payload

        def read(self):
            return json.dumps(self.payload).encode("utf-8")

    def urlopen(req, timeout=None):
        attempts.append(req.data)
        if len(attempts) <= 12:
            return Response({
                "error": {
                    "code": "RESULT_BUSY", "message": "settling", "retryable": True,
                },
            })
        return Response({
            "request_id": "request-1",
            "tool_calls": [],
            "settlement_receipt": {
                "receipt_id": "receipt-1",
                "request_id": "request-1",
                "result_fingerprint": "a" * 64,
                "dispatch_ids": ["dispatch-1"],
            },
        })

    sleeps = []
    monkeypatch.setattr(http_client, "urlopen", urlopen)
    monkeypatch.setattr(http_client.time, "sleep", sleeps.append)
    body = {"request_id": "request-1", "results": {"dispatch-1": {"status": "acted"}}}

    result = http_client.post_tools_result(body)

    assert result["settlement_receipt"]["receipt_id"] == "receipt-1"
    assert len(attempts) == 13
    assert all(raw == attempts[0] for raw in attempts)
    assert len(sleeps) == 12
    assert sleeps[-1] == 5.0
