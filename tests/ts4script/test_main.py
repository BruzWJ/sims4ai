"""Fake-game tests for command boundaries and Sim-thread UI effects."""
from __future__ import annotations

import importlib
import sys
import threading

import pytest

_DYNAMIC_WIRE_ID = "a" * 64


@pytest.fixture
def fake_game(monkeypatch):
    """Stub the Sims-only modules and capture cheat output."""
    commands_mod = sys.modules["sims4.commands"]
    cheat_outputs = []

    def _output(_text, _connection):
        raise AssertionError("sims4.commands.output is a no-op in the engine; use CheatOutput")

    class _CheatOutput:
        def __init__(self, _connection):
            pass

        def __call__(self, text):
            cheat_outputs.append(text)

    monkeypatch.setattr(commands_mod, "output", _output, raising=False)
    monkeypatch.setattr(commands_mod, "CheatOutput", _CheatOutput, raising=False)

    return cheat_outputs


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
            "control_epoch": 7,
            "model": None,
            "max_llm_calls_per_hour": 40,
            "scope": {"decisions_this_session": 0, "llm_calls_last_hour": 0},
        },
    }
    # Exactly what app/api/v1/status/route.ts returns — no `recording` block, because the queue it
    # counted is gone. This double once carried one anyway, so it agreed with the mod's stale copy
    # of the shape instead of the server's real answer, and `ai.status` was broken for a day
    # against a healthy server while the suite stayed green.


def test_cmd_chat_posts_snapshot_and_marshals_reply(fake_game, monkeypatch):
    cheat_outputs = fake_game

    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    import ai_sim_mod.game_thread as gt
    import ai_sim_mod.main as m
    importlib.reload(m)
    monkeypatch.setattr(m.time, "time", lambda: 1_726_543_210.25)
    monkeypatch.setattr(sc, "contract_healthy", lambda _stage=None: True)

    # A cheat command starts on the Sim thread. Establish that identity so the worker's UI job can
    # be proven to return through the game-thread pump instead of touching UI from the HTTP thread.
    gt.stop()
    gt._GENERATION += 1
    gt._ACTIVE = True
    gt._drain()
    m.capture.reset_for_test()
    capture_session_id = m.capture.begin(gt.generation())
    m.capture.activate(gt.generation(), capture_session_id)

    sim_info = _make_active_sim()
    monkeypatch.setattr(sc, "get_active_sim_info", lambda: sim_info)
    monkeypatch.setattr(m.player_id, "get_player_id", lambda: "player-00000000000000000000000000000001")
    m.driven.replace_from_household_response({
        "player_id": "player-00000000000000000000000000000001",
        "sims": [{"sim_id": "1234", "status": "enabled", "control_epoch": 7}],
    })
    dispatch_id = "00000000-0000-4000-8000-000000000301"
    action = {"id": _DYNAMIC_WIRE_ID, "label": "Wave", "target": "Bob"}
    snapshot_threads = []

    def _snapshot(_sim_info, fresh=False):
        snapshot_threads.append(threading.get_ident())
        return {
            "sim_context": {},
            "available_actions": {
                "dynamic": {
                    "entries": [action],
                    "health": {
                        "status": "partial",
                        "reasons": ["nearby_action_cap"],
                    },
                },
                "life": {
                    "entries": [],
                    "health": {"status": "ready", "reasons": []},
                },
            },
        }

    monkeypatch.setattr(m.decision_snapshot, "capture", _snapshot)
    shown = []
    monkeypatch.setattr(
        m,
        "show_sim_message",
        lambda _sim_info, reply: shown.append((reply, threading.get_ident())),
    )
    received = []
    post_threads = []

    def _post_chat(body):
        received.append(body)
        post_threads.append(threading.get_ident())
        return {
            "request_id": body["request_id"],
            "reply": "",
            "provider": "drive",
            "tool_calls": [{
                "id": dispatch_id,
                "name": "act",
                "args": {
                    "action_id": _DYNAMIC_WIRE_ID,
                    "reason": "greet",
                    "preempt": False,
                },
            }],
            "decision": "act",
        }

    response_loops = []
    held_turns = []

    def _run_response_loop(response, request_id, **kwargs):
        response_loops.append((response, request_id, kwargs))
        # While the whole chat settlement runs — drill-down hops included — this Sim's routine
        # emissions are held, so background noise cannot revoke the thought's act chain.
        held_turns.append(m.event_hooks._turns_in_flight.get("1234"))
        return {
            "request_id": request_id,
            "reply": "*greets you*",
            "provider": "drive",
            "tool_calls": [],
            "decision": "noop",
        }

    workers = []

    def _start_worker(worker):
        thread = threading.Thread(target=worker)
        workers.append(thread)
        thread.start()
        return True

    monkeypatch.setattr(m.http_client, "post_chat", _post_chat)
    monkeypatch.setattr(m.tool_executor, "run_response_loop", _run_response_loop)
    monkeypatch.setattr(m, "_async", _start_worker)

    try:
        m.cmd_chat("hi", "there", _connection=None)
        workers[0].join(timeout=1)
        assert not workers[0].is_alive()
        assert shown == []

        gt._drain()

        assert received
        body = received[0]
        assert body["player_message"] == "hi there"
        assert body["ts"] == 1_726_543_210.25
        assert body["scope"]["sim_id"] == "1234"
        assert body["capture_session_id"] == capture_session_id
        assert body["capture_sequence"] == "1"
        assert body["available_actions"] == {
            "dynamic": {
                "entries": [action],
                "health": {
                    "status": "partial",
                    "reasons": ["nearby_action_cap"],
                },
            },
            "life": {
                "entries": [],
                "health": {"status": "ready", "reasons": []},
            },
        }
        assert "available_actions_health" not in body
        assert "payload" not in body
        assert snapshot_threads == [gt.sim_thread_ident()]
        assert post_threads[0] != gt.sim_thread_ident()
        response, request_id, kwargs = response_loops[0]
        assert response["request_id"] == request_id == body["request_id"]
        assert response["tool_calls"][0]["id"] == dispatch_id
        assert held_turns[0] is not None and held_turns[0][0] == body["request_id"]
        # The hold is released the moment the settlement completes.
        assert m.event_hooks._turns_in_flight.get("1234") is None
        assert kwargs == {
            "sim_info": sim_info,
            "generation": gt.generation(),
            "control_epoch": 7,
            "capture_session_id": capture_session_id,
            "capture_sequence": "1",
        }
        assert shown == [("*greets you*", gt.sim_thread_ident())]
        assert "*greets you*" in " ".join(cheat_outputs)
    finally:
        m.capture.reset_for_test()
        gt.stop()


