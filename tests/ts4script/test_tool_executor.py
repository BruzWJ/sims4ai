"""Action-owner and tool-settlement contracts."""
from __future__ import annotations

import importlib
import json
import sys
import threading
import time
import types

import pytest
from ai_sim_mod import (
    driven,
    dynamic_actions,
    game_thread,
    life_actions,
    queued_actions,
    sim_context,
)

_DYNAMIC_WIRE_ID = "a" * 64
_LIFE_WIRE_ID = "b" * 64
_COOK_WIRE_ID = "c" * 64
_NAP_WIRE_ID = "d" * 64
_EAT_WIRE_ID = "e" * 64
_MISSING_WIRE_ID = "f" * 64


@pytest.fixture(autouse=True)
def _restore_shared_sim_context_module():
    yield
    importlib.reload(sim_context)


class MakeEspressoSuperInteraction:   # real affordances are tuned classes; __name__ is the label source
    guid64 = 1001


class _EnqueueResult:
    """EA's EnqueueResult, modelled from the shipped `event_testing.results` bytecode.

    It carries `(test_result, execute_result)` and exposes the queued interaction through an
    `interaction` PROPERTY that delegates to `execute_result.interaction` — so the nested field
    and the accessor are two paths to one value, not two shapes. Reading the accessor is the
    engine's own idiom (`AffordanceObjectPair.test_and_execute` returns this object).
    """
    __slots__ = ('execute_result', 'test_result')

    def __init__(self, test_result, execute_result):
        self.test_result = test_result
        self.execute_result = execute_result

    def __bool__(self):
        return bool(self.test_result and self.execute_result)

    @property
    def interaction(self):
        return self.execute_result.interaction


class _ExecuteResult:
    """EA's ExecuteResult: truthy on `result`, and where the interaction actually lives."""
    __slots__ = ('interaction', 'result')

    def __init__(self, result, interaction=None):
        self.result = result
        self.interaction = interaction

    def __bool__(self):
        return bool(self.result)


def _enqueue_result(test_result, interaction=None):
    """The one EnqueueResult EA returns from both aop.test_and_execute and
    Sim.push_super_affordance; the doubles must never disagree about its shape."""
    return _EnqueueResult(
        test_result,
        _ExecuteResult(True, interaction) if test_result else _ExecuteResult(False),
    )


class _AOP:
    """The exact public AffordanceObjectPair fields used by the target EA build."""
    def __init__(
            self, aff, target, *, parameters=None,
            super_affordance=None, super_interaction=None):
        if not hasattr(aff, "potential_pie_menu_sub_interactions_gen"):
            aff.potential_pie_menu_sub_interactions_gen = classmethod(
                lambda _cls, _target, _context, _scoring_gsi_handler=None, **_kwargs: (),
            )
        aff.allow_user_directed = True
        self.affordance = aff
        self.target = target
        self.super_affordance = aff if super_affordance is None else super_affordance
        self.super_interaction = super_interaction
        self.interaction_parameters = parameters or {}

    def test(self, context):
        if (self.super_interaction is not None
                and type(getattr(self.super_interaction, "id", None)) is not int):
            return False
        return context.sim._test_aop(self, context)

    def test_and_execute(self, context):
        test_result = self.test(context)
        return _enqueue_result(
            test_result,
            context.sim._enqueue_aop(self, context) if test_result else None,
        )


class _SimInstance:
    def __init__(self, pushed, *, tests=None):
        self.id = 1234
        self.inventory_component = None
        self.queue = []
        self._pushed = pushed
        self._tests = list(tests or (True,))
        self.test_calls = []
        self.executed_aops = []
        self.queued = []

    def _test_aop(self, aop, ctx):
        self.test_calls.append((
            aop.affordance, aop.target, ctx, dict(aop.interaction_parameters),
        ))
        return self._tests.pop(0) if len(self._tests) > 1 else self._tests[0]

    def _execute_aop(self, aop, ctx):
        self.executed_aops.append(aop)
        self._pushed.append((
            aop.affordance, aop.target, ctx, dict(aop.interaction_parameters),
        ))

    def _enqueue_aop(self, aop, context):
        self._execute_aop(aop, context)
        base = sys.modules[
            "interactions.base.super_interaction"
        ].SuperInteraction
        interaction = base(aop, context)
        interaction.aop = aop
        interaction.affordance = aop.affordance
        interaction.target = aop.target
        interaction.context = context
        interaction.interaction_parameters = dict(aop.interaction_parameters)
        interaction.super_interaction = aop.super_interaction
        self.queue.append(interaction)
        self.queued.append(interaction)
        return interaction

    def test_super_affordance(self, affordance, target, context, **parameters):
        aop = types.SimpleNamespace(
            affordance=affordance,
            target=target,
            interaction_parameters=parameters,
        )
        return self._test_aop(aop, context)

    def push_super_affordance(self, affordance, target, context, **parameters):
        aop = types.SimpleNamespace(
            affordance=affordance,
            target=target,
            interaction_parameters=parameters,
        )
        test_result = self._test_aop(aop, context)
        if not test_result:
            return _enqueue_result(False)
        self._execute_aop(aop, context)
        base = sys.modules[
            "interactions.base.super_interaction"
        ].SuperInteraction
        try:
            is_capability = issubclass(affordance, base)
        except TypeError:
            is_capability = False
        interaction = (
            affordance(None, context, **parameters)
            if is_capability else base(None, context)
        )
        self.queue.append(interaction)
        self.queued.append(interaction)
        return _enqueue_result(True, interaction)

    def potential_phone_interactions(self, ctx):
        return iter(())

    def potential_interactions(self, ctx):
        return iter(())


def _wire_response(request_id, tool_calls):
    return {
        "request_id": request_id,
        "reply": "",
        "provider": "drive",
        "tool_calls": tool_calls,
        "decision": "act" if tool_calls else "noop",
    }


def _stub_game(monkeypatch, *, objects):
    """Stub the Sims 4 modules the enumerator/executor touch."""
    services = types.ModuleType("services")
    services.object_manager = staticmethod(lambda: type(
        "M", (), {"get_valid_objects_gen": lambda self: iter(objects)}
    )())
    services.get_club_service = staticmethod(lambda: None)
    monkeypatch.setitem(sys.modules, "services", services)
    monkeypatch.setitem(sys.modules, "sims", types.ModuleType("sims"))
    ssi = types.ModuleType("sims.sim_info")
    ssi.SimInfo = type("SI", (), {})
    monkeypatch.setitem(sys.modules, "sims.sim_info", ssi)

    # Model the named Sims 4 contracts with opaque values. Tests must assert the semantic enum
    # members, never locally invented integer layouts.
    ic = types.ModuleType("interactions.context")
    class Ctx:
        SOURCE_SCRIPT_WITH_USER_INTENT = object()

        def __init__(self, sim, source, priority, **kwargs):
            self.sim = sim
            self.source = source
            self.priority = priority
            self.insert_strategy = kwargs.get("insert_strategy")
            self.run_priority = kwargs.get("run_priority")
            self.pick = kwargs.get("pick")
            self.group_id = kwargs.get("group_id")

    ic.InteractionContext = Ctx
    ic.QueueInsertStrategy = type("QIS", (), {"NEXT": object()})
    monkeypatch.setitem(sys.modules, "interactions", types.ModuleType("interactions"))
    monkeypatch.setitem(sys.modules, "interactions.context", ic)
    pr = types.ModuleType("interactions.priority")
    pr.Priority = type("P", (), {"High": object(), "Critical": object()})
    monkeypatch.setitem(sys.modules, "interactions.priority", pr)
    finisher = types.ModuleType("interactions.interaction_finisher")
    finisher.FinishingType = type(
        "FinishingType", (), {"NATURAL": object(), "CANCELED": object()}
    )
    monkeypatch.setitem(sys.modules, "interactions.interaction_finisher", finisher)

    base_package = types.ModuleType("interactions.base")
    super_module = types.ModuleType("interactions.base.super_interaction")

    class SuperInteraction:
        def __init__(self, _aop=None, _context=None, **parameters):
            self.interaction_parameters = parameters
            self.finishing_type = None
            self._finishing_callbacks = []

        def register_on_finishing_callback(self, callback):
            self._finishing_callbacks.append(callback)

        def unregister_on_finishing_callback(self, callback):
            self._finishing_callbacks.remove(callback)

        def _exited_pipeline(self, *_args, **_kwargs):
            return None

        def kill(self):
            self.killed = True
            return True

        def run(self):
            result = True
            run = getattr(self, "_run_interaction_gen", None)
            if callable(run):
                generator = run(None)
                try:
                    while True:
                        next(generator)
                except StopIteration as stopped:
                    result = stopped.value
            self._exited_pipeline()
            self.finishing_type = (
                finisher.FinishingType.NATURAL
                if result else finisher.FinishingType.CANCELED
            )
            for callback in tuple(self._finishing_callbacks):
                callback(self)
            return result

    super_module.SuperInteraction = SuperInteraction
    tuningless = types.ModuleType("interactions.base.tuningless_interaction")
    tuningless.create_tuningless_superinteraction = lambda _affordance: None
    base_package.super_interaction = super_module
    base_package.tuningless_interaction = tuningless
    monkeypatch.setitem(sys.modules, "interactions.base", base_package)
    monkeypatch.setitem(sys.modules, "interactions.base.super_interaction", super_module)
    monkeypatch.setitem(
        sys.modules, "interactions.base.tuningless_interaction", tuningless,
    )

    sims4 = sys.modules.get("sims4") or types.ModuleType("sims4")
    sims4_tuning = types.ModuleType("sims4.tuning")
    tuning_instances = types.ModuleType("sims4.tuning.instances")

    def lock_instance_tunables(affordance, **fields):
        for name, value in fields.items():
            setattr(affordance, name, value)

    tuning_instances.lock_instance_tunables = lock_instance_tunables
    sims4.tuning = sims4_tuning
    sims4_tuning.instances = tuning_instances
    monkeypatch.setitem(sys.modules, "sims4", sims4)
    monkeypatch.setitem(sys.modules, "sims4.tuning", sims4_tuning)
    monkeypatch.setitem(sys.modules, "sims4.tuning.instances", tuning_instances)


def _sim_info(sim_instance):
    return type("SI", (), {
        "first_name": "Bella", "last_name": "Goth", "sim_id": 1234, "age": "ADULT",
        "career_tracker": None,
        "get_sim_instance": staticmethod(lambda: sim_instance),
    })()


def _runtime(monkeypatch, *, objects=()):
    _stub_game(monkeypatch, objects=objects)
    import ai_sim_mod.available_actions as aa
    import ai_sim_mod.dispatch_coordinator as coordinator
    import ai_sim_mod.game_thread as gt
    import ai_sim_mod.tool_executor as te
    te.clear_runtime_state()
    gt.stop()
    gt._GENERATION += 1
    gt._ACTIVE = True
    gt._SIM_THREAD_IDENT = threading.get_ident()
    coordinator.clear()
    importlib.reload(sim_context)
    sim_context._capture_location = lambda *_args: {
        "perception": {"current": None, "map": []},
        "complete": True,
        "targets": (),
    }
    importlib.reload(queued_actions)
    importlib.reload(dynamic_actions)
    importlib.reload(life_actions)
    life_actions.calendar_actions.enumerate_plans = lambda _info: ([], [])
    importlib.reload(aa)
    importlib.reload(te)
    te.driven.clear()
    te.capture.reset_for_test()
    capture_session_id = te.capture.begin(gt.generation())
    te.capture.activate(gt.generation(), capture_session_id)
    return aa, te, gt


def _execute_tool(te, name, args, sim_info):
    dispatch_id = "00000000-0000-4000-8000-000000000201"
    envelope = _execute_batch(te, [
        {"id": dispatch_id, "name": name, "args": args},
    ], sim_info=sim_info)
    return envelope["results"][dispatch_id]


