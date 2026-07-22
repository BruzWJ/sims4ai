"""Dynamic interaction events, per-Sim pacing, and the tool-result round trip."""
import sys
import threading
import types

import ai_sim_mod.event_hooks as eh
import pytest


class _Info:
    def __init__(self, sim_id, sim=None):
        self.sim_id = int(sim_id)
        self._sim = sim

    def get_sim_instance(self):
        return self._sim


def _healthy_mod_health(generation):
    return {
        "zone_generation": generation,
        "active": True,
        "healthy": True,
        "components": {
            "world_hook": {"installed": True, "healthy": True, "errors": []},
            "state_bus": {
                "zone_generation": generation,
                "installed": True,
                "healthy": True,
                "required_members": ["MoodChange"],
                "registered_members": ["MoodChange"],
                "missing_members": [],
                "counters": {"handled": 0, "emitted": 0, "filtered": 0},
                "errors": [],
            },
            "heartbeat": {"installed": True, "healthy": True, "errors": []},
        },
        "player_identity": {
            "healthy": True,
            "source": "file",
            "path": "/mods/Sims4AI/player_id",
            "error": None,
        },
        "errors": [],
    }


def _wire_response(request_id, tool_calls, settled_results=None):
    response = {
        "request_id": request_id,
        "reply": "",
        "provider": "drive",
        "tool_calls": tool_calls,
        "decision": "act" if tool_calls else "noop",
    }
    if settled_results is not None:
        response["settlement_receipt"] = {
            "receipt_id": "10000000-0000-4000-8000-000000000001",
            "request_id": request_id,
            "result_fingerprint": eh.dispatch_coordinator.result_fingerprint(settled_results),
            "dispatch_ids": list(settled_results),
        }
    return response


def _context(day=3, sim_time="14:30", abs_ticks=123, game_speed=1, on_lot=True):
    return {
        "needs": {"Energy": 50},
        "world": {
            "day": day,
            "sim_time": sim_time,
            "game_speed": game_speed,
            "abs_ticks": abs_ticks,
        },
        "on_lot": on_lot,
        "is_idle": True,
    }


def _snapshot():
    return {
        "available_actions": [],
        "available_actions_health": {"status": "ready", "reasons": []},
    }


def _event_body(etype="heartbeat", payload=None, scope=None, ctx=None, snapshot=None,
                dedupe_key=None):
    return eh._build_event(
        etype,
        payload,
        scope if scope is not None else {"player_id": "player-00000000000000000000000000000001", "sim_id": "1"},
        ctx if ctx is not None else _context(),
        snapshot if snapshot is not None else _snapshot(),
        _healthy_mod_health(1),
        dedupe_key=dedupe_key,
    )


@pytest.fixture(autouse=True)
def _reset(monkeypatch):
    eh.reset_for_test()
    eh.sim_context.reset_contract_health()
    default = _Info("1")
    eh.configure(
        driven_sims=lambda: [default],
        scope_of=lambda si: {"player_id": "player-00000000000000000000000000000001", "sim_id": str(si.sim_id)},
        context_of=lambda _si: _context(),
        health_of=_healthy_mod_health,
    )
    # These call sites originate on the Sim thread in game. Host tests execute the capture inline.
    monkeypatch.setattr(
        eh.game_thread,
        "run_on_sim_thread_sync",
        lambda job, timeout=8.0, generation=None: (True, job()),
    )
    monkeypatch.setattr(eh.game_thread, "generation", lambda: 1)
    monkeypatch.setattr(
        eh.available_actions,
        "snapshot",
        lambda _si: {
            "available_actions": [],
            "available_actions_health": {"status": "ready", "reasons": []},
        },
    )
    monkeypatch.setattr(eh.http_client, "post_event", lambda _body: {})
    yield