def test_commands_surface_identity_failure_without_sending_requests(fake_game, monkeypatch):
    import ai_sim_mod.main as m

    shown = []
    workers = []
    outbound = []
    monkeypatch.setattr(m, "get_active_sim_info", _make_active_sim)
    monkeypatch.setattr(m.game_thread, "generation", lambda: 44)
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
    monkeypatch.setattr(m.http_client, "post_chat", lambda body: outbound.append(body))
    monkeypatch.setattr(m.http_client, "get_status_scoped", lambda scope: outbound.append(scope))
    monkeypatch.setattr(
        m.decision_snapshot,
        "capture",
        lambda _info: pytest.fail(
            "identity must be validated before game/menu work"
        ),
    )

    m.cmd_chat("hello", _connection=None)
    assert workers == []
    assert outbound == []
    assert any("player identity unhealthy" in line for line in shown)
    assert any("identity file is unreadable" in line for line in shown)

    m.cmd_status(_connection=None)
    assert workers == []
    assert outbound == []
    assert "  player identity: FAIL" in shown
    assert "  path: /unreadable/player_id" in shown


@pytest.mark.parametrize(("response", "expected", "absent"), [
    (
        _status_response(chain=[{
            "name": "OpenRouter", "healthy": True,
            "last_error": None, "observed_at": "2026-07-21T12:00:00.000Z",
        }]),
        ("OpenRouter: ok", "state:    enabled", "living:   YES"),
        (),
    ),
    (
        _status_response(status="paused", chain=[{
            "name": "OpenRouter", "healthy": False,
            "last_error": "provider has not produced a measured outcome yet",
            "observed_at": None,
        }]),
        ("provider has not produced", "state:    paused", "living:   no"),
        ("OpenRouter: ok",),
    ),
])
def test_status_marshals_output_and_represents_provider_health(
        fake_game, monkeypatch, response, expected, absent):
    import ai_sim_mod.main as m

    sim_info = _make_active_sim()
    monkeypatch.setattr(m, "get_active_sim_info", lambda: sim_info)
    monkeypatch.setattr(m._sim_context, "build_context_dict", lambda _si, _sources: {})
    monkeypatch.setattr(m.player_id, "get_player_id", lambda: "player-00000000000000000000000000000001")
    monkeypatch.setattr(m.game_thread, "generation", lambda: 44)

    workers, queued, shown = [], [], []
    monkeypatch.setattr(m, "_async", lambda fn, *a, **k: workers.append((fn, a, k)))
    monkeypatch.setattr(
        m.game_thread,
        "submit",
        lambda job, generation=None: queued.append((job, generation)) or True,
    )
    monkeypatch.setattr(m, "show_cheat_output", lambda text, _connection: shown.append(text))
    monkeypatch.setattr(m.http_client, "get_status_scoped", lambda _scope: response)

    m.cmd_status(_connection=None)
    assert workers
    assert not any("OpenRouter" in line for line in shown)

    workers[0][0](*workers[0][1], **workers[0][2])
    assert queued[0][1] == 44
    assert not any("OpenRouter" in line for line in shown)

    queued[0][0]()
    for text in expected:
        assert any(text in line for line in shown)
    for text in absent:
        assert not any(text in line for line in shown)
