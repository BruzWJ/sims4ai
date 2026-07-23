"""Tests for the in-game urllib client. Control plane mocked via http.server."""
from __future__ import annotations

import io
import json
import threading
from http.client import IncompleteRead
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import HTTPError

import pytest


class _Response:
    def __init__(self, payload=None, failure=None):
        self.payload = payload
        self.failure = failure

    def read(self):
        if self.failure == "incomplete":
            raise IncompleteRead(b'{"request_id":', 30)
        if self.failure == "unicode":
            return b"\xff"
        if self.failure == "json":
            return b"{"
        return json.dumps(self.payload).encode("utf-8")


@pytest.fixture
def fake_control_plane(monkeypatch, tmp_path):
    """Spin up a tiny HTTP server that records requests, returns canned responses."""
    received = {"requests": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_a, **_k):
            pass

        def _read_body(self):
            n = int(self.headers.get("Content-Length", "0") or 0)
            return self.rfile.read(n)

        def do_POST(self):
            body = self._read_body()
            received["requests"].append({
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
                "body": json.loads(body.decode()) if body else {},
            })
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"request_id": "x"}).encode())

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

    yield received

    server.shutdown()
    t.join(timeout=1)


@pytest.fixture
def offline_client(monkeypatch, tmp_path):
    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("key-xyz")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    monkeypatch.setenv("SIMS4AI_SERVER_URL", "http://127.0.0.1:1")
    import importlib

    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    return importlib.reload(http_client)


def test_public_post_routes_carry_the_key_and_exact_frozen_payload(fake_control_plane):
    import importlib

    import ai_sim_mod.config as cfg_mod
    import ai_sim_mod.http_client as http_client
    importlib.reload(cfg_mod)
    importlib.reload(http_client)

    payload = {
        "request_id": "req-1",
        "control_epoch": 7,
        "player_message": "hi",
    }
    routes = (
        ("post_chat", "/v1/chat"),
        ("post_household", "/v1/household"),
        ("post_event", "/v1/events"),
        ("post_tools_result", "/v1/tools/result"),
    )
    for sender, _path in routes:
        argument = http_client.freeze_body(payload) if sender == "post_tools_result" else payload
        assert getattr(http_client, sender)(argument)["request_id"] == "x"

    assert [req["path"] for req in fake_control_plane["requests"]] == [
        path for _sender, path in routes
    ]
    assert all(
        req["headers"]["x-api-key"] == "test-key-abc"
        and req["body"] == payload
        for req in fake_control_plane["requests"]
    )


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


def test_401_raises_key_mismatch(monkeypatch, offline_client):
    http_client = offline_client
    error = {
        "error": {
            "code": "AUTH_KEY_MISMATCH", "message": "x",
            "hint": "y", "retryable": False,
        },
    }
    monkeypatch.setattr(
        http_client,
        "urlopen",
        lambda req, timeout=None: (_ for _ in ()).throw(
            HTTPError(req.full_url, 401, "unauthorized", None, io.BytesIO(
                json.dumps(error).encode("utf-8"),
            )),
        ),
    )

    with pytest.raises(http_client.AuthKeyMismatchError):
        http_client.post_chat({"request_id": "x"})


def test_retryable_posts_reuse_identical_serialized_bytes_across_all_ambiguities(
        monkeypatch, offline_client):
    http_client = offline_client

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
            return _Response({
                "error": {
                    "code": "RESULT_BUSY", "message": "still settling", "retryable": True,
                },
            })
        return _Response({"request_id": "request-1", "decision": "noop", "tool_calls": []})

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


@pytest.mark.parametrize(("sender", "failure", "expected_attempts"), [
    ("post_event", "incomplete", 2),
    ("post_tools_result", "unicode", 1),
    ("health", "json", 1),
])
def test_decode_ambiguity_obeys_each_endpoint_retry_policy(
        monkeypatch, offline_client, sender, expected_attempts, failure):
    http_client = offline_client
    attempts = []

    def urlopen(req, timeout=None):
        attempts.append(req)
        if len(attempts) == 1:
            return _Response(failure=failure)
        return _Response({
            "request_id": "request-1", "decision": "noop", "tool_calls": [],
        })

    sleeps = []
    monkeypatch.setattr(http_client, "urlopen", urlopen)
    monkeypatch.setattr(http_client.time, "sleep", sleeps.append)
    body = {"request_id": "request-1", "payload": {"ordered": [1, 2, 3]}}
    frozen = http_client.freeze_body(body)
    if sender == "post_event":
        assert http_client.post_event(body)["request_id"] == "request-1"
        assert sleeps == [0.1]
    else:
        with pytest.raises(http_client.ControlPlaneUnreachableError) as raised:
            if sender == "post_tools_result":
                http_client.post_tools_result(frozen)
            else:
                http_client._request("GET", "/v1/health")
        assert raised.value.retryable is True
        assert sleeps == []

    assert len(attempts) == expected_attempts
    if sender != "health":
        assert all(req.data == frozen for req in attempts)


@pytest.mark.parametrize("sender", ("post_event", "post_chat"))
def test_event_and_chat_retries_share_one_total_deadline(
        monkeypatch, offline_client, sender):
    http_client = offline_client

    clock = [100.0]
    timeouts = []

    def urlopen(_req, timeout=None):
        timeouts.append(timeout)
        clock[0] += min(timeout, 9.0)
        raise http_client.URLError("blackholed")

    def sleep(delay):
        clock[0] += delay

    monkeypatch.setattr(http_client.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(http_client.time, "sleep", sleep)
    monkeypatch.setattr(http_client, "urlopen", urlopen)

    with pytest.raises(http_client.ControlPlaneUnreachableError):
        getattr(http_client, sender)({"request_id": "request-1"})

    assert clock[0] - 100.0 == pytest.approx(25.0)
    assert timeouts == pytest.approx([25.0, 15.9, 6.65])


@pytest.mark.parametrize(("code", "retryable"), [
    ("RESULT_ABSENT", False),
    ("RESULT_BUSY", True),
])
def test_tool_result_attempt_preserves_error_classification_without_retrying(
        monkeypatch, offline_client, code, retryable):
    http_client = offline_client
    attempts = []

    def urlopen(req, timeout=None):
        attempts.append((req.data, timeout))
        return _Response({
            "error": {
                "code": code, "message": "not acknowledged", "retryable": retryable,
            },
        })

    sleeps = []
    monkeypatch.setattr(http_client, "urlopen", urlopen)
    monkeypatch.setattr(http_client.time, "sleep", sleeps.append)
    frozen = http_client.freeze_body({
        "request_id": "request-1",
        "results": {"dispatch-1": {"status": "acted"}},
    })

    with pytest.raises(http_client.ControlPlaneError) as raised:
        http_client.post_tools_result(frozen)

    assert raised.value.code == code
    assert raised.value.retryable is retryable
    assert attempts == [(frozen, 25)]
    assert sleeps == []