def test_motive_contract_failure_suppresses_event_decisions(monkeypatch):
    monkeypatch.setattr(eh.sim_context, "contract_healthy", lambda stage=None: False)
    posted = []
    monkeypatch.setattr(eh.http_client, "post_event", lambda body: posted.append(body) or {})

    assert eh.emit("MoodChange", sim_info=_Info("1"), now=100.0) is False
    assert posted == []


def test_per_sim_floor_debounces_across_types_without_pacing_another_sim():
    a, b = _Info("1001"), _Info("1002")

    assert eh.emit("mood_change", sim_info=a, now=100.0) is True
    assert eh.emit("social_incoming", sim_info=a, now=103.0) is False
    assert eh.emit("social_incoming", sim_info=b, now=103.0) is True


def test_per_type_interval_is_dynamic_and_per_sim():
    a, b = _Info("1001"), _Info("1002")
    novel = "some_affordance_the_game_invented"

    assert eh.emit(novel, sim_info=a, now=100.0) is True
    assert eh.emit(novel, sim_info=a, now=120.0) is False
    assert eh.emit(novel, sim_info=a, now=135.0) is True
    assert eh.emit(novel, sim_info=b, now=120.0) is True


def test_urgent_bypasses_type_debounce_but_not_the_per_sim_floor():
    a, b = _Info("1001"), _Info("1002")

    assert eh.emit("fire_started", sim_info=a, now=100.0, urgent=True) is True
    assert eh.emit("fire_started", sim_info=a, now=101.0, urgent=True) is False
    assert eh.emit("fire_started", sim_info=a, now=108.0, urgent=True) is True
    assert eh.emit("fire_started", sim_info=b, now=101.0, urgent=True) is True
    assert eh.emit("queue_idle", sim_info=a, now=109.0) is True


def test_suppression_blocks_even_urgent_emission():
    a = _Info("1001")
    eh.set_suppressed(True)
    assert eh.emit("fire_started", sim_info=a, now=100.0, urgent=True) is False
    eh.set_suppressed(False)
    assert eh.emit("queue_idle", sim_info=a, now=100.0) is True


def test_emit_requires_an_explicit_sim_even_when_a_roster_exists():
    assert eh.driven()
    assert eh.emit("queue_idle", now=100.0) is False


def test_build_event_uses_the_captured_snapshot_object():
    scope = {"player_id": "player-00000000000000000000000000000001", "sim_id": "1"}
    ctx = _context(day=6, sim_time="14:30", game_speed=2, abs_ticks=999, on_lot=False)
    snapshot = {
        "available_actions": [{"id": "eat", "label": "Eat"}],
        "available_actions_health": {"status": "partial", "reasons": ["nearby_action_cap"]},
    }
    ev = eh._build_event(
        "need_critical", {"need": "Energy", "urgent": False}, scope, ctx, snapshot,
        _healthy_mod_health(1), urgent=True,
    )

    assert ev["type"] == "need_critical"
    assert ev["game_time"] == {"sim_day": 6, "sim_hour": 14, "abs_ticks": 999}
    assert ev["scope"] == scope
    assert ev["on_lot"] is False
    assert ev["game_speed"] == 2
    assert ev["urgent"] is True
    assert ev["payload"] == {"need": "Energy", "urgent": False}
    assert ev["available_actions"] == [{"id": "eat", "label": "Eat"}]
    assert ev["available_actions_health"] == {
        "status": "partial", "reasons": ["nearby_action_cap"],
    }
def test_build_event_rejects_an_incomplete_snapshot_instead_of_rewriting_it():
    with pytest.raises(KeyError):
        eh._build_event(
            "heartbeat", None, {"player_id": "player-00000000000000000000000000000001", "sim_id": "1"}, _context(),
            {"available_actions": []}, _healthy_mod_health(1),
        )


def test_emit_fails_closed_when_the_current_context_shape_is_incomplete():
    eh.configure(context_of=lambda _si: {"world": _context()["world"]})
    assert eh.emit("heartbeat", sim_info=_Info("1"), now=100.0) is False