def _publish(te, sim_info, generation, request_id):
    return te.capture.publish(
        te.sim_context.wire_sim_id(sim_info),
        generation,
        request_id,
        lambda _identity, _committed: True,
    )


def _execute_batch(
        te, calls, sim_info,
        request_id="00000000-0000-4000-8000-000000000001"):
    validated = te._validate_tool_calls(calls)
    generation = te.game_thread.generation()
    control_epoch = _enable_response_loop(te, sim_info)
    capture_identity = _publish(te, sim_info, generation, request_id)
    batch = te._start_validated_batch(
        validated,
        sim_info=sim_info,
        generation=generation,
        control_epoch=control_epoch,
        request_id=request_id,
        **capture_identity,
    )
    if batch["active"] is None:
        return batch

    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        te.game_thread._drain()
        _drain(sim_info)
        if te._poll_validated_batch(
                batch, sim_info, generation, control_epoch,
                capture_identity["capture_session_id"],
                capture_identity["capture_sequence"],
                request_id):
            return batch
        time.sleep(0.001)
    raise AssertionError("tool execution did not cross the fake game queue")


def _enable_response_loop(te, sim_info, control_epoch=7):
    te.driven.replace_from_household_response({
        "player_id": "player-" + "1" * 32,
        "sims": [{
            "sim_id": str(sim_info.sim_id),
            "status": "enabled",
            "control_epoch": control_epoch,
        }],
    })
    return control_epoch


def _run_response_loop(
        te, response, request_id, drain_interactions=True, **kwargs):
    if "capture_session_id" not in kwargs:
        kwargs.update(_publish(
            te,
            kwargs["sim_info"],
            kwargs["generation"],
            request_id,
        ))
    completed = threading.Event()
    outcome = {}

    def _run():
        try:
            outcome["value"] = te.run_response_loop(
                response, request_id, **kwargs,
            )
        except BaseException as exc:
            outcome["error"] = exc
        finally:
            completed.set()

    worker = threading.Thread(target=_run)
    worker.start()
    sim_info = kwargs.get("sim_info")
    deadline = time.monotonic() + 3.0
    while not completed.is_set() and time.monotonic() < deadline:
        te.game_thread._drain()
        if drain_interactions:
            _drain(sim_info)
        completed.wait(0.001)
    worker.join(0.1)
    assert completed.is_set(), "response settlement did not complete"
    if "error" in outcome:
        raise outcome["error"]
    return outcome["value"]


def _completed_batch(calls, results=None, idle_state=None):
    return {
        "calls": list(calls),
        "results": (
            {call["id"]: {"status": "acted"} for call in calls}
            if results is None else results
        ),
        "cursor": len(calls),
        "active": None,
        "idle_state": idle_state,
    }


def _pending_batch(calls, deferred):
    return {
        "calls": list(calls),
        "results": {},
        "cursor": 0,
        "active": (calls[0], deferred),
        "idle_state": None,
    }


def _empty_idle_state(info):
    health = {"status": "ready", "reasons": []}
    return {
        "sim_context": {"sim_id": str(info.sim_id)},
        "available_actions": {
            "dynamic": {"entries": [], "health": health},
            "life": {"entries": [], "health": dict(health)},
        },
    }


def _live_capture(monkeypatch, aa, te):
    """Capture over the LIVE sources, so a batch's idle_state carries the real menu."""
    monkeypatch.setattr(
        te.decision_snapshot,
        "capture",
        lambda info, fresh=False, continuation_id=None: {
            "sim_context": {"sim_id": str(info.sim_id)},
            **aa.snapshot(
                info,
                te.sim_context.capture_decision_sources(info),
                fresh=fresh,
                continuation_id=continuation_id,
            ),
        },
    )


def _submit_deferred_batch(
        monkeypatch, te, response, sim_info, generation, control_epoch, deferred,
        completed=None, capture_identity=None):
    started = threading.Event()
    monkeypatch.setattr(
        te,
        "_start_validated_batch",
        lambda calls, **_kwargs: started.set() or _pending_batch(calls, deferred),
    )
    capture_identity = (
        _publish(te, sim_info, generation, response["request_id"])
        if capture_identity is None else capture_identity
    )
    handle = te.submit_response(
        response, response["request_id"], sim_info=sim_info,
        generation=generation, control_epoch=control_epoch, completed=completed,
        **capture_identity,
    )
    assert started.wait(1.0)
    return handle


def _execute_action(aa, sim_info, action_id, dispatch_id, preempt=False):
    args = {"action_id": action_id, "reason": "test", "preempt": preempt}
    resolver = aa.prepare(sim_info, args)
    generation, control_epoch = _current_fence(sim_info)
    result = aa.execute(
        sim_info, resolver, dispatch_id, args, generation, control_epoch,
        lambda operation: operation(),
    )
    _drain(sim_info)
    if isinstance(result, queued_actions.DeferredResult):
        return result.poll()
    return result


def _execute_owned_action(owner, sim_info, resolver, dispatch_id, preempt=False):
    args = {"action_id": "owner-test", "reason": "test", "preempt": preempt}
    generation, control_epoch = _current_fence(sim_info)
    result = owner.execute(
        sim_info,
        resolver,
        dispatch_id,
        args,
        generation,
        control_epoch,
        lambda operation: operation(),
    )
    _drain(sim_info)
    if isinstance(result, queued_actions.DeferredResult):
        return result.poll()
    return result


def _current_fence(sim_info, control_epoch=7):
    driven.replace_from_household_response({
        "player_id": "player-" + "1" * 32,
        "sims": [{
            "sim_id": str(sim_info.sim_id),
            "status": "enabled",
            "control_epoch": control_epoch,
        }],
    })
    return game_thread.generation(), control_epoch


def _drain(sim_info):
    if sim_info is None:
        return
    sim = sim_info.get_sim_instance()
    for interaction in tuple(getattr(sim, "queued", ())):
        interaction.run()
        sim.queued.remove(interaction)
        if interaction in sim.queue:
            sim.queue.remove(interaction)


def _snapshot(aa, sim_info, fresh=False, sources=None):
    sources = sources or sim_context.capture_decision_sources(sim_info)
    return aa.snapshot(sim_info, sources, fresh=fresh)


def _entries(snapshot, owner):
    return snapshot["available_actions"][owner]["entries"]


def _all_entries(snapshot):
    return [
        entry
        for owner in ("dynamic", "life")
        for entry in _entries(snapshot, owner)
    ]


def _owner_snapshot(owner, sim_info, sources=None):
    sources = sources or sim_context.capture_decision_sources(sim_info)
    state = owner.snapshot(sim_info, sources)
    actions = [entry for entry, _resolver in state["entries"]]
    resolvers = {
        entry["id"]: resolver
        for entry, resolver in state["entries"]
    }
    return actions, resolvers, state["health"]


def _offered_action(aa, sim_info, kind):
    actions = _all_entries(_snapshot(aa, sim_info, fresh=True))
    for action in actions:
        prepared = aa.prepare(sim_info, {"action_id": action["id"]})
        if prepared is None:
            continue
        _owner, resolver = prepared
        if resolver["kind"] == kind:
            return action, resolver
    raise AssertionError(f"action kind was not offered: {kind}")


def _body_call(dispatch_id, action_id=_DYNAMIC_WIRE_ID):
    return {
        "id": dispatch_id, "name": "act",
        "args": {"action_id": action_id, "reason": "", "preempt": False},
    }


def test_dispatch_contract_rejects_invalid_batches_before_execution(monkeypatch):
    _aa, te, _gt = _runtime(monkeypatch)
    request_id = "00000000-0000-4000-8000-000000000200"
    first = "00000000-0000-4000-8000-000000000211"
    second = "00000000-0000-4000-8000-000000000212"
    valid = _body_call(first)
    te._validate_tool_call(valid)
    te._validate_tool_call(_body_call(first, _LIFE_WIRE_ID))
    def aspiration(dispatch_id, name):
        return {
            "id": dispatch_id, "name": "set_aspiration", "args": {"aspiration": name},
        }
    duplicate_aspirations = _wire_response(request_id, [])
    duplicate_aspirations["tool_calls"] = [
        aspiration(first, "creative"), aspiration(second, "athletic"),
    ]
    mismatched = _wire_response(request_id, [_body_call(first)])
    mismatched["decision"] = "noop"
    gated = _wire_response(request_id, [])
    gated["decision"] = "off_lot"
    assert te._validate_response(gated, request_id) is gated
    gated["tool_calls"] = [_body_call(first)]
    bad_first = _body_call(first)
    bad_first["args"].pop("action_id")
    cases = [
        (lambda: te._validate_tool_call({"id": first, "name": "nope", "args": {}}),
         "unknown tool"),
        (lambda: te._validate_tool_call({**valid, "args": {}}), "invalid act arguments"),
        (lambda: te._validate_tool_call({**valid, "id": None}), "non-UUID dispatch id"),
        (lambda: te._validate_tool_call({
            **valid, "args": {**valid["args"], "priority": "high"},
        }), "invalid act arguments"),
        (lambda: te._validate_tool_call(
            _body_call(first, "A" * 64)
        ), "invalid act arguments"),
        (lambda: te._validate_tool_calls([_body_call(first), _body_call(second)]),
         "more than one body tool call"),
        (lambda: te._validate_response(duplicate_aspirations, request_id),
         "more than one set_aspiration"),
        (lambda: te._validate_tool_calls([
            _body_call(first), aspiration(second, "creative"),
        ]), "non-body tool after the body tool"),
        (lambda: te._validate_response(mismatched, request_id), "decision"),
        (lambda: te._validate_response(gated, request_id), "decision"),
        (lambda: te._validate_tool_calls([bad_first, _body_call(second)]),
         "invalid act arguments"),
    ]
    for invoke, message in cases:
        with pytest.raises(te.http_client.ControlPlaneError, match=message) as error:
            invoke()
        assert error.value.code == "INVALID_RESPONSE"


def test_batch_reproves_epoch_before_owner_execution(monkeypatch):
    aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    checks = iter((True, True, False))
    prepared = []
    executed = []
    monkeypatch.setattr(te.driven, "is_current", lambda *_args: next(checks))
    monkeypatch.setattr(
        aa, "prepare", lambda *_args: prepared.append(True) or {},
    )
    monkeypatch.setattr(
        aa, "execute", lambda *_args: executed.append(True) or {"status": "acted"},
    )
    request_id = "00000000-0000-4000-8000-000000000214"
    capture_identity = _publish(te, info, gt.generation(), request_id)

    with pytest.raises(te.http_client.ControlPlaneError) as revoked:
        te._start_validated_batch(
            [_body_call("00000000-0000-4000-8000-000000000213")],
            info, gt.generation(), control_epoch,
            capture_identity["capture_session_id"],
            capture_identity["capture_sequence"],
            request_id,
        )

    assert revoked.value.code == "CONTROL_REVOKED"
    assert prepared == [True]
    assert executed == []


