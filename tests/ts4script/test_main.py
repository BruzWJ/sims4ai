"""End-to-end fake-game test. Stubs sims4.commands and the chat_ui side-effects;
drives cmd_chat against an in-process control plane."""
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
    """Stub the sims4-only modules and start a tiny control plane."""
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
                "decision": "noop",
            }).encode())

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


def _status_response(status="enabled", chain=None):
    return {
        "chain": [] if chain is None else chain,
        "live": {
            "status": status,
            "model": None,
            "max_llm_calls_per_hour": 40,
            "scope": {"decisions_this_session": 0, "llm_calls_last_hour": 0},
        },
        "recording": {
            "queued": 0,
            "written": 0,
            "dropped": 0,
            "failed": 0,
            "pending": 0,
            "running": True,
            "startError": None,
        },
    }


def test_cmd_chat_posts_to_control_plane(fake_game, monkeypatch):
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
    import ai_sim_mod.game_thread as gt
    import ai_sim_mod.main as m
    importlib.reload(m)
    monkeypatch.setattr(m.time, "time", lambda: 1_726_543_210.25)

    # A cheat command starts on the Sim thread. Establish that identity so the worker's UI job can
    # be proven to return through the game-thread pump instead of touching UI from the HTTP thread.
    gt.stop()
    gt._GENERATION += 1
    gt._ACTIVE = True
    gt._drain()

    monkeypatch.setattr(sc, "get_active_sim_info", _make_active_sim)
    monkeypatch.setattr(m.player_id, "get_player_id", lambda: "player-00000000000000000000000000000001")
    action = {"id": "a123", "label": "Wave", "target": "Bob"}
    snapshot_threads = []

    def _snapshot(_sim_info):
        snapshot_threads.append(threading.get_ident())
        return {
            "available_actions": [action],
            "available_actions_health": {"status": "partial", "reasons": ["nearby_action_cap"]},
        }

    monkeypatch.setattr(m.available_actions, "snapshot", _snapshot)
    shown = []
    monkeypatch.setattr(
        m,
        "show_sim_message",
        lambda _sim_info, reply: shown.append((reply, threading.get_ident())),
    )

    try:
        m.cmd_chat("hi", "there", _connection=None)

        # The network runs in a worker; the reply UI runs only when the Sim-thread pump drains it.
        for _ in range(40):
            gt._drain()
            if received["requests"] and shown:
                break
            time.sleep(0.05)

        assert received["requests"], "control plane received no request"
        req = received["requests"][0]
        assert req["path"] == "/v1/chat"
        assert req["body"]["player_message"] == "hi there"
        assert req["body"]["ts"] == 1_726_543_210.25
        assert req["body"]["scope"]["sim_id"] == "1234"
        assert req["body"]["available_actions"] == [action]
        assert req["body"]["available_actions_health"] == {
            "status": "partial", "reasons": ["nearby_action_cap"],
        }
        assert "payload" not in req["body"]
        assert snapshot_threads == [gt.sim_thread_ident()]
        assert shown == [("*greets you*", gt.sim_thread_ident())]
        assert "*greets you*" in " ".join(cheat_outputs)
    finally:
        gt.stop()


def test_cmd_chat_passes_response_tool_call_id_as_dispatch_id(fake_game, monkeypatch):
    import ai_sim_mod.main as m

    sim_info = _make_active_sim()
    monkeypatch.setattr(m, "get_active_sim_info", lambda: sim_info)
    monkeypatch.setattr(m.player_id, "get_player_id", lambda: "player-00000000000000000000000000000001")
    monkeypatch.setattr(m, "build_context_dict", lambda _info: {})
    monkeypatch.setattr(m.lifecycle, "health", lambda _generation: {"healthy": True})
    monkeypatch.setattr(m.game_thread, "generation", lambda: 44)
    monkeypatch.setattr(m.available_actions, "snapshot", lambda _info: {
        "available_actions": [{"id": "a1", "label": "Wave"}],
        "available_actions_health": {"status": "ready", "reasons": []},
    })
    workers = []
    monkeypatch.setattr(m, "_async", lambda worker: workers.append(worker))
    monkeypatch.setattr(m.game_thread, "submit", lambda _job, generation=None: True)
    monkeypatch.setattr(m.http_client, "post_chat", lambda _body: {
        "request_id": _body["request_id"],
        "reply": "",
        "provider": "drive",
        "tool_calls": [{
            "id": "00000000-0000-4000-8000-000000000301",
            "name": "act",
            "args": {"action_id": "a1", "reason": "greet", "preempt": False},
        }],
        "decision": "act",
    })
    posted_results = []
    monkeypatch.setattr(m.http_client, "post_tools_result", lambda body: (
        posted_results.append(body) or {
            "request_id": body["request_id"],
            "reply": "done",
            "provider": "drive",
            "tool_calls": [],
            "decision": "noop",
            "settlement_receipt": {
                "receipt_id": "10000000-0000-4000-8000-000000000301",
                "request_id": body["request_id"],
                "result_fingerprint": m.tool_executor.dispatch_coordinator.result_fingerprint(
                    body["results"]
                ),
                "dispatch_ids": sorted(body["results"]),
            },
        }
    ))
    executed = []

    def fake_execute(calls, **kwargs):
        executed.append((calls, kwargs))
        return {calls[0]["id"]: {"status": "acted"}}

    monkeypatch.setattr(m.tool_executor, "execute_batch", fake_execute)

    m.cmd_chat("hello", _connection=None)
    assert len(workers) == 1
    workers[0]()

    assert executed == [([{
        "id": "00000000-0000-4000-8000-000000000301",
        "name": "act",
        "args": {"action_id": "a1", "reason": "greet", "preempt": False},
    }], {"sim_info": sim_info, "generation": 44})]
    assert posted_results[0]["results"] == {"00000000-0000-4000-8000-000000000301": {"status": "acted"}}