def test_emit_captures_scope_context_and_menu_together(monkeypatch):
    captured = {}
    posted = threading.Event()
    snapshot = {
        "available_actions": [{"id": "chat", "label": "Chat"}],
        "available_actions_health": {
            "status": "partial", "reasons": ["potential_interactions_unavailable"],
        },
    }
    monkeypatch.setattr(eh.available_actions, "snapshot", lambda _si: snapshot)

    def fake_post_event(body):
        captured["body"] = body
        posted.set()
        return {}

    monkeypatch.setattr(eh.http_client, "post_event", fake_post_event)
    assert eh.emit("mood_change", sim_info=_Info("42"), now=100.0) is True
    assert posted.wait(1.0)
    assert captured["body"]["scope"]["sim_id"] == "42"
    assert captured["body"]["sim_context"]["needs"] == {"Energy": 50}
    assert captured["body"]["available_actions"] == snapshot["available_actions"]
    assert captured["body"]["available_actions_health"] == snapshot["available_actions_health"]
    assert captured["body"]["payload"] == {}
    assert captured["body"]["mod_health"] == _healthy_mod_health(1)


def test_emit_worker_forwards_the_idle_fresh_menu_in_the_tool_result(monkeypatch):
    captured = {}
    fresh = {
        "status": "failed",
        "error": "action vanished",
        "available_actions": [{"id": "retry", "label": "Try Again"}],
        "sim_context": {"mood": "Fine"},
    }

    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda request: _wire_response(request["event_id"], [{
            "id": "00000000-0000-4000-8000-000000000001",
            "name": "act",
            "args": {"action_id": "gone", "reason": "", "preempt": False},
        }]),
    )

    def fake_tools_result(body):
        captured["result"] = body
        return _wire_response(body["request_id"], [], body["results"])

    monkeypatch.setattr(eh.http_client, "post_tools_result", fake_tools_result)
    def fake_execute(calls, **_kwargs):
        captured["dispatch_id"] = calls[0]["id"]
        return {calls[0]["id"]: dict(fresh)}

    monkeypatch.setattr(eh.tool_executor, "execute_batch", fake_execute)
    body = eh._build_event(
        "queue_idle",
        {"caused_by": "previous"},
        {"player_id": "player-00000000000000000000000000000001", "sim_id": "1"},
        _context(),
        _snapshot(),
        _healthy_mod_health(1),
    )

    eh._emit_worker("queue_idle", body, sim_info=_Info("1"))

    assert captured["result"]["request_id"] == body["event_id"]
    assert captured["result"]["results"] == {"00000000-0000-4000-8000-000000000001": fresh}
    assert captured["dispatch_id"] == "00000000-0000-4000-8000-000000000001"


def test_emit_worker_does_not_fabricate_a_menu_for_a_busy_result(monkeypatch):
    captured = {}
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda request: _wire_response(request["event_id"], [{
            "id": "00000000-0000-4000-8000-000000000001",
            "name": "act",
            "args": {"action_id": "cook", "reason": "hungry", "preempt": False},
        }]),
    )
    monkeypatch.setattr(
        eh.http_client,
        "post_tools_result",
        lambda body: (
            captured.setdefault("result", body)
                and _wire_response(body["request_id"], [], body["results"])
        ),
    )
    monkeypatch.setattr(
        eh.tool_executor,
        "execute_batch",
        lambda calls, **_kw: {calls[0]["id"]: {"status": "acted"}},
    )
    body = _event_body()

    eh._emit_worker("heartbeat", body, sim_info=_Info("1"))

    assert captured["result"]["results"]["00000000-0000-4000-8000-000000000001"] == {"status": "acted"}
    assert "available_actions" not in captured["result"]["results"]["00000000-0000-4000-8000-000000000001"]