@pytest.mark.parametrize("aspiration_status", [
    "acted", "failed", "gone", "unavailable", None,
])
def test_mixed_batch_settles_aspiration_before_starting_the_body(
        monkeypatch, aspiration_status):
    aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    request_id = "00000000-0000-4000-8000-000000000215"
    aspiration_id = "00000000-0000-4000-8000-000000000216"
    body_id = "00000000-0000-4000-8000-000000000217"
    deferred = queued_actions.DeferredResult(gt.generation())
    canceled = []
    if aspiration_status is None:
        assert deferred.bind_cancel(lambda: canceled.append(True) or True)
    idle_state = _empty_idle_state(info)
    order = []
    monkeypatch.setattr(te.aspiration_tool, "prepare", lambda *_args: object())
    monkeypatch.setattr(
        te.aspiration_tool,
        "execute",
        lambda *_args: order.append("aspiration") or deferred,
    )
    monkeypatch.setattr(aa, "prepare", lambda *_args: object())
    monkeypatch.setattr(
        aa,
        "execute",
        lambda *_args: order.append("body") or {"status": "acted"},
    )
    monkeypatch.setattr(
        te.sim_context, "queue_state", lambda _info: {"is_idle": True},
    )
    monkeypatch.setattr(
        te.decision_snapshot,
        "capture",
        lambda _info, fresh=False, continuation_id=None: idle_state,
    )
    capture_identity = _publish(te, info, gt.generation(), request_id)
    batch = te._start_validated_batch(
        te._validate_tool_calls([
            {
                "id": aspiration_id,
                "name": "set_aspiration",
                "args": {"aspiration": "Creative"},
            },
            _body_call(body_id),
        ]),
        info,
        gt.generation(),
        control_epoch,
        capture_identity["capture_session_id"],
        capture_identity["capture_sequence"],
        request_id,
    )

    def poll():
        return te._poll_validated_batch(
            batch,
            info,
            gt.generation(),
            control_epoch,
            capture_identity["capture_session_id"],
            capture_identity["capture_sequence"],
            request_id,
        )

    assert order == ["aspiration"]
    assert batch["results"] == {}
    assert batch["idle_state"] is None
    if aspiration_status is None:
        _publish(
            te,
            info,
            gt.generation(),
            "00000000-0000-4000-8000-000000000229",
        )
        assert poll()
    else:
        assert not poll()
        deferred.settle({"status": aspiration_status})
        assert poll()
    if aspiration_status is None:
        assert order == ["aspiration"]
        assert canceled == [True]
        assert batch["results"][aspiration_id]["status"] == "unavailable"
        assert batch["results"][body_id]["status"] == "unavailable"
        assert batch["idle_state"] is None
    else:
        assert order == ["aspiration", "body"]
        assert batch["results"][aspiration_id] == {"status": aspiration_status}
        assert batch["results"][body_id] == {"status": "acted"}
        assert batch["idle_state"] == idle_state


def test_decision_snapshot_materializes_shared_live_sources_once(monkeypatch):
    class UseApple:
        guid64 = 301

    item = types.SimpleNamespace(
        id=7, catalog_name="Apple", current_value=3, non_deletable_by_user=False,
        stack_count=lambda: 1,
    )
    item.potential_interactions = lambda _context: iter((_AOP(UseApple, item),))
    nearby = type("Table", (), {"id": 8})()
    nearby.potential_interactions = lambda _context: iter((_AOP(UseApple, nearby),))
    calls = {"inventory": 0, "objects": 0}

    class Inventory:
        def __iter__(self):
            calls["inventory"] += 1
            if calls["inventory"] > 1:
                raise AssertionError("inventory was materialized twice")
            return iter((item,))

    _aa, te, _gt = _runtime(monkeypatch)
    sim = _SimInstance([])
    sim.inventory_component = Inventory()
    manager = types.SimpleNamespace(get_valid_objects_gen=lambda: (
        calls.__setitem__("objects", calls["objects"] + 1) or iter((nearby,))
    ))
    monkeypatch.setattr(sim_context.services, "object_manager", lambda: manager, raising=False)
    monkeypatch.setattr(sim_context, "_get_needs", lambda _info: {})
    seen = []
    monkeypatch.setattr(sim_context, "_capture_location", lambda _sim, objects, complete: (
        seen.append((objects, complete)) or {
            "perception": {"current": None, "map": []}, "complete": complete, "targets": (),
        }
    ))

    state = te.decision_snapshot.capture(_sim_info(sim), fresh=True)

    assert calls == {"inventory": 1, "objects": 1}
    assert seen == [((nearby,), True)]
    assert state["sim_context"]["inventory"] == [{"name": "Apple", "count": 1, "value": 3}]
    assert set(state["available_actions"]) == {"dynamic", "life"}
    assert _entries(state, "dynamic")
    assert any(action["category"] == "inventory" for action in _entries(state, "life"))
    assert all("owner" not in action for action in _all_entries(state))


def test_dynamic_scan_orders_phone_then_self_then_other_objects_once(monkeypatch):
    calls = []

    class Phone:
        guid64 = 311

    class SelfAction:
        guid64 = 312

    class ObjectAction:
        guid64 = 313

    class Sim(_SimInstance):
        def potential_phone_interactions(self, context):
            calls.append("phone")
            return iter((_AOP(Phone, self),))

        def potential_interactions(self, context):
            calls.append("self")
            return iter((_AOP(SelfAction, self),))

    class Target:
        id = 99

        def potential_interactions(self, context):
            calls.append("object")
            return iter((_AOP(ObjectAction, self),))

    sim = Sim([])
    target = Target()
    aa, _te, _gt = _runtime(monkeypatch, objects=[sim, target, sim])

    labels = [
        action["label"]
        for action in _entries(_snapshot(aa, _sim_info(sim)), "dynamic")
    ]

    assert calls == ["phone", "self", "object"]
    assert labels == ["Phone", "Self Action", "Object Action"]


def test_snapshot_omits_objects_without_the_exact_menu_contract(monkeypatch):
    sim = _SimInstance([])
    obj = type("EspressoMachine", (), {"_super_affordances": (MakeEspressoSuperInteraction,)})()
    aa, _te, _gt = _runtime(monkeypatch, objects=[obj])

    snapshot = _snapshot(aa, _sim_info(sim))

    actions = _entries(snapshot, "dynamic")
    # Private super-affordances lose AOP parameters and SI relationships. They must not be guessed.
    health = snapshot["available_actions"]["dynamic"]["health"]
    assert health["status"] == "partial"
    assert "potential_interactions_unavailable" in health["reasons"]
    assert actions == []


def test_act_unavailable_when_id_not_in_menu(monkeypatch):
    _aa, te, _gt = _runtime(monkeypatch)
    out = _execute_tool(
        te,
        "act",
        {"action_id": _MISSING_WIRE_ID, "reason": "", "preempt": False},
        _sim_info(_SimInstance([])),
    )
    assert out["status"] == "unavailable", out


def test_action_id_stays_stable_and_resolvable_across_snapshots(monkeypatch):
    sim = _SimInstance([])
    class EspressoMachine:
        id = 42
        def potential_interactions(self, _context):
            return iter((_AOP(MakeEspressoSuperInteraction, self),))
    obj = EspressoMachine()
    aa, _te, _gt = _runtime(monkeypatch, objects=[obj])
    first = _entries(_snapshot(aa, _sim_info(sim)), "dynamic")
    second = _entries(_snapshot(aa, _sim_info(sim), fresh=True), "dynamic")
    assert first[0]["id"] == second[0]["id"]
    assert aa.prepare(_sim_info(sim), {"action_id": first[0]["id"]}) is not None


def test_act_reports_gone_when_revalidation_fails(monkeypatch):
    # The world moved: the affordance was valid when enumerated but fails the re-test at execute.
    sim = _SimInstance([], tests=(True, False))
    class EspressoMachine:
        id = 42
        def __init__(self):
            self.inventory_component = None
            self.aop = _AOP(MakeEspressoSuperInteraction, self)
        def potential_interactions(self, _context):
            return iter((self.aop,))
    obj = EspressoMachine()
    aa, te, _gt = _runtime(monkeypatch, objects=[obj])
    actions = _entries(_snapshot(aa, _sim_info(sim)), "dynamic")
    out = _execute_batch(te, [{
        "id": "00000000-0000-4000-8000-000000000203",
        "name": "act",
        "args": {
            "action_id": actions[0]["id"], "reason": "drink coffee", "preempt": False,
        },
    }], sim_info=_sim_info(sim))["results"][
        "00000000-0000-4000-8000-000000000203"
    ]
    assert out["status"] == "gone"
    assert sim._pushed == []                   # never pushed an affordance that failed revalidation


def test_describe_is_the_same_derivation_the_action_menu_uses(monkeypatch):
    """Menu, event, and execution retain the exact mixer-parent AOP."""
    sim = _SimInstance([])
    parameters = {"recipe_id": 314}

    class MixerLeaf:
        guid64 = 99123

    class ParentAffordance:
        guid64 = 99124

    class Dinosaur:
        id = 42

        def __init__(self):
            self.parents = (
                types.SimpleNamespace(id=701),
                types.SimpleNamespace(id=702),
            )
            self.aops = tuple(
                _AOP(
                    MixerLeaf,
                    self,
                    parameters=parameters,
                    super_affordance=ParentAffordance,
                    super_interaction=parent,
                )
                for parent in self.parents
            )

        def potential_interactions(self, context):
            self.context = context
            return iter(self.aops)

    obj = Dinosaur()
    _aa, _te, _gt = _runtime(monkeypatch, objects=[obj])
    info = _sim_info(sim)
    actions, resolvers, health = _owner_snapshot(dynamic_actions, info)
    first, second = obj.aops
    first_id = dynamic_actions.describe(first, obj.context)["id"]
    second_id = dynamic_actions.describe(second, obj.context)["id"]
    executed = dynamic_actions.describe_executed(types.SimpleNamespace(
        aop=first,
        affordance=MixerLeaf,
        target=obj,
        context=obj.context,
        interaction_parameters=dict(parameters),
    ))

    assert health["status"] == "ready"
    assert {action["id"] for action in actions} == {first_id, second_id}
    assert executed == next(action for action in actions if action["id"] == first_id)
    assert _execute_owned_action(
        dynamic_actions,
        info,
        resolvers[first_id],
        "00000000-0000-4000-8000-000000000224",
    ) == {"status": "acted"}
    assert sim.executed_aops == [first]
    assert dynamic_actions.describe_executed(types.SimpleNamespace(
        aop=first,
        affordance=MixerLeaf,
        target=obj,
        context=obj.context,
        interaction_parameters={"recipe_id": 315},
    )) is None
    obj.parents[1].id = None
    assert _execute_owned_action(
        dynamic_actions,
        info,
        resolvers[second_id],
        "00000000-0000-4000-8000-000000000225",
    ) == {"status": "gone"}


def _stub_aspiration_manager(monkeypatch, tracks):
    """Stub services.get_instance_manager for ASPIRATION_TRACK, returning `tracks` (name -> track)."""
    services = sys.modules["services"]
    class _Mgr:
        def __init__(self):
            self.types = {i: track for i, track in enumerate(tracks)}
    services.get_instance_manager = staticmethod(lambda _t: _Mgr())
    res = sys.modules.get("sims4.resources") or types.ModuleType("sims4.resources")
    resource_types = getattr(res, "Types", types.SimpleNamespace())
    resource_types.ASPIRATION_TRACK = 1
    res.Types = resource_types
    sims4 = sys.modules.get("sims4") or types.ModuleType("sims4")
    sims4.resources = res
    monkeypatch.setitem(sys.modules, "sims4", sims4)
    monkeypatch.setitem(sys.modules, "sims4.resources", res)
    import ai_sim_mod.sim_context as sim_context
    monkeypatch.setattr(sim_context, "services", services)
    monkeypatch.setattr(sim_context.sims4, "resources", res, raising=False)