def test_cmd_chat_identity_failure_is_visible_and_sends_no_request(fake_game, monkeypatch):
    import ai_sim_mod.main as m

    shown = []
    workers = []
    outbound = []
    monkeypatch.setattr(m, "get_active_sim_info", _make_active_sim)
    monkeypatch.setattr(m.game_thread, "generation", lambda: 44)
    monkeypatch.setattr(
        m.player_id,
        "get_player_id",
        lambda: (_ for _ in ()).throw(
            m.player_id.PlayerIdentityError("identity file is unreadable")
        ),
    )
    monkeypatch.setattr(m, "show_cheat_output", lambda text, _connection: shown.append(text))
    monkeypatch.setattr(m, "_async", lambda worker: workers.append(worker))
    monkeypatch.setattr(m.http_client, "post_chat", lambda body: outbound.append(body))
    monkeypatch.setattr(
        m.available_actions,
        "snapshot",
        lambda _info: pytest.fail("identity must be validated before game/menu work"),
    )

    m.cmd_chat("hello", _connection=None)

    assert workers == []
    assert outbound == []
    assert any("player identity unhealthy" in line for line in shown)
    assert any("identity file is unreadable" in line for line in shown)


def test_status_identity_failure_is_visible_and_sends_no_request(fake_game, monkeypatch):
    import ai_sim_mod.main as m

    shown = []
    workers = []
    outbound = []
    monkeypatch.setattr(m, "get_active_sim_info", _make_active_sim)
    monkeypatch.setattr(m.player_id, "health", lambda: {
        "healthy": False,
        "source": None,
        "path": "/unreadable/player_id",
        "error": "identity file is unreadable",
    })
    monkeypatch.setattr(
        m.player_id,
        "get_player_id",
        lambda: (_ for _ in ()).throw(
            m.player_id.PlayerIdentityError("identity file is unreadable")
        ),
    )
    monkeypatch.setattr(m, "show_cheat_output", lambda text, _connection: shown.append(text))
    monkeypatch.setattr(m, "_async", lambda worker: workers.append(worker))
    monkeypatch.setattr(m.http_client, "get_status_scoped", lambda scope: outbound.append(scope))

    m.cmd_status(_connection=None)

    assert workers == []
    assert outbound == []
    assert "  player identity: FAIL" in shown
    assert "  path: /unreadable/player_id" in shown


def test_status_http_and_output_are_marshaled_off_and_back_onto_game_thread(fake_game, monkeypatch):
    import ai_sim_mod.main as m

    sim_info = _make_active_sim()
    monkeypatch.setattr(m, "get_active_sim_info", lambda: sim_info)
    monkeypatch.setattr(m, "build_context_dict", lambda _si: {
        "sim_name": "Bella Goth", "mood": {"name": "Fine"}, "needs": {"Hunger": 50}
    })
    monkeypatch.setattr(m.player_id, "get_player_id", lambda: "player-00000000000000000000000000000001")
    monkeypatch.setattr(m.game_thread, "generation", lambda: 44)

    workers = []
    queued = []
    shown = []
    monkeypatch.setattr(m, "_async", lambda fn, *a, **k: workers.append((fn, a, k)))
    monkeypatch.setattr(
        m.game_thread,
        "submit",
        lambda job, generation=None: queued.append((job, generation)) or True,
    )
    monkeypatch.setattr(m, "show_cheat_output", lambda text, _connection: shown.append(text))
    monkeypatch.setattr(m.http_client, "get_status_scoped", lambda _scope: _status_response(
        chain=[{
            "name": "OpenRouter", "healthy": True,
            "last_error": None, "observed_at": "2026-07-21T12:00:00.000Z",
        }],
    ))

    m.cmd_status(_connection=None)
    assert workers
    assert not any("OpenRouter" in line for line in shown)

    workers[0][0](*workers[0][1], **workers[0][2])
    assert queued[0][1] == 44
    assert not any("OpenRouter" in line for line in shown)

    queued[0][0]()
    assert any("OpenRouter: ok" in line for line in shown)
    assert any("state:    enabled" in line for line in shown)
    assert any("living:   YES" in line for line in shown)


def test_status_prints_unmeasured_provider_as_unknown_or_failure_not_ok(fake_game, monkeypatch):
    import ai_sim_mod.main as m

    sim_info = _make_active_sim()
    monkeypatch.setattr(m, "get_active_sim_info", lambda: sim_info)
    monkeypatch.setattr(m, "build_context_dict", lambda _si: {})
    monkeypatch.setattr(m.game_thread, "generation", lambda: 44)
    workers, queued, shown = [], [], []
    monkeypatch.setattr(m, "_async", lambda fn, *a, **k: workers.append((fn, a, k)))
    monkeypatch.setattr(
        m.game_thread, "submit",
        lambda job, generation=None: queued.append(job) or True,
    )
    monkeypatch.setattr(m, "show_cheat_output", lambda text, _connection: shown.append(text))
    monkeypatch.setattr(m.http_client, "get_status_scoped", lambda _scope: _status_response(
        status="paused",
        chain=[{
            "name": "OpenRouter", "healthy": False,
            "last_error": "provider has not produced a measured outcome yet",
            "observed_at": None,
        }],
    ))

    m.cmd_status(_connection=None)
    workers[0][0](*workers[0][1], **workers[0][2])
    queued[0]()

    assert not any("OpenRouter: ok" in line for line in shown)
    assert any("provider has not produced" in line for line in shown)
    assert any("state:    paused" in line for line in shown)
    assert any("living:   no" in line for line in shown)