def test_emit_worker_does_not_acknowledge_a_200_error_envelope(monkeypatch):
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda request: _wire_response(request["event_id"], [{
            "id": "00000000-0000-4000-8000-000000000001",
            "name": "act",
            "args": {"action_id": "wait", "reason": "", "preempt": False},
        }]),
    )
    attempted = []
    monkeypatch.setattr(
        eh.tool_executor,
        "run_response_loop",
        lambda *_args, **_kwargs: attempted.append(True) or (_ for _ in ()).throw(
            eh.http_client.ControlPlaneError("not settled")
        ),
    )

    eh._emit_worker("heartbeat", _event_body(), _Info("1"))

    assert attempted == [True]


def test_emit_worker_posts_captured_result_if_zone_changes_during_tool_execution(monkeypatch):
    state = {"generation": 7}
    posted = []
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda request: _wire_response(request["event_id"], [{
            "id": "00000000-0000-4000-8000-000000000001",
            "name": "act",
            "args": {"action_id": "wait", "reason": "", "preempt": False},
        }]),
    )
    monkeypatch.setattr(
        eh.tool_executor,
        "execute_batch",
        lambda calls, **_kw: state.update(generation=8)
            or {calls[0]["id"]: {"status": "failed"}},
    )
    monkeypatch.setattr(eh.game_thread, "generation", lambda: state["generation"])
    monkeypatch.setattr(
        eh.http_client,
        "post_tools_result",
        lambda body: (
            posted.append(body)
                or _wire_response(body["request_id"], [], body["results"])
        ),
    )
    body = _event_body()

    eh._emit_worker("heartbeat", body, sim_info=_Info("1"), zone_generation=7)

    assert posted == [{
        "request_id": body["event_id"],
        "results": {"00000000-0000-4000-8000-000000000001": {"status": "failed"}},
    }]


def test_driven_returns_only_the_explicit_roster():
    household = [_Info("1"), _Info("2"), _Info("3")]
    eh.configure(driven_sims=lambda: household)
    assert eh.driven() == household


def test_empty_or_unreadable_roster_has_no_selected_sim_fallback():
    eh.configure(driven_sims=lambda: [])
    assert eh.driven() == []

    eh.configure(driven_sims=lambda: (_ for _ in ()).throw(RuntimeError("game moved on")))
    assert eh.driven() == []


def test_emit_all_reaches_every_explicitly_driven_sim():
    household = [_Info("1"), _Info("2"), _Info("3")]
    eh.configure(driven_sims=lambda: household)
    assert eh.emit_all("heartbeat", now=500.0) == 3


def test_emit_all_keeps_going_when_one_sim_fails(monkeypatch):
    household = [_Info("1"), _Info("2"), _Info("3")]
    eh.configure(driven_sims=lambda: household)
    real = eh.emit

    def explode(etype, payload=None, sim_info=None, now=None, urgent=False):
        if getattr(sim_info, "sim_id", None) == 2:
            raise RuntimeError("this Sim despawned mid-loop")
        return real(etype, payload=payload, sim_info=sim_info, now=now, urgent=urgent)

    monkeypatch.setattr(eh, "emit", explode)
    assert eh.emit_all("heartbeat", now=600.0) == 2


class _Interaction:
    def __init__(self, sim, autonomous):
        self.sim = sim
        self.affordance = object()
        self.target = None
        self.is_autonomous = autonomous


class _WorldSim:
    level = 0
    position = None

    def __init__(self, first_name, sim_id=None):
        self.sim_info = types.SimpleNamespace(
            first_name=first_name,
            last_name="Sim",
            sim_id=sim_id if sim_id is not None else 999,
        )


def _descriptor():
    return {"id": "wave", "label": "Wave", "category": "Social", "target": "someone"}


