"""End-to-end fake-game test. Stubs sims4.commands and the chat_ui side-effects;
drives cmd_chat against an in-process sidecar."""
from __future__ import annotations

import importlib
import json
import sys
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


@pytest.fixture
def fake_game(monkeypatch, tmp_path):
    """Stub the sims4-only modules and start a tiny sidecar."""
    received = {"requests": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_a, **_k):
            pass

        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0") or 0)
            body = json.loads(self.rfile.read(n).decode())
            received["requests"].append({"path": self.path, "body": body})
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("X-Sims4AI-Provider", "ollama")
            self.end_headers()
            self.wfile.write(json.dumps({
                "request_id": body.get("request_id", "x"),
                "reply": "*greets you*",
                "provider": "ollama",
                "tool_calls": [],
            }).encode())

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    home = tmp_path / ".sims4ai"
    home.mkdir()
    (home / "api_key").write_text("test-token-abc")
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    # SIMS4AI_SERVER_URL is the ONE override. The `port` file this used to write is gone: it was
    # written by a Python sidecar that no longer exists, so a stale copy silently pointed the mod
    # at a dead port while the real server was running fine.
    monkeypatch.setenv("SIMS4AI_SERVER_URL", f"http://127.0.0.1:{port}")

    # ---- Stub sims4 modules (re-stub even if conftest stubbed them) ----
    commands_mod = types.ModuleType("sims4.commands")
    cheat_outputs = []

    def _output(_text, _connection):
        # EA's real `output` is `def output(s, context): pass`. Keeping a capturing stub here is
        # what let the mod ship mute: the test observed a function the game ignores.
        raise AssertionError("sims4.commands.output is a no-op in the engine; use CheatOutput")

    class _CheatOutput:
        def __init__(self, _connection):
            pass

        def __call__(self, text):
            cheat_outputs.append(text)

    commands_mod.output = _output
    commands_mod.CheatOutput = _CheatOutput

    def _command(_name, command_type=None):
        def deco(fn):
            return fn

        return deco

    commands_mod.Command = _command

    class _CommandType:
        Live = "live"

    commands_mod.CommandType = _CommandType

    sims4_mod = types.ModuleType("sims4")
    sims4_mod.commands = commands_mod
    services_mod = types.ModuleType("services")
    monkeypatch.setitem(sys.modules, "sims4", sims4_mod)
    monkeypatch.setitem(sys.modules, "sims4.commands", commands_mod)
    monkeypatch.setitem(sys.modules, "services", services_mod)

    # Sims subpackages
    sims_pkg = types.ModuleType("sims")
    sims_sim_info = types.ModuleType("sims.sim_info")
    sims_sim_info.SimInfo = type("SI", (), {})
    monkeypatch.setitem(sys.modules, "sims", sims_pkg)
    monkeypatch.setitem(sys.modules, "sims.sim_info", sims_sim_info)
    statistics_pkg = types.ModuleType("statistics")
    statistics_commodity = types.ModuleType("statistics.commodity")
    statistics_commodity.Commodity = type("C", (), {})
    monkeypatch.setitem(sys.modules, "statistics", statistics_pkg)
    monkeypatch.setitem(sys.modules, "statistics.commodity", statistics_commodity)

    # Stub UI modules (chat_ui imports them)
    ui_pkg = types.ModuleType("ui")
    ui_dialog_notification = types.ModuleType("ui.ui_dialog_notification")

    class _Tunable:
        def default(self, *_a, **_k):
            class _Dlg:
                def show_dialog(self):
                    pass

            return _Dlg()

    class _Notif:
        TunableFactory = _Tunable
        UiDialogNotificationUrgency = type("U", (), {"DEFAULT": 0})
        UiDialogNotificationLevel = type("L", (), {"SIM": 0})
        UiDialogNotificationExpandBehavior = type("E", (), {"FORCE_EXPAND": 0})

    ui_dialog_notification.UiDialogNotification = _Notif

    sims4_localization = types.ModuleType("sims4.localization")

    class _LH:
        @staticmethod
        def get_raw_text(t):
            return t

    sims4_localization.LocalizationHelperTuning = _LH

    monkeypatch.setitem(sys.modules, "ui", ui_pkg)
    monkeypatch.setitem(sys.modules, "ui.ui_dialog_notification", ui_dialog_notification)
    monkeypatch.setitem(sys.modules, "sims4.localization", sims4_localization)

    yield received, cheat_outputs

    server.shutdown()
    t.join(timeout=1)


def _make_active_sim():
    return type("SI", (), {
        "first_name": "Bella",
        "last_name": "Goth",
        "age": "Adult",
        "sim_id": 1234,
        "trait_tracker": type("T", (), {"equipped_traits": []})(),
        "commodity_tracker": None,
        "skill_tracker": None,
        "career_tracker": None,
        "relationship_tracker": None,
        "household": None,
        "get_mood": staticmethod(lambda: None),
        "get_mood_intensity": staticmethod(lambda: 0),
        "get_sim_instance": staticmethod(lambda: None),
    })()


def test_cmd_chat_posts_to_sidecar(fake_game, monkeypatch):
    received, cheat_outputs = fake_game

    import ai_sim_mod.config as cfg_mod
    importlib.reload(cfg_mod)
    import ai_sim_mod.http_client as hc
    importlib.reload(hc)
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    import ai_sim_mod.chat_ui as cu
    importlib.reload(cu)
    assert cu is not None
    import ai_sim_mod.main as m
    importlib.reload(m)

    monkeypatch.setattr(sc, "get_active_sim_info", _make_active_sim)
    # Stub the player_id derivation if it exists
    if hasattr(m, "_derive_player_id"):
        monkeypatch.setattr(m, "_derive_player_id", lambda: "player-1")
    # Stub the live-action enumeration (it marshals to a sim thread we don't have here).
    monkeypatch.setattr(m.available_actions, "snapshot", lambda si: [])

    # cmd_chat sends a message synchronously through the real urllib client.
    m.cmd_chat("hi", "there", _connection=None)

    # Wait briefly for any worker thread (cmd_chat may dispatch async)
    for _ in range(20):
        if received["requests"]:
            break
        time.sleep(0.05)

    assert received["requests"], "sidecar received no request"
    req = received["requests"][0]
    assert req["path"] == "/v1/chat"
    assert req["body"]["player_message"] == "hi there"
    assert req["body"]["scope"]["sim_id"] == "1234"
    assert "*greets you*" in " ".join(cheat_outputs) or any("*greets" in x for x in cheat_outputs)