def test_set_aspiration_writes_primary_aspiration(monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    track = type("AspirationTrack_Author", (), {"is_valid_for_sim": staticmethod(lambda _s: True)})
    _stub_aspiration_manager(monkeypatch, [track])
    sim = _SimInstance([])

    class SI:
        sim_id = 1234

        def __init__(self):
            self._primary_aspiration = None
            self.write_thread = None

        @staticmethod
        def get_sim_instance():
            return sim

        @property
        def primary_aspiration(self):
            return self._primary_aspiration

        @primary_aspiration.setter
        def primary_aspiration(self, value):
            self.write_thread = threading.get_ident()
            self._primary_aspiration = value

    si = SI()
    out = _execute_tool(
        te, "set_aspiration", {"aspiration": "AspirationTrack_Author"}, si
    )
    assert out["status"] == "acted"
    assert si.primary_aspiration is track
    assert si.write_thread == gt.sim_thread_ident()


@pytest.mark.parametrize("known", [True, False])
def test_set_aspiration_rejects_invalid_or_unknown_track(monkeypatch, known):
    _aa, te, _gt = _runtime(monkeypatch)
    track = type("AspirationTrack_Adult", (), {"is_valid_for_sim": staticmethod(lambda _s: False)})
    _stub_aspiration_manager(monkeypatch, [track] if known else [])

    class SI:
        sim_id = 1234
        primary_aspiration = "unchanged"
        get_sim_instance = staticmethod(lambda: None)
    si = SI()
    out = _execute_tool(
        te, "set_aspiration",
        {"aspiration": "AspirationTrack_Adult" if known else "Nope"}, si,
    )
    assert out["status"] == "failed"
    assert si.primary_aspiration == "unchanged"


def _vec(x):
    return type("V", (), {"x": float(x), "z": 0.0})()


def test_submenu_uses_immediate_dispatch_scoped_idle_continuations(monkeypatch):
    # Lowercase `pieMenuCategory_`, which is how every one of the game's own categories is named.
    soup_category = type("pieMenuCategory_Soup", (), {})
    cake_category = type("pieMenuCategory_Cake", (), {})

    class Recipe:
        guid64 = 2101
        get_name = staticmethod(lambda _target, _context, recipe=None: f"Cook {recipe}")
        get_pie_menu_category = staticmethod(
            lambda recipe=None: soup_category if recipe == "soup" else cake_category
        )

    class Choice:
        guid64 = 2100

        @classmethod
        def potential_pie_menu_sub_interactions_gen(cls, target, context, _gsi=None, **parameters):
            target.expansion = parameters
            target.leaves = tuple(
                _AOP(Recipe, target, parameters={"recipe": recipe})
                for recipe in ("soup", "cake")
            )
            return tuple((leaf, object()) for leaf in target.leaves)

    class BrokenChoice:
        guid64 = 2102

        @classmethod
        def potential_pie_menu_sub_interactions_gen(cls, *_args, **_kwargs):
            raise RuntimeError("picker failed")

    class Station:
        def __init__(self, ident, affordance):
            self.id = ident
            self.affordance = affordance

        def potential_interactions(self, _context):
            return iter((_AOP(self.affordance, self, parameters={"surface": "object"}),))

    station = Station(56, Choice)
    objects = [station]
    sim = _SimInstance([])
    aa, _te, _gt = _runtime(monkeypatch, objects=objects)
    _live_capture(monkeypatch, aa, _te)
    snapshot = _snapshot(aa, _sim_info(sim))
    labels = {
        action["label"]: action
        for action in _entries(snapshot, "dynamic")
    }
    assert set(labels) == {"Choice"}
    assert not hasattr(station, "expansion")

    dispatch_id = "00000000-0000-4000-8000-000000000206"
    opened = _execute_batch(_te, [{
        "id": dispatch_id,
        "name": "act",
        "args": {
            "action_id": labels["Choice"]["id"],
            "reason": "choose a recipe",
            "preempt": False,
        },
    }],
        sim_info=_sim_info(sim),
        request_id="00000000-0000-4000-8000-000000000002",
    )
    leaves = {
        action["label"]: action
        for action in _entries(opened["idle_state"], "dynamic")
    }

    assert opened["results"] == {dispatch_id: {"status": "opened"}}
    assert set(leaves) == {"Cook soup", "Cook cake"}
    assert sim._pushed == []
    assert dispatch_id not in aa._receipt_callbacks
    assert leaves["Cook soup"]["id"] != leaves["Cook cake"]["id"]
    assert leaves["Cook soup"]["category"] == "soup"
    assert leaves["Cook cake"]["category"] == "cake"
    assert station.expansion == {"surface": "object"}
    out = _execute_action(
        aa, _sim_info(sim), leaves["Cook cake"]["id"],
        dispatch_id="00000000-0000-4000-8000-000000000207", preempt=False,
    )
    assert out["status"] == "acted"
    assert sim._pushed[0][0:2] == (Recipe, station)
    assert sim._pushed[0][3] == {"recipe": "cake"}

    objects[:] = [Station(57, BrokenChoice)]
    aa._last_snapshot.clear()
    broken = _snapshot(aa, _sim_info(sim))
    broken_action = next(
        action for action in _entries(broken, "dynamic")
        if action["label"] == "Broken Choice"
    )
    failed_id = "00000000-0000-4000-8000-000000000208"
    failed = _execute_batch(_te, [{
        "id": failed_id,
        "name": "act",
        "args": {
            "action_id": broken_action["id"],
            "reason": "open the broken picker",
            "preempt": False,
        },
    }], sim_info=_sim_info(sim))
    assert failed["results"][failed_id]["status"] == "failed"
    assert any(
        action["label"] == "Broken Choice"
        for action in _entries(failed["idle_state"], "dynamic")
    )
    assert failed_id not in aa._receipt_callbacks


def test_a_pick_that_dispatched_nothing_answers_a_busy_body_with_its_choices(monkeypatch):
    """The next choices come back whenever the pick left the Sim free to choose again.

    A reaction to a passive event is picked while the Sim is mid-interaction, and every social
    reaction is a sub-interaction leaf: if a drill-down waited for an idle body its menu would be
    destroyed unread. Only a pick that actually queued an interaction owns the body.
    """
    class Compliment:
        guid64 = 2401

    class Socialize:
        guid64 = 2400

        @classmethod
        def potential_pie_menu_sub_interactions_gen(
                cls, target, context, _gsi=None, **parameters):
            return ((_AOP(Compliment, target), object()),)

    class Bella:
        id = 2402

        def potential_interactions(self, _context):
            return iter((_AOP(Socialize, self),))

    bella = Bella()
    sim = _SimInstance([])
    aa, te, _gt = _runtime(monkeypatch, objects=[bella])
    monkeypatch.setattr(
        te.sim_context, "queue_state", lambda _info: {"is_idle": False},
    )
    _live_capture(monkeypatch, aa, te)
    info = _sim_info(sim)
    parent = _entries(_snapshot(aa, info), "dynamic")[0]
    assert parent["label"] == "Socialize"

    opened_id = "00000000-0000-4000-8000-000000000231"
    opened = _execute_batch(te, [{
        "id": opened_id,
        "name": "act",
        "args": {
            "action_id": parent["id"],
            "reason": "Bella is right there",
            "preempt": True,
        },
    }], info, request_id="00000000-0000-4000-8000-000000000031")

    assert opened["results"] == {opened_id: {"status": "opened"}}
    leaves = _entries(opened["idle_state"], "dynamic")
    assert [leaf["label"] for leaf in leaves] == ["Compliment"]
    assert sim._pushed == []
    assert dynamic_actions._continuations == {}
    assert opened_id not in aa._receipt_callbacks

    # The leaf IS the act: it queues an interaction, so it owns the busy body and carries no menu.
    leaf_id = "00000000-0000-4000-8000-000000000232"
    leaf = _execute_batch(te, [{
        "id": leaf_id,
        "name": "act",
        "args": {
            "action_id": leaves[0]["id"],
            "reason": "say something nice",
            "preempt": True,
        },
    }], info, request_id="00000000-0000-4000-8000-000000000032")

    assert leaf["results"] == {leaf_id: {"status": "acted"}}
    assert leaf["idle_state"] is None
    assert sim._pushed[0][0:2] == (Compliment, bella)

    # A pick that never started is the same case: nothing was dispatched, so the menu returns.
    missing_id = "00000000-0000-4000-8000-000000000233"
    missing = _execute_batch(te, [{
        "id": missing_id,
        "name": "act",
        "args": {
            "action_id": _MISSING_WIRE_ID,
            "reason": "reach for something gone",
            "preempt": True,
        },
    }], info, request_id="00000000-0000-4000-8000-000000000033")

    assert missing["results"] == {missing_id: {"status": "unavailable"}}
    assert [
        action["label"] for action in _entries(missing["idle_state"], "dynamic")
    ] == ["Socialize"]


def test_nested_submenus_reuse_the_ordinary_immediate_result_path(monkeypatch):
    class Final:
        guid64 = 2203

    class Middle:
        guid64 = 2202

        @classmethod
        def potential_pie_menu_sub_interactions_gen(
                cls, target, context, _gsi=None, **parameters):
            return ((_AOP(Final, target), object()),)

    class Root:
        guid64 = 2201

        @classmethod
        def potential_pie_menu_sub_interactions_gen(
                cls, target, context, _gsi=None, **parameters):
            return ((_AOP(Middle, target), object()),)

    class Target:
        id = 2200

        def potential_interactions(self, context):
            return iter((_AOP(Root, self),))

    sim = _SimInstance([])
    aa, te, _gt = _runtime(monkeypatch, objects=[Target()])
    _live_capture(monkeypatch, aa, te)
    info = _sim_info(sim)
    root = _entries(_snapshot(aa, info), "dynamic")[0]
    first_dispatch = "00000000-0000-4000-8000-000000000221"
    first = _execute_batch(
        te,
        [{
            "id": first_dispatch,
            "name": "act",
            "args": {
                "action_id": root["id"],
                "reason": "open root",
                "preempt": False,
            },
        }],
        info,
        request_id="00000000-0000-4000-8000-000000000021",
    )
    middle = _entries(first["idle_state"], "dynamic")[0]
    assert middle["label"] == "Middle"
    assert sim._pushed == []

    second_dispatch = "00000000-0000-4000-8000-000000000222"
    second = _execute_batch(
        te,
        [{
            "id": second_dispatch,
            "name": "act",
            "args": {
                "action_id": middle["id"],
                "reason": "open nested menu",
                "preempt": False,
            },
        }],
        info,
        request_id="00000000-0000-4000-8000-000000000022",
    )
    final = _entries(second["idle_state"], "dynamic")[0]
    assert final["label"] == "Final"
    assert sim._pushed == []
    assert dynamic_actions._continuations == {}

    assert _execute_action(
        aa,
        info,
        final["id"],
        "00000000-0000-4000-8000-000000000223",
    )["status"] == "acted"
    assert sim._pushed[0][0] is Final


def test_sim_identity_requires_a_positive_sim_info_identity(monkeypatch):
    _aa, _te, _gt = _runtime(monkeypatch)
    actual_sim = types.SimpleNamespace(
        id=42,
        sim_info=types.SimpleNamespace(sim_id=99),
    )
    malformed_sim = types.SimpleNamespace(
        sim_id=88,
        sim_info=types.SimpleNamespace(id=99),
    )
    zero_sim = types.SimpleNamespace(sim_info=types.SimpleNamespace(sim_id=0))

    assert dynamic_actions._persistent_ident(actual_sim) == ["sim", 99]
    assert dynamic_actions._persistent_ident(malformed_sim) is None
    assert dynamic_actions._persistent_ident(zero_sim) is None
    for invalid in (-1, "99", True):
        claimed_sim = types.SimpleNamespace(sim_id=invalid, id=999)
        assert dynamic_actions._persistent_ident(claimed_sim) is None


def test_unencodable_aop_is_omitted_and_menu_reports_partial(monkeypatch):
    class Affordance:
        guid64 = 303

    class Target:
        id = 404
        def potential_interactions(self, _context):
            return iter((_AOP(Affordance, self, parameters={"opaque": object()}),))

    sim = _SimInstance([])
    aa, _te, _gt = _runtime(monkeypatch, objects=[Target()])
    snapshot = _snapshot(aa, _sim_info(sim))

    assert _entries(snapshot, "dynamic") == []
    health = snapshot["available_actions"]["dynamic"]["health"]
    assert health["status"] == "partial"
    assert "affordance_identity_unencodable" in health["reasons"]


def test_life_owner_survives_an_unavailable_dynamic_context(monkeypatch):
    class Item:
        id = 77
        current_value = 4
        non_deletable_by_user = False
        catalog_name = "Apple"

        @staticmethod
        def stack_count():
            return 1

        @staticmethod
        def potential_interactions(_context):
            return iter(())

    sim = _SimInstance([])
    item = Item()
    sim.inventory_component = [item]
    aa, _te, _gt = _runtime(monkeypatch)
    native_context = queued_actions.interaction_context
    contexts = iter((None, native_context(sim, False)))
    monkeypatch.setattr(
        queued_actions,
        "interaction_context",
        lambda _sim, _preempt: next(contexts),
    )

    snapshot = _snapshot(aa, _sim_info(sim), fresh=True)

    assert _entries(snapshot, "dynamic") == []
    assert len(_entries(snapshot, "life")) == 1
    sale = _entries(snapshot, "life")[0]
    assert set(sale["id"]) <= set("0123456789abcdef")
    assert len(sale["id"]) == 64
    assert "owner" not in sale
    assert sale["category"] == "inventory"
    assert snapshot["available_actions"] == {
        "dynamic": {
            "entries": [],
            "health": {
                "status": "partial", "reasons": ["interaction_context_unavailable"],
            },
        },
        "life": {
            "entries": [sale],
            "health": {"status": "ready", "reasons": []},
        },
    }


def test_dynamic_owner_keeps_native_actions_when_sale_envelope_is_not_viable(monkeypatch):
    class EspressoMachine:
        id = 42

        def potential_interactions(self, _context):
            return iter((_AOP(MakeEspressoSuperInteraction, self),))

    sim = _SimInstance([])
    item = types.SimpleNamespace(
        id=77, current_value=4, non_deletable_by_user=False,
        catalog_name="Apple", stack_count=lambda: 1,
        potential_interactions=lambda _context: iter(()),
    )
    sim.inventory_component = [item]
    aa, _te, _gt = _runtime(monkeypatch, objects=[EspressoMachine()])
    monkeypatch.setattr(
        queued_actions, "capability_viable", lambda _sim, _context: False,
    )

    snapshot = _snapshot(aa, _sim_info(sim), fresh=True)

    assert [action["label"] for action in _entries(snapshot, "dynamic")] == [
        "Make Espresso",
    ]
    assert snapshot["available_actions"]["dynamic"]["health"] == {
        "status": "ready", "reasons": [],
    }
    assert snapshot["available_actions"]["life"]["health"] == {
        "status": "unavailable",
        "reasons": ["queued_capability_unavailable"],
    }


def test_act_receipts_return_only_to_the_owner_that_registered_them(monkeypatch):
    aa, _te, _gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    calls = []
    monkeypatch.setattr(
        dynamic_actions, "after_receipt",
        lambda dispatch_id, idle: calls.append((dispatch_id, idle)),
    )
    monkeypatch.setattr(
        dynamic_actions, "execute", lambda *_args: {"status": "acted"},
    )
    monkeypatch.setattr(
        life_actions, "execute", lambda *_args: {"status": "acted"},
    )
    args = {"action_id": _DYNAMIC_WIRE_ID, "reason": "test", "preempt": False}
    generation, control_epoch = _current_fence(info)
    aa.execute(
        info, (dynamic_actions, {}), "native", args, generation, control_epoch,
        lambda operation: operation(),
    )
    aa.execute(
        info, (life_actions, {}), "synthetic", args, generation, control_epoch,
        lambda operation: operation(),
    )
    aa.execute(
        info, (dynamic_actions, {}), "revoked", args, generation, control_epoch,
        lambda operation: operation(),
    )
    monkeypatch.setattr(
        dynamic_actions, "abandon_receipt",
        lambda dispatch_id: calls.append((dispatch_id, "abandoned")),
    )
    aa.abandon_receipt("revoked")

    aa.after_receipt("native", True)
    aa.after_receipt("synthetic", True)

    assert calls == [("revoked", "abandoned"), ("native", True)]

@pytest.mark.parametrize(
    ("zero_stack", "credit_delta", "stale", "expected"),
    [
        (True, 36, False, {"status": "acted"}),
        (False, 36, False, {
            "status": "failed",
            "error": "inventory sale did not commit its exact postcondition",
        }),
        (True, 35, False, {
            "status": "failed",
            "error": "inventory sale did not commit its exact postcondition",
        }),
        (True, 36, True, {"status": "gone"}),
    ],
)
def test_inventory_sale_respects_the_irreversible_native_boundary(
        monkeypatch, zero_stack, credit_delta, stale, expected):
    calls = {}

    class Item:
        id = 77
        current_value = 12
        non_deletable_by_user = False
        catalog_name = "Wild Mushroom"

        def __init__(self):
            self.count = 3

        def stack_count(self):
            return self.count

    item = Item()
    inventory = [item]
    sim = _SimInstance([])
    sim.inventory_component = inventory

    class Household:
        def __init__(self):
            self.balance = 100

        def get_currency_amount(self, currency):
            calls.setdefault("funds", []).append(currency)
            return self.balance

    household = Household()
    info = _sim_info(sim)
    info.household = household
    _runtime(monkeypatch)
    services = sys.modules["services"]
    services.active_household = lambda: household

    bucks_enums = types.ModuleType("bucks.bucks_enums")
    bucks_enums.BucksType = types.SimpleNamespace(INVALID=0)
    monkeypatch.setitem(sys.modules, "bucks", types.ModuleType("bucks"))
    monkeypatch.setitem(sys.modules, "bucks.bucks_enums", bucks_enums)

    class RepeatedItems(list):
        def __init__(self):
            super().__init__()

        def add(self):
            row = types.SimpleNamespace(id=None, count=None)
            self.append(row)
            return row

    class InventorySellRequest:
        def __init__(self):
            self.sim_id = None
            self.currency_type = None
            self.items = RepeatedItems()

    protocolbuffers = types.ModuleType("protocolbuffers")
    ui = types.ModuleType("protocolbuffers.UI_pb2")
    ui.InventorySellRequest = InventorySellRequest
    protocolbuffers.UI_pb2 = ui
    monkeypatch.setitem(sys.modules, "protocolbuffers", protocolbuffers)
    monkeypatch.setitem(sys.modules, "protocolbuffers.UI_pb2", ui)

    text_format = types.ModuleType("google.protobuf.text_format")
    def serialize(request):
        calls["request"] = request
        return "sale"
    text_format.MessageToString = serialize
    google = types.ModuleType("google")
    google.protobuf = types.ModuleType("google.protobuf")
    google.protobuf.text_format = text_format
    monkeypatch.setitem(sys.modules, "google", google)
    monkeypatch.setitem(sys.modules, "google.protobuf", google.protobuf)
    monkeypatch.setitem(sys.modules, "google.protobuf.text_format", text_format)

    def sell_multiple(message):
        calls["sell"] = message
        if zero_stack:
            item.count = 0
        household.balance += credit_delta

    inventory_commands = types.ModuleType("server_commands.inventory_commands")
    inventory_commands.sim_inventory_sell_multiple = sell_multiple
    monkeypatch.setitem(sys.modules, "server_commands", types.ModuleType("server_commands"))
    monkeypatch.setitem(
        sys.modules,
        "server_commands.inventory_commands",
        inventory_commands,
    )

    action, resolver = life_actions._sell_choice(item, [])
    assert "owner" not in action
    assert action["label"] == "Sell Wild Mushroom for §36"
    if stale:
        inventory.clear()
    assert life_actions._execute_inventory_sale(info, sim, resolver) == expected
    if stale:
        assert "sell" not in calls
        assert item.count == 3
        assert household.balance == 100
        return
    request = calls["request"]
    assert (request.sim_id, request.currency_type) == (1234, 0)
    assert (request.items[0].id, request.items[0].count) == (77, 3)
    assert calls["sell"] == "sale"
    assert item.count == (0 if zero_stack else 3)
    assert household.balance == 100 + credit_delta
    assert calls["funds"] == [0, 0]


def test_reward_is_revalidated_at_execution_and_refreshes_native_store(monkeypatch):
    class Reward:
        guid64 = 5150
        __name__ = "Reward_EnergizedPotion"
        is_valid = staticmethod(lambda _sim_info: True)

    reward = Reward()

    class Tracker:
        def __init__(self):
            self.SATISFACTION_STORE_ITEMS = {reward: types.SimpleNamespace(cost=25)}
            self.points = 100
            self.purchases = []
            self.sent = 0

        def get_satisfaction_points(self):
            return self.points

        def purchase_satisfaction_reward(self, reward_id):
            self.purchases.append(reward_id)
            self.points -= 25

        def send_satisfaction_reward_list(self):
            self.sent += 1

    tracker = Tracker()
    sim = _SimInstance([])
    info = _sim_info(sim)
    info.satisfaction_tracker = tracker
    aa, _te, _gt = _runtime(monkeypatch)
    action, _resolver = _offered_action(aa, info, "reward")

    reward.guid64 = 5151
    assert _execute_action(aa, info, action["id"], "reward-drift")["status"] == "gone"
    reward.guid64 = 5150
    assert _execute_action(aa, info, action["id"], "reward-2")["status"] == "acted"
    assert tracker.purchases == [5150]
    assert tracker.sent == 1


def _club_runtime(monkeypatch):
    aa, _te, _gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    required, conflict = object(), object()

    class Gate:
        allowed = True
        def run_tests(self, resolver=None):
            return self.allowed

    gate = Gate()
    class Perk:
        guid64, __name__, unlock_cost = 88, "FriendlyPerk", 10
        display_name = staticmethod(lambda: "Friendly")
        associated_bucks_type = "club_bucks"
        required_unlocks, conflicting_perks = (required,), (conflict,)
        available_for_puchase_tests = gate

    perk = Perk()
    class Tracker:
        def __init__(self, balance=10, unlocked=None, error=False):
            self.balance = balance
            self.unlocked = {required} if unlocked is None else set(unlocked)
            self.error, self.purchases = error, 0
        def all_perks_of_type_gen(self, _bucks_type):
            return iter((perk,))
        def is_perk_unlocked(self, candidate):
            if self.error:
                raise RuntimeError("tracker unavailable")
            return candidate in self.unlocked
        def get_bucks_amount_for_type(self, _bucks_type):
            return self.balance
        def pay_for_and_unlock_perk(self, _perk):
            self.purchases += 1
            return True

    class Club:
        pass
    club = Club()
    club.club_id, club.name, club.leader = 44, "Garden Club", info
    club.bucks_tracker = Tracker()
    club.is_zone_valid_for_gathering = lambda zone_id: zone_id == 101
    state = {"members": [club], "zone_id": 101}
    class Service:
        def __init__(self):
            self.clubs_to_gatherings_map = {}

        def get_clubs_for_sim_info(self, selected):
            assert selected is info
            return tuple(state["members"])
        def start_gathering(self, selected, invited_sims):
            self.clubs_to_gatherings_map[selected] = (selected, invited_sims)
    service = Service()
    services = sys.modules["services"]
    services.get_club_service = lambda: service
    services.current_zone_id = lambda: state["zone_id"]
    club_tuning = types.ModuleType("clubs.club_tuning")
    club_tuning.ClubTunables = types.SimpleNamespace(CLUB_BUCKS_TYPE="club_bucks")
    clubs = types.ModuleType("clubs")
    clubs.club_tuning = club_tuning
    monkeypatch.setitem(sys.modules, "clubs", clubs)
    monkeypatch.setitem(sys.modules, "clubs.club_tuning", club_tuning)
    resolver = types.ModuleType("event_testing.resolver")
    resolver.SingleSimResolver = lambda owner: owner
    monkeypatch.setitem(sys.modules, "event_testing.resolver", resolver)
    return types.SimpleNamespace(
        actions=aa, info=info, club=club, service=service,
        state=state, perk=perk, Tracker=Tracker, required=required,
        conflict=conflict, gate=gate,
    )


def test_club_start_revalidates_membership_gathering_and_zone(monkeypatch):
    rt = _club_runtime(monkeypatch)
    action, _entry = _offered_action(rt.actions, rt.info, "club_start")
    def execute():
        return _execute_action(
            rt.actions, rt.info, action["id"], "club-start",
        )["status"]
    assert execute() == "acted"
    rt.service.clubs_to_gatherings_map.clear()
    rt.state["members"] = []
    assert execute() == "gone"
    rt.state["members"] = [rt.club]
    rt.service.clubs_to_gatherings_map[rt.club] = object()
    assert execute() == "gone"
    rt.service.clubs_to_gatherings_map.clear()
    rt.state["zone_id"] = 999
    assert execute() == "gone"


def test_club_perk_revalidates_current_tracker_and_every_purchase_gate(monkeypatch):
    rt = _club_runtime(monkeypatch)
    action, _entry = _offered_action(rt.actions, rt.info, "club_perk")
    previous = rt.club.bucks_tracker
    def execute(tracker):
        rt.club.bucks_tracker = tracker
        return _execute_action(rt.actions, rt.info, action["id"], "club-perk")["status"]
    current = rt.Tracker()
    assert execute(current) == "acted" and current.purchases == 1
    assert previous.purchases == 0
    rt.state["members"] = []
    assert execute(rt.Tracker()) == "gone"
    rt.state["members"] = [rt.club]
    for tracker in (
        rt.Tracker(balance=9), rt.Tracker(unlocked=(rt.required, rt.perk)),
        rt.Tracker(unlocked=()), rt.Tracker(unlocked=(rt.required, rt.conflict)),
    ):
        assert execute(tracker) == "gone" and tracker.purchases == 0
    rt.gate.allowed = False
    assert execute(rt.Tracker()) == "gone"
    rt.gate.allowed = True
    assert execute(rt.Tracker(error=True)) == "failed"


def test_navigation_is_tested_in_snapshot_and_executes_the_cached_exact_aop(monkeypatch):
    calls = {"build": [], "generated": []}
    sim = _SimInstance([])
    info = _sim_info(sim)
    _aa, _te, _gt = _runtime(monkeypatch)
    sys.modules["services"].current_zone_id = lambda: 101

    routing = types.ModuleType("routing")
    routing.SurfaceType = types.SimpleNamespace(SURFACETYPE_WORLD="world")
    routing.SurfaceIdentifier = lambda zone, level, kind: (zone, level, kind)
    monkeypatch.setitem(sys.modules, "routing", routing)

    pick_info = types.ModuleType("server.pick_info")
    class PickInfo:
        def __init__(self, pick_type, target, location, routing_surface):
            self.pick_type = pick_type
            self.target = target
            self.location = location
            self.routing_surface = routing_surface

    pick_info.PickInfo = PickInfo
    pick_info.PickType = types.SimpleNamespace(PICK_TERRAIN="terrain-pick")
    server = types.ModuleType("server")
    server.pick_info = pick_info
    monkeypatch.setitem(sys.modules, "server", server)
    monkeypatch.setitem(sys.modules, "server.pick_info", pick_info)

    sims4_math = types.ModuleType("sims4.math")
    sims4_math.Vector3 = lambda *xyz: ("vector", *xyz)
    monkeypatch.setitem(sys.modules, "sims4.math", sims4_math)

    terrain = types.ModuleType("objects.terrain")
    terrain.TerrainPoint = type("TerrainPoint", (), {})
    objects = sys.modules.get("objects") or types.ModuleType("objects")
    objects.terrain = terrain
    monkeypatch.setitem(sys.modules, "objects", objects)
    monkeypatch.setitem(sys.modules, "objects.terrain", terrain)

    class GoHere:
        guid64 = 8800

        @staticmethod
        def generate_aop(target, context):
            calls["generated"].append((target, context))
            return _AOP(GoHere, target, parameters={"routing": "exact"})

    target = type("TerrainTarget", (), {"id": 9901})()
    built = {}

    def build_target(actor, position, surface, pick_type, target_cls):
        calls["build"].append((actor, position, surface, pick_type, target_cls))
        pick = PickInfo(pick_type, target, position, surface)
        context_type = sys.modules["interactions.context"].InteractionContext
        priority = sys.modules["interactions.priority"].Priority
        context = context_type(
            actor,
            context_type.SOURCE_SCRIPT_WITH_USER_INTENT,
            priority.High,
            pick=pick,
            group_id=1,
        )
        built["pick"] = pick
        built["context"] = context
        return target, context

    sim_commands = types.ModuleType("server_commands.sim_commands")
    sim_commands._build_terrain_interaction_target_and_context = build_target
    sim_commands.CommandTuning = types.SimpleNamespace(TERRAIN_GOHERE_AFFORDANCE=GoHere)
    server_commands = types.ModuleType("server_commands")
    server_commands.sim_commands = sim_commands
    monkeypatch.setitem(sys.modules, "server_commands", server_commands)
    monkeypatch.setitem(sys.modules, "server_commands.sim_commands", sim_commands)

    destination = {
        "kind": "area",
        "semantic_id": "area:8:4",
        "label": "Go to area 8",
        "target_label": "area 8",
        "position": [1.0, 2.0, 3.0],
        "level": 4,
    }
    sources = sim_context.capture_decision_sources(info)
    sources["location"]["targets"] = (destination,)
    actions, resolvers, _health = _owner_snapshot(
        dynamic_actions, info, sources
    )
    action = next(item for item in actions if item["category"] == "navigation")

    assert action["source"] == "go"          # the map is its own reach, not the room
    assert calls["build"] == [(
        sim, ("vector", 1.0, 2.0, 3.0), (101, 4, "world"), "terrain-pick",
        terrain.TerrainPoint,
    )]
    snapshot_context = sim.test_calls[0][2]
    assert sim.test_calls[0] == (
        GoHere, target, snapshot_context, {"routing": "exact"},
    )
    resolver = resolvers[action["id"]]

    assert _execute_owned_action(
        dynamic_actions, info, resolver,
        dispatch_id="00000000-0000-4000-8000-000000000209", preempt=False,
    )["status"] == "acted"
    assert len(calls["build"]) == 1
    assert len(calls["generated"]) == 1
    execution_context = sim.test_calls[-1][2]
    context_type = sys.modules["interactions.context"].InteractionContext
    priority_type = sys.modules["interactions.priority"].Priority
    insert_strategy = sys.modules["interactions.context"].QueueInsertStrategy
    assert (
        execution_context.sim,
        execution_context.source,
        execution_context.priority,
        execution_context.run_priority,
        execution_context.insert_strategy,
        execution_context.pick,
        execution_context.group_id,
    ) == (
        sim,
        context_type.SOURCE_SCRIPT_WITH_USER_INTENT,
        priority_type.High,
        priority_type.High,
        insert_strategy.NEXT,
        built["pick"],
        1,
    )
    assert sim._pushed == [(
        GoHere, target, execution_context, {"routing": "exact"},
    )]


def test_snapshot_keeps_distant_mapped_object_navigation_beyond_nearby_scan_cap(monkeypatch):
    class Poke:
        __name__ = "Poke"
        guid64 = 4001

    def _obj(oid, x):
        o = type("O", (), {})()
        o.id = oid
        o.position = _vec(x)
        o.potential_interactions = lambda ctx, _o=o: iter([_AOP(Poke, _o)])
        return o

    near, far = _obj(1, 1.0), _obj(2, 500.0)
    sim = _SimInstance([])
    sim.position = _vec(0.0)
    _aa, _te, _gt = _runtime(monkeypatch, objects=[far, near])
    monkeypatch.setattr(
        dynamic_actions, "_MAX_OBJECTS", 1
    )  # only one object survives the cap
    far_aop = _AOP(Poke, far)
    identity = dynamic_actions._aop_identity(far_aop)
    far_navigation_id = dynamic_actions._stable_id(
        "navigate",
        dynamic_actions._canonical_json(["object:2", identity]),
    )
    sources = sim_context.capture_decision_sources(_sim_info(sim))
    sources["location"]["targets"] = ({
        "kind": "object", "semantic_id": "object:2", "label": "Go to Far Object",
        "target_label": "Far Object", "position": [500.0, 0.0, 0.0], "level": 0,
    },)
    monkeypatch.setattr(
        dynamic_actions,
        "_terrain_navigation_choice",
        lambda _sim, _destination, _scan_state=None: (
                {
                    "id": far_navigation_id, "label": "Go to Far Object",
                "target": "Far Object", "category": "navigation",
                "commodities": [],
            },
                {
                    "kind": "navigate",
                    "aop": far_aop,
                    "pick": types.SimpleNamespace(target=far),
                    "group_id": 1,
                    "label": "Go to Far Object",
                },
            ),
    )
    actions, sim_cache, health = _owner_snapshot(
        dynamic_actions, _sim_info(sim), sources=sources
    )
    scanned = {
        getattr(c["aop"].target, "id", None)
        for c in sim_cache.values()
        if c.get("kind") == "affordance"
    }
    assert 1 in scanned          # the NEAR object was scanned despite being second in manager order
    assert 2 not in scanned      # the far one was dropped by the cap
    assert any(item["id"] == far_navigation_id for item in actions)
    assert sim_cache[far_navigation_id]["aop"].target is far
    assert health["status"] == "partial"
    assert "nearby_object_cap" in health["reasons"]


def test_snapshot_is_cached_per_sim_never_served_across_sims(monkeypatch):
    class CallAlice:
        __name__ = "CallAlice"
        guid64 = 5001

    class CallBob:
        __name__ = "CallBob"
        guid64 = 5002

    class Hidden:
        guid64 = 5003

    class _SimA(_SimInstance):
        def potential_phone_interactions(self, ctx):
            visible, hidden = _AOP(CallAlice, self), _AOP(Hidden, self)
            hidden.affordance.allow_user_directed = False
            return iter([visible, hidden])

    class _SimB(_SimInstance):
        def potential_phone_interactions(self, ctx):
            return iter([_AOP(CallBob, self)])

    def _info(sid, sim):
        return type("SI", (), {"sim_id": sid, "first_name": "X", "last_name": "Y",
                               "career_tracker": None,
                               "get_sim_instance": staticmethod(lambda: sim)})()

    aa, _te, _gt = _runtime(monkeypatch)
    sim_a = _SimA([])
    info_a = _info(1, sim_a)
    menu_a = _entries(_snapshot(aa, info_a), "dynamic")
    menu_b = _entries(
        _snapshot(aa, _info(2, _SimB([]))),
        "dynamic",
    )  # same TTL window
    alice = next(action for action in menu_a if "Alice" in action["label"])
    assert any("Bob" in a["label"] for a in menu_b)
    assert not any("Hidden" in a["label"] for a in menu_a)
    assert not any("Alice" in a["label"] for a in menu_b)
    assert _execute_action(aa, info_a, alice["id"], "phone-aop")["status"] == "acted"
    assert sim_a._pushed[0][:2] == (CallAlice, sim_a)


def test_response_loop_batches_in_order_and_keeps_dispatch_failures_independent(monkeypatch):
    aa, te, gt = _runtime(monkeypatch)
    request_id = "00000000-0000-4000-8000-000000000403"
    aspiration_id = "00000000-0000-4000-8000-000000000201"
    act_id = "00000000-0000-4000-8000-000000000202"
    next_id = "00000000-0000-4000-8000-000000000203"
    first_action = {"kind": "aop", "version": 100}
    plans = {_COOK_WIRE_ID: first_action, _NAP_WIRE_ID: {"kind": "aop"}}
    acted = []
    posted = []
    monkeypatch.setattr(
        te.sim_context, "resolve_aspiration_track", lambda *_args: object(),
    )
    def fail_aspiration(*_args):
        raise RuntimeError("aspiration write failed")
    monkeypatch.setattr(te.aspiration_tool, "execute", fail_aspiration)
    monkeypatch.setattr(
        aa, "prepare",
        lambda _info, args: plans[args["action_id"]],
    )
    monkeypatch.setattr(
        aa, "execute",
        lambda _info, resolver, _dispatch, _args, _generation, _control_epoch,
        _execute_current:
        acted.append(resolver) or {"status": "acted"},
    )
    monkeypatch.setattr(
        te.decision_snapshot, "capture",
        lambda info, fresh=False, continuation_id=None: _empty_idle_state(info),
    )

    def post_tools_result(frozen):
        body = json.loads(frozen.decode("utf-8"))
        posted.append(body)
        next_calls = [] if len(posted) == 2 else [
            {
                "id": next_id,
                "name": "act",
                "args": {
                    "action_id": _NAP_WIRE_ID,
                    "reason": "tired",
                    "preempt": False,
                },
            },
        ]
        return _wire_response(request_id, next_calls)

    monkeypatch.setattr(te.http_client, "post_tools_result", post_tools_result)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    final = _run_response_loop(te, _wire_response(
        request_id,
        [
            {"id": aspiration_id, "name": "set_aspiration", "args": {"aspiration": "Creative"}},
            {
                "id": act_id,
                "name": "act",
                "args": {
                    "action_id": _COOK_WIRE_ID,
                    "reason": "plan",
                    "preempt": False,
                },
            },
        ],
    ), request_id, sim_info=info, generation=gt.generation(),
        control_epoch=control_epoch)

    assert acted == [first_action, plans[_NAP_WIRE_ID]]
    assert posted[0]["results"][aspiration_id]["status"] == "failed"
    assert posted[0]["results"][act_id]["status"] == "acted"
    assert posted[1]["results"][next_id]["status"] == "acted"
    assert [body["control_epoch"] for body in posted] == [control_epoch, control_epoch]
    assert final["tool_calls"] == []


def test_a_settling_chain_proves_it_is_alive_on_every_hop_and_stops_when_it_ends(monkeypatch):
    aa, te, gt = _runtime(monkeypatch)
    request_id = "00000000-0000-4000-8000-000000000404"
    first_id = "00000000-0000-4000-8000-000000000205"
    next_id = "00000000-0000-4000-8000-000000000206"
    plans = {_COOK_WIRE_ID: {"kind": "aop"}, _NAP_WIRE_ID: {"kind": "aop"}}
    proofs = []
    monkeypatch.setattr(aa, "prepare", lambda _info, args: plans[args["action_id"]])
    monkeypatch.setattr(
        aa, "execute",
        lambda _info, _resolver, _dispatch, _args, _generation, _control_epoch,
        _execute_current: {"status": "acted"},
    )
    monkeypatch.setattr(
        te.decision_snapshot, "capture",
        lambda info, fresh=False, continuation_id=None: _empty_idle_state(info),
    )
    info = _sim_info(_SimInstance([]))
    sim_key = te.sim_context.wire_sim_id(info)

    def post_tools_result(_frozen):
        proofs.append(te.settlement_progress_at(sim_key, request_id))
        return _wire_response(request_id, [] if len(proofs) == 2 else [{
            "id": next_id,
            "name": "act",
            "args": {"action_id": _NAP_WIRE_ID, "reason": "tired", "preempt": False},
        }])

    monkeypatch.setattr(te.http_client, "post_tools_result", post_tools_result)
    control_epoch = _enable_response_loop(te, info)
    _run_response_loop(te, _wire_response(request_id, [{
        "id": first_id,
        "name": "act",
        "args": {"action_id": _COOK_WIRE_ID, "reason": "plan", "preempt": False},
    }]), request_id, sim_info=info, generation=gt.generation(),
        control_epoch=control_epoch)

    # This is what the mod's routine-emission hold reads to tell a chain that is taking its time
    # from one nothing is driving any more: every hop re-stamps it, and settling clears it.
    assert len(proofs) == 2
    assert None not in proofs and proofs[1] >= proofs[0]
    assert te.settlement_progress_at(sim_key, request_id) is None


def test_context_failure_preserves_one_acted_result_through_ambiguous_delivery(
        monkeypatch):
    class Eat:
        guid64 = 5010

    food = types.SimpleNamespace(id=5011)
    food.aop = _AOP(Eat, food)
    food.potential_interactions = lambda _context: iter((food.aop,))
    sim = _SimInstance([])
    aa, te, gt = _runtime(monkeypatch, objects=[food])
    info = _sim_info(sim)
    action = _entries(_snapshot(aa, info), "dynamic")[0]
    posted = []
    monkeypatch.setattr(
        te.decision_snapshot, "capture",
        lambda _info, fresh=False, continuation_id=None:
        (_ for _ in ()).throw(RuntimeError("context failed")),
    )
    def post_tools_result(frozen):
        posted.append(frozen)
        if len(posted) < 3:
            raise te.http_client.ControlPlaneUnreachableError("response lost")
        return _wire_response(
            "00000000-0000-4000-8000-000000000403", [],
        )

    monkeypatch.setattr(te.http_client, "post_tools_result", post_tools_result)
    monkeypatch.setattr(te.http_client, "retry_delay", lambda _attempt: 0.0)
    control_epoch = _enable_response_loop(te, info)

    _run_response_loop(te, _wire_response(
        "00000000-0000-4000-8000-000000000403",
        [
            {
                "id": "00000000-0000-4000-8000-000000000201",
                "name": "act",
                "args": {
                    "action_id": action["id"],
                    "reason": "hungry",
                    "preempt": False,
                },
            },
        ],
    ), "00000000-0000-4000-8000-000000000403", sim_info=info,
        generation=gt.generation(), control_epoch=control_epoch,
        drain_interactions=False)

    assert posted == [posted[0]] * 3
    body = json.loads(posted[0].decode("utf-8"))
    assert body["results"] == {
        "00000000-0000-4000-8000-000000000201": {"status": "acted"},
    }
    assert body["control_epoch"] == control_epoch
    assert sim.queued and sim.queued[0].finishing_type is None
    assert sim.executed_aops == [food.aop]
    _drain(info)


def test_response_loop_rejects_a_second_body_without_fresh_idle_state(monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    request_id = "00000000-0000-4000-8000-000000000403"
    first_id = "00000000-0000-4000-8000-000000000201"
    second_id = "00000000-0000-4000-8000-000000000202"
    executed = []
    monkeypatch.setattr(te, "_start_validated_batch", lambda calls, **_kwargs: (
        executed.append(calls) or _completed_batch(calls)
    ))
    monkeypatch.setattr(te.http_client, "post_tools_result", lambda _body: _wire_response(
        request_id,
        [_body_call(second_id)],
    ))
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)

    with pytest.raises(te.http_client.ControlPlaneError, match="fresh idle snapshot"):
        _run_response_loop(
            te,
            _wire_response(request_id, [_body_call(first_id)]),
            request_id,
            sim_info=info,
            generation=gt.generation(),
            control_epoch=control_epoch,
        )

    assert len(executed) == 1


def test_coordinator_waits_for_authoritative_capability_then_captures_idle(
        monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    generation = gt.generation()
    request_id = "00000000-0000-4000-8000-000000000403"
    dispatch_id = "00000000-0000-4000-8000-000000000201"
    deferred = queued_actions.DeferredResult(gt.generation())
    posted = []
    idle_state = _empty_idle_state(info)

    monkeypatch.setattr(
        te.sim_context, "queue_state", lambda _info: {"is_idle": True},
    )
    monkeypatch.setattr(
        te.decision_snapshot,
        "capture",
        lambda _info, fresh=False, continuation_id=None: idle_state,
    )

    def post_tools_result(frozen):
        posted.append(frozen)
        return _wire_response(request_id, [])

    monkeypatch.setattr(te.http_client, "post_tools_result", post_tools_result)
    response = _wire_response(request_id, [_body_call(dispatch_id)])
    handle = _submit_deferred_batch(
        monkeypatch, te, response, info, generation, control_epoch, deferred,
    )

    assert posted == []
    assert te.submit_response(
        response, request_id, sim_info=info, generation=generation,
        control_epoch=control_epoch,
        capture_session_id=handle.capture_session_id,
        capture_sequence=handle.capture_sequence,
    ) is handle
    for stale_generation, stale_epoch in (
            (generation + 1, control_epoch),
            (generation, control_epoch + 1)):
        with pytest.raises(te.http_client.ControlPlaneError) as revoked:
            te.submit_response(
                response, request_id, sim_info=info,
                generation=stale_generation, control_epoch=stale_epoch,
                capture_session_id=handle.capture_session_id,
                capture_sequence=handle.capture_sequence,
            )
        assert revoked.value.code == "CONTROL_REVOKED"
    deferred.settle({"status": "failed", "error": "reward was already spent"})
    deadline = time.monotonic() + 2.0
    while not handle.done.is_set() and time.monotonic() < deadline:
        gt._drain()
        time.sleep(0.001)

    assert handle.wait()["tool_calls"] == []
    assert len(posted) == 1
    body = json.loads(posted[0].decode("utf-8"))
    assert body["results"] == {
        dispatch_id: {
            "status": "failed",
            "error": "reward was already spent",
        },
    }
    assert body["idle_state"] == idle_state


def test_settlement_retains_stale_evidence_but_only_one_minimal_tombstone(
        monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    older_request = "00000000-0000-4000-8000-000000000471"
    newer_request = "00000000-0000-4000-8000-000000000472"
    terminal_request = "00000000-0000-4000-8000-000000000473"
    older_dispatch = "00000000-0000-4000-8000-000000000474"
    newer_dispatch = "00000000-0000-4000-8000-000000000475"
    older_entered = threading.Event()
    release_older = threading.Event()
    started = []
    posted = []

    def start(calls, **_kwargs):
        started.append(calls[0]["id"])
        return _completed_batch(calls)

    def post(frozen):
        request = json.loads(frozen.decode("utf-8"))["request_id"]
        posted.append(request)
        if request == older_request:
            older_entered.set()
            assert release_older.wait(1)
        return _wire_response(request, [])

    monkeypatch.setattr(te, "_start_validated_batch", start)
    monkeypatch.setattr(te.http_client, "post_tools_result", post)
    monkeypatch.setattr(
        te.available_actions, "after_receipt", lambda *_args: None,
    )
    older_identity = _publish(te, info, gt.generation(), older_request)
    older_response = _wire_response(
        older_request, [_body_call(older_dispatch)],
    )
    older = te.submit_response(
        older_response,
        older_request,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch,
        **older_identity,
    )
    assert older_entered.wait(1)

    newer_identity = _publish(te, info, gt.generation(), newer_request)
    newer_response = _wire_response(
        newer_request, [_body_call(newer_dispatch)],
    )
    newer = te.submit_response(
        newer_response,
        newer_request,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch,
        **newer_identity,
    )
    assert newer.wait()["tool_calls"] == []

    coordinator = te._SETTLEMENT_COORDINATOR
    assert coordinator._active_by_identity == {older.identity: older}
    assert list(coordinator._completed_by_sim) == [str(info.sim_id)]
    tombstone = coordinator._completed_by_sim[str(info.sim_id)]
    assert isinstance(tombstone, te._CompletedSettlement)
    assert tombstone.identity == newer.identity
    assert not hasattr(tombstone, "batch")
    assert not hasattr(tombstone, "sim_info")

    callback_done = threading.Event()
    duplicate = te.submit_response(
        newer_response,
        newer_request,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch,
        completed=lambda _value, _error: (
            coordinator.retire_completed("unrelated"),
            callback_done.set(),
        ),
        **newer_identity,
    )
    assert duplicate is tombstone
    assert callback_done.wait(1)
    assert started == [older_dispatch, newer_dispatch]

    release_older.set()
    assert older.wait()["tool_calls"] == []
    assert coordinator._active_by_identity == {}
    assert coordinator._completed_by_sim[str(info.sim_id)] is tombstone

    terminal_identity = _publish(
        te, info, gt.generation(), terminal_request,
    )
    terminal = _wire_response(terminal_request, [])
    assert te.submit_response(
        terminal,
        terminal_request,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch,
        **terminal_identity,
    ).wait() == terminal
    assert coordinator._completed_by_sim == {}
    with pytest.raises(te.http_client.ControlPlaneError) as stale:
        te.submit_response(
            newer_response,
            newer_request,
            sim_info=info,
            generation=gt.generation(),
            control_epoch=control_epoch,
            **newer_identity,
        )
    assert stale.value.code == "CONTROL_REVOKED"
    assert posted == [older_request, newer_request]


def test_coordinator_reset_completes_each_pending_callback_once(monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    request_id = "00000000-0000-4000-8000-000000000403"
    deferred = queued_actions.DeferredResult(gt.generation())
    callback_done = threading.Event()
    callbacks = []

    def completed(value, error):
        callbacks.append((value, error))
        callback_done.set()

    handle = _submit_deferred_batch(
        monkeypatch,
        te,
        _wire_response(
            request_id,
            [_body_call("00000000-0000-4000-8000-000000000201")],
        ),
        info,
        gt.generation(),
        control_epoch,
        deferred,
        completed=completed,
    )

    te.clear_runtime_state()

    assert callback_done.wait(1.0)
    assert handle.done.is_set()
    assert len(callbacks) == 1
    assert callbacks[0][0] is None
    assert callbacks[0][1].code == "LOCAL_SETTLEMENT_CLOSED"
    te.clear_runtime_state()
    assert len(callbacks) == 1


def test_no_tool_response_bypasses_the_tool_settlement_coordinator(monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    monkeypatch.setattr(
        te._SETTLEMENT_COORDINATOR,
        "submit",
        lambda *_args, **_kwargs: pytest.fail(
            "a terminal no-tool response entered the tool coordinator"
        ),
    )
    request_id = "00000000-0000-4000-8000-000000000405"
    response = _wire_response(request_id, [])
    capture_identity = _publish(te, info, gt.generation(), request_id)
    handle = te.submit_response(
        response, request_id, sim_info=info,
        generation=gt.generation(), control_epoch=control_epoch,
        **capture_identity,
    )

    assert handle.done.is_set()
    assert handle.wait() == response


def test_reverse_delivery_is_rejected_by_the_tool_settlement_coordinator(
        monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    older_request = "00000000-0000-4000-8000-000000000405"
    newer_request = "00000000-0000-4000-8000-000000000406"
    older_identity = _publish(te, info, gt.generation(), older_request)
    newer_identity = _publish(te, info, gt.generation(), newer_request)
    started = []
    deferred = queued_actions.DeferredResult(gt.generation())
    monkeypatch.setattr(
        te,
        "_start_validated_batch",
        lambda calls, **_kwargs: (
            started.append(calls[0]["id"])
            or _pending_batch(calls, deferred)
        ),
    )
    newer = te.submit_response(
        _wire_response(
            newer_request,
            [_body_call("00000000-0000-4000-8000-000000000211")],
        ),
        newer_request,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch,
        **newer_identity,
    )
    with pytest.raises(te.http_client.ControlPlaneError) as stale:
        te.submit_response(
            _wire_response(
                older_request,
                [_body_call("00000000-0000-4000-8000-000000000212")],
            ),
            older_request,
            sim_info=info,
            generation=gt.generation(),
            control_epoch=control_epoch,
            **older_identity,
        )

    deadline = time.monotonic() + 1.0
    while not started and time.monotonic() < deadline:
        time.sleep(0.001)
    assert newer.identity[-1] == newer_request
    assert started == ["00000000-0000-4000-8000-000000000211"]
    assert stale.value.code == "CONTROL_REVOKED"
    te.clear_runtime_state()


@pytest.mark.parametrize("mode", [
    "terminal", "continuation", "server-revoked",
])
def test_executed_result_is_receipted_once_across_stale_boundaries(
        monkeypatch, mode):
    _aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    request_id = "00000000-0000-4000-8000-000000000421"
    dispatch_id = "00000000-0000-4000-8000-000000000422"
    next_id = "00000000-0000-4000-8000-000000000423"
    entered = threading.Event()
    release = threading.Event()
    batches = []
    receipts = []
    posted = []

    def start(calls, **_kwargs):
        batches.append(calls)
        return _completed_batch(calls)

    monkeypatch.setattr(te, "_start_validated_batch", start)
    monkeypatch.setattr(
        te.available_actions,
        "after_receipt",
        lambda dispatch, idle: receipts.append((dispatch, idle)),
    )

    def post_tools_result(frozen):
        posted.append(json.loads(frozen.decode("utf-8")))
        if mode == "server-revoked":
            raise te.http_client.ControlPlaneError(
                "request is stale",
                code="CONTROL_REVOKED",
                retryable=False,
            )
        entered.set()
        assert release.wait(1)
        return _wire_response(
            request_id,
            [] if mode == "terminal" else [_body_call(next_id)],
        )

    monkeypatch.setattr(te.http_client, "post_tools_result", post_tools_result)
    identity = _publish(te, info, gt.generation(), request_id)
    handle = te.submit_response(
        _wire_response(request_id, [_body_call(dispatch_id)]),
        request_id,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch,
        **identity,
    )
    if mode != "server-revoked":
        assert entered.wait(1)
        _publish(
            te,
            info,
            gt.generation(),
            "00000000-0000-4000-8000-000000000424",
        )
        release.set()

    if mode == "terminal":
        assert handle.wait()["tool_calls"] == []
    else:
        with pytest.raises(te.http_client.ControlPlaneError) as stale:
            handle.wait()
        assert stale.value.code == "CONTROL_REVOKED"
    assert posted[0]["results"] == {dispatch_id: {"status": "acted"}}
    assert len(posted) == 1
    assert len(batches) == 1
    assert receipts == [(dispatch_id, False)]


def test_aspiration_superseded_after_enqueue_does_not_mutate_but_settles(
        monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    sim = _SimInstance([])
    info = _sim_info(sim)
    info.primary_aspiration = "unchanged"
    track = object()
    monkeypatch.setattr(
        te.sim_context,
        "resolve_aspiration_track",
        lambda *_args: track,
    )
    request_id = "00000000-0000-4000-8000-000000000451"
    dispatch_id = "00000000-0000-4000-8000-000000000452"
    control_epoch = _enable_response_loop(te, info)
    posted = []
    response = _wire_response(request_id, [{
        "id": dispatch_id,
        "name": "set_aspiration",
        "args": {"aspiration": "Creative"},
    }])
    response["decision"] = "noop"
    monkeypatch.setattr(
        te.http_client,
        "post_tools_result",
        lambda frozen: (
            posted.append(json.loads(frozen.decode("utf-8")))
            or _wire_response(request_id, [])
        ),
    )
    identity = _publish(te, info, gt.generation(), request_id)
    handle = te.submit_response(
        response,
        request_id,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch,
        **identity,
    )
    deadline = time.monotonic() + 1.0
    while not sim.queued and time.monotonic() < deadline:
        gt._drain()
        time.sleep(0.001)
    assert sim.queued

    _publish(
        te,
        info,
        gt.generation(),
        "00000000-0000-4000-8000-000000000453",
    )
    _drain(info)

    assert handle.wait()["tool_calls"] == []
    assert info.primary_aspiration == "unchanged"
    assert posted[0]["results"] == {
        dispatch_id: {
            "status": "unavailable",
            "error": "control execution revoked",
        },
    }


def test_current_epoch_replaces_and_cancels_obsolete_capability(monkeypatch):
    _aa, te, gt = _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    control_epoch = _enable_response_loop(te, info)
    request_id = "00000000-0000-4000-8000-000000000403"
    dispatch_id = "00000000-0000-4000-8000-000000000201"
    deferred = queued_actions.DeferredResult(gt.generation())
    canceled = []
    abandoned = []
    assert deferred.bind_cancel(lambda: canceled.append(True) or True)
    posted = []
    monkeypatch.setattr(
        te.available_actions, "abandon_receipt",
        lambda current: abandoned.append(current),
    )

    def post_tools_result(frozen):
        posted.append(json.loads(frozen.decode("utf-8")))
        return _wire_response(request_id, [])

    monkeypatch.setattr(te.http_client, "post_tools_result", post_tools_result)
    handle = _submit_deferred_batch(
        monkeypatch, te,
        _wire_response(request_id, [_body_call(dispatch_id)]),
        info, gt.generation(), control_epoch, deferred,
    )
    replacement_request = "00000000-0000-4000-8000-000000000404"
    replacement_response = _wire_response(replacement_request, [])
    te.driven.replace_from_household_response({
        "player_id": "player-" + "1" * 32,
        "sims": [{
            "sim_id": str(info.sim_id),
            "status": "enabled",
            "control_epoch": control_epoch + 1,
        }],
    })
    replacement = te.submit_response(
        replacement_response,
        replacement_request,
        sim_info=info,
        generation=gt.generation(),
        control_epoch=control_epoch + 1,
        **_publish(te, info, gt.generation(), replacement_request),
    )

    deadline = time.monotonic() + 1.0
    while not handle.done.is_set() and time.monotonic() < deadline:
        gt._drain()
        time.sleep(0.001)
    assert handle.done.is_set()
    with pytest.raises(te.http_client.ControlPlaneError) as revoked:
        handle.wait()
    assert revoked.value.code == "CONTROL_REVOKED"
    assert canceled == [True]
    assert abandoned == [dispatch_id]
    assert posted == []
    assert replacement.wait() == replacement_response


def test_a_settlement_restamps_its_proof_of_life_on_every_completed_step(monkeypatch):
    """The routine-emission hold reads this stamp to decide a chain is still going.

    Without a restamp the chain looks frozen at its start time, and a long drill-down gets
    released and severed by the in-flight cap — the exact failure the hold exists to prevent.
    """
    _aa, te, _gt = _runtime(monkeypatch)
    coordinator = te._SETTLEMENT_COORDINATOR

    state = types.SimpleNamespace(
        sim_key="7", submitted={"request_id": "req-1"},
        progress_at=1000.0, done=threading.Event(),
    )
    monkeypatch.setattr(coordinator, "_active_by_identity", {"k": state})

    steps = [0.0, None]                     # one more step, then finish
    monkeypatch.setattr(coordinator, "_advance", lambda _s: steps.pop(0))
    monkeypatch.setattr(te.time, "time", lambda: 2000.0)

    coordinator._drive(state)

    assert coordinator.progress_at("7", "req-1") == 2000.0, (
        "a completed step must restamp the proof of life"
    )


def test_a_step_that_raises_leaves_the_proof_of_life_where_it_was(monkeypatch):
    """Only a COMPLETED step proves anything, so the stamp must follow the advance, not lead it.

    Stamping first would let a step that hangs or throws keep refreshing the proof of life, and
    the routine-emission hold would then never fire on a chain that has actually stopped moving —
    the precise failure the hold exists to prevent.
    """
    _aa, te, _gt = _runtime(monkeypatch)
    coordinator = te._SETTLEMENT_COORDINATOR

    state = types.SimpleNamespace(
        sim_key="7", submitted={"request_id": "req-1"},
        progress_at=1000.0, done=threading.Event(),
    )
    monkeypatch.setattr(coordinator, "_active_by_identity", {"k": state})

    def _explode(_state):
        raise RuntimeError("the step never landed")

    monkeypatch.setattr(coordinator, "_advance", _explode)
    monkeypatch.setattr(coordinator, "_cancel_deferred", lambda _s: None)
    monkeypatch.setattr(coordinator, "_finish", lambda _s, error=None: None)
    monkeypatch.setattr(te.time, "time", lambda: 2000.0)

    coordinator._drive(state)

    assert state.progress_at == 1000.0, (
        "a step that raised must not refresh the proof of life"
    )