def test_model_interaction_is_visible_to_other_driven_sims(monkeypatch):
    actor, witness = _WorldSim("Actor"), _WorldSim("Witness")
    actor_info, witness_info = _Info("1", actor), _Info("2", witness)
    eh.configure(driven_sims=lambda: [actor_info, witness_info])
    monkeypatch.setattr(eh, "_describe", lambda *_a: _descriptor())
    emitted = []
    monkeypatch.setattr(eh, "emit", lambda etype, **kw: emitted.append((etype, kw)) or True)

    # Model pushes are user-directed in the game (`is_autonomous=False`), but remain world events
    # for the other lives sharing that world. The actor does not perceive its own act twice.
    eh._notice_interaction(_Interaction(actor, autonomous=False))

    assert [call[1]["sim_info"].sim_id for call in emitted] == [2]
    assert emitted[0][1]["payload"]["autonomous"] is False


def test_world_interaction_is_visible_to_every_nearby_driven_sim(monkeypatch):
    world_actor = _WorldSim("Neighbor")
    driven = [_Info("1", _WorldSim("One")), _Info("2", _WorldSim("Two"))]
    eh.configure(driven_sims=lambda: driven)
    monkeypatch.setattr(eh, "_describe", lambda *_a: {
        **_descriptor(), "label": "Fire Emergency Death Starvation", "category": "Emergency",
    })
    emitted = []
    monkeypatch.setattr(eh, "emit", lambda etype, **kw: emitted.append((etype, kw)) or True)

    interaction = _Interaction(world_actor, autonomous=True)
    interaction.target = driven[0].get_sim_instance()
    eh._notice_interaction(interaction)

    assert {call[1]["sim_info"].sim_id for call in emitted} == {1, 2}
    assert all(call[1]["payload"]["autonomous"] is True for call in emitted)
    assert all(call[1]["payload"]["actor"] == {
        "sim_id": "999",
        "name": "Neighbor Sim",
    } for call in emitted)
    assert all("who" not in call[1]["payload"] for call in emitted)
    assert {call[1]["sim_info"].sim_id: call[1]["urgent"] for call in emitted} == {1: True, 2: False}


def test_world_hook_observes_only_after_original_succeeds(monkeypatch):
    aop_module = types.ModuleType("interactions.aop")
    aop_module.AffordanceObjectPair = type("AffordanceObjectPair", (), {})
    monkeypatch.setitem(sys.modules, "interactions.aop", aop_module)
    captured = {}

    def fake_inject_to(_target, _name):
        def decorate(wrapper):
            captured["wrapper"] = wrapper
            return wrapper
        return decorate

    monkeypatch.setattr(eh._injector, "inject_to", fake_inject_to)
    assert eh.install() is True
    interaction = _Interaction(_WorldSim("Actor"), autonomous=True)
    sequence = []
    monkeypatch.setattr(eh, "_notice_interaction", lambda seen: sequence.append(("notice", seen)))

    def succeeds(*args):
        sequence.append(("original", args))
        return "executed"

    assert captured["wrapper"](succeeds, interaction) == "executed"
    assert [kind for kind, _value in sequence] == ["original", "notice"]

    sequence.clear()
    assert captured["wrapper"](lambda *_a: False, interaction) is False
    assert sequence == []


def test_world_hook_handler_failure_is_reported_without_breaking_the_act(monkeypatch):
    aop_module = types.ModuleType("interactions.aop")
    aop_module.AffordanceObjectPair = type("AffordanceObjectPair", (), {})
    monkeypatch.setitem(sys.modules, "interactions.aop", aop_module)
    captured = {}

    def fake_inject_to(_target, _name):
        def decorate(wrapper):
            captured["wrapper"] = wrapper
            return wrapper
        return decorate

    monkeypatch.setattr(eh._injector, "inject_to", fake_inject_to)
    assert eh.install() is True
    monkeypatch.setattr(
        eh, "_notice_interaction", lambda _seen: (_ for _ in ()).throw(RuntimeError("bad hook")),
    )

    assert captured["wrapper"](lambda *_a: "executed", _Interaction(_WorldSim("A"), True)) == "executed"
    snapshot = eh.installation_health()
    assert snapshot["installed"] is True
    assert snapshot["healthy"] is False
    assert snapshot["errors"] == ["handler failed: bad hook"]


def test_emit_queue_idle_tags_each_dispatch_for_causal_dedupe(monkeypatch):
    calls = []
    monkeypatch.setattr(
        eh,
        "emit",
        lambda etype, payload=None, sim_info=None, now=None, urgent=False, dedupe_key=None:
            calls.append((etype, payload, sim_info, urgent, dedupe_key)) or True,
    )
    info = _Info("1")
    eh.emit_queue_idle(sim_info=info, caused_by="00000000-0000-4000-8000-000000000011", caused_by_label="Take Shower")
    eh.emit_queue_idle(sim_info=info, caused_by="00000000-0000-4000-8000-000000000012", caused_by_label="Take Shower")
    eh.emit_queue_idle(sim_info=info, caused_by="00000000-0000-4000-8000-000000000011", caused_by_label="Take Shower")
    assert [call[4] for call in calls] == [
        "queue_idle:00000000-0000-4000-8000-000000000011", "queue_idle:00000000-0000-4000-8000-000000000012", "queue_idle:00000000-0000-4000-8000-000000000011",
    ]
    assert calls[0] == (
        "queue_idle",
        {"caused_by": "00000000-0000-4000-8000-000000000011", "caused_by_label": "Take Shower"},
        info,
        False,
        "queue_idle:00000000-0000-4000-8000-000000000011",
    )

    body = _event_body(
        "queue_idle", calls[0][1], {"player_id": "player-00000000000000000000000000000001", "sim_id": "1"},
        dedupe_key=calls[0][4],
    )
    assert body["dedupe_key"] == "queue_idle:00000000-0000-4000-8000-000000000011"
    assert body["payload"]["caused_by"] == "00000000-0000-4000-8000-000000000011"


def test_finish_callback_wakes_once_after_queue_settles_idle(monkeypatch):
    import ai_sim_mod.available_actions as aa
    from ai_sim_mod import dispatch_coordinator

    emitted = []
    dispatch_coordinator.reset_for_test()
    registered = {}
    from interactions.interaction_finisher import FinishingType
    class IdleQueue:
        running = None

        def __len__(self):
            return 0

    idle_sim = types.SimpleNamespace(queue=IdleQueue())
    info = _Info("1", idle_sim)
    monkeypatch.setattr(aa, "_is_idle", lambda _sim: True)
    monkeypatch.setattr(aa.game_thread, "generation", lambda: 1)
    monkeypatch.setattr(aa.game_thread, "submit", lambda job, generation=None: job() or True)
    monkeypatch.setattr(
        eh,
        "emit_queue_idle",
        lambda sim_info=None, caused_by=None, caused_by_label=None:
            emitted.append((sim_info, caused_by, caused_by_label)) or True,
    )

    class Interaction:
        finishing_type = FinishingType.NATURAL

        def register_on_finishing_callback(self, callback):
            registered["callback"] = callback

        def unregister_on_finishing_callback(self, callback):
            registered.setdefault("unregistered", []).append(callback)

    aa._wire_finish_callback(
        types.SimpleNamespace(interaction=Interaction()), info, "00000000-0000-4000-8000-000000000042", "Take Shower"
    )
    registered["callback"](object())
    registered["callback"](object())
    assert emitted == []
    assert registered["unregistered"] == [registered["callback"]]
    dispatch_coordinator.acknowledge("00000000-0000-4000-8000-000000000042", has_menu=False)
    dispatch_coordinator.poll_on_sim_thread(1)

    assert emitted == [(info, "00000000-0000-4000-8000-000000000042", "Take Shower")]


def test_finish_callback_fails_closed_for_cancellation_or_unknown_outcome(monkeypatch):
    import ai_sim_mod.available_actions as aa
    from ai_sim_mod import dispatch_coordinator

    dispatch_coordinator.reset_for_test()
    callbacks = []
    unregistered = []
    emitted = []
    from interactions.interaction_finisher import FinishingType
    monkeypatch.setattr(aa.game_thread, "generation", lambda: 1)
    monkeypatch.setattr(aa.game_thread, "submit", lambda job, generation=None: job() or True)
    monkeypatch.setattr(
        eh, "emit_queue_idle", lambda **kwargs: emitted.append(kwargs) or True,
    )

    class Interaction:
        def __init__(self, finishing_type):
            self.finishing_type = finishing_type

        def register_on_finishing_callback(self, callback):
            callbacks.append(callback)

        def unregister_on_finishing_callback(self, callback):
            unregistered.append(callback)

    info = _Info("1", types.SimpleNamespace(queue=types.SimpleNamespace(running=None)))
    for dispatch_id, finishing_type in (
            ("00000000-0000-4000-8000-0000000000ca", FinishingType.CANCELED),
            ("00000000-0000-4000-8000-0000000000dd", object())):
        aa._wire_finish_callback(
            types.SimpleNamespace(interaction=Interaction(finishing_type)),
            info, dispatch_id, "Take Shower",
        )

    callbacks[0](object())
    callbacks[0](object())
    callbacks[1](object())
    dispatch_coordinator.acknowledge("00000000-0000-4000-8000-0000000000ca", has_menu=False)
    dispatch_coordinator.acknowledge("00000000-0000-4000-8000-0000000000dd", has_menu=False)

    assert emitted == []
    assert unregistered == callbacks
    assert dispatch_coordinator.register("00000000-0000-4000-8000-0000000000ca", info, "Retry", 1) is True
    assert dispatch_coordinator.register("00000000-0000-4000-8000-0000000000dd", info, "Retry", 1) is True


def test_finish_callback_degrades_without_an_exact_interaction_callback_contract():
    import ai_sim_mod.available_actions as aa

    aa._wire_finish_callback(types.SimpleNamespace(interaction=None), _Info("1"), "a", "Action")
    aa._wire_finish_callback(object(), _Info("1"), "a", "Action")
    aa._wire_finish_callback(
        types.SimpleNamespace(interaction=types.SimpleNamespace(
            register_on_finishing_callback=lambda _callback: None,
        )), _Info("1"), "a", "Action",
    )


def test_falsey_execute_result_is_not_reported_as_an_observed_act(monkeypatch):
    aop_module = types.ModuleType("interactions.aop")
    aop_module.AffordanceObjectPair = type("AffordanceObjectPair", (), {})
    monkeypatch.setitem(sys.modules, "interactions.aop", aop_module)
    captured = {}

    def fake_inject_to(_target, _name):
        def decorate(wrapper):
            captured["wrapper"] = wrapper
            return wrapper
        return decorate

    monkeypatch.setattr(eh._injector, "inject_to", fake_inject_to)
    assert eh.install() is True
    noticed = []
    monkeypatch.setattr(eh, "_notice_interaction", noticed.append)

    class FalseyResult:
        def __bool__(self):
            return False

    assert not captured["wrapper"](lambda *_a: FalseyResult(), object())
    assert noticed == []


def test_driven_sim_perceives_its_own_engine_autonomy(monkeypatch):
    actor = _WorldSim("Actor")
    actor_info = _Info("1", actor)
    eh.configure(driven_sims=lambda: [actor_info])
    monkeypatch.setattr(eh, "_describe", lambda *_a: _descriptor())
    emitted = []
    monkeypatch.setattr(eh, "emit", lambda etype, **kw: emitted.append((etype, kw)) or True)

    interaction = _Interaction(actor, autonomous=True)
    interaction.target = actor
    eh._notice_interaction(interaction)

    assert len(emitted) == 1
    assert emitted[0][1]["sim_info"] is actor_info
    assert emitted[0][1]["payload"]["autonomous"] is True
    assert emitted[0][1]["payload"]["to_me"] is False
    assert emitted[0][1]["urgent"] is False
    assert emitted[0][1]["payload"]["actor"] == {
        "sim_id": "999",
        "name": "Actor Sim",
    }
