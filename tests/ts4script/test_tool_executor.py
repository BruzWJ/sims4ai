"""Dynamic action executor: enumerate available actions, then run the chosen one via `act`."""
from __future__ import annotations

import importlib
import sys
import threading
import time
import types
from pathlib import Path

import pytest

from ai_sim_mod import dispatch_coordinator

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


class MakeEspressoSuperInteraction:   # real affordances are tuned classes; __name__ is the label source
    guid64 = 1001


class _AOP:
    """The exact public AffordanceObjectPair fields used by the target EA build."""
    def __init__(self, aff, target, *, parameters=None, super_affordance=None):
        if not hasattr(aff, "potential_pie_menu_sub_interactions_gen"):
            aff.potential_pie_menu_sub_interactions_gen = classmethod(
                lambda _cls, _target, _context, _scoring_gsi_handler=None, **_kwargs: (),
            )
        self.affordance = aff
        self.target = target
        self.super_affordance = super_affordance or aff
        self.super_interaction = None
        self.interaction_parameters = parameters or {}
        self.executions = []

    def test(self, context):
        return context.sim._test_aop(self, context)

    def test_and_execute(self, context):
        test_result = self.test(context)
        if not test_result:
            return types.SimpleNamespace(
                test_result=False, execute_result=False, interaction=None,
            )
        interaction = context.sim._execute_aop(self, context)
        self.executions.append((context, interaction))
        return types.SimpleNamespace(
            test_result=True, execute_result=True, interaction=interaction,
        )


class _SimInstance:
    def __init__(self, pushed, *, tests=None):
        self.id = 1234
        self.inventory_component = None
        self._pushed = pushed
        self._tests = list(tests or (True,))
        self.test_calls = []

    def _test_aop(self, aop, ctx):
        self.test_calls.append((
            aop.affordance, aop.target, ctx, dict(aop.interaction_parameters),
        ))
        return self._tests.pop(0) if len(self._tests) > 1 else self._tests[0]

    def _execute_aop(self, aop, ctx):
        self._pushed.append((
            aop.affordance, aop.target, ctx, dict(aop.interaction_parameters),
        ))
        return types.SimpleNamespace()

    def test_super_affordance(self, *_args, **_kwargs):
        raise AssertionError("the cached AOP, not Sim.test_super_affordance, owns testing")

    def push_super_affordance(self, *_args, **_kwargs):
        raise AssertionError("the cached AOP, not Sim.push_super_affordance, owns execution")

    def potential_phone_interactions(self, ctx):
        return iter(())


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
            "receipt_id": "10000000-0000-4000-8000-000000000201",
            "request_id": request_id,
            "result_fingerprint": dispatch_coordinator.result_fingerprint(settled_results),
            "dispatch_ids": list(settled_results),
        }
    return response


def _stub_game(monkeypatch, *, objects):
    """Stub the Sims 4 modules the enumerator/executor touch."""
    services = types.ModuleType("services")
    services.object_manager = staticmethod(lambda: type(
        "M", (), {"get_valid_objects_gen": lambda self: iter(objects)}
    )())
    monkeypatch.setitem(sys.modules, "services", services)
    monkeypatch.setitem(sys.modules, "sims", types.ModuleType("sims"))
    ssi = types.ModuleType("sims.sim_info")
    ssi.SimInfo = type("SI", (), {})
    monkeypatch.setitem(sys.modules, "sims.sim_info", ssi)

    # Model the named Sims 4 contracts with opaque values. Tests must assert the semantic enum
    # members, never locally invented integer layouts.
    ic = types.ModuleType("interactions.context")
    class Ctx:
        SOURCE_PIE_MENU = object()
        SOURCE_AUTONOMY = object()
        SOURCE_SCRIPT = object()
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
    ic.QueueInsertStrategy = type(
        "QIS", (), {"LAST": object(), "NEXT": object(), "FIRST": object()}
    )
    ic.InteractionSource = type("Src", (), {
        "AUTONOMY": Ctx.SOURCE_AUTONOMY,
        "SCRIPT_WITH_USER_INTENT": Ctx.SOURCE_SCRIPT_WITH_USER_INTENT,
    })
    monkeypatch.setitem(sys.modules, "interactions", types.ModuleType("interactions"))
    monkeypatch.setitem(sys.modules, "interactions.context", ic)
    pr = types.ModuleType("interactions.priority")
    pr.Priority = type("P", (), {
        "Low": object(), "Normal": object(), "High": object(), "Critical": object(),
    })
    monkeypatch.setitem(sys.modules, "interactions.priority", pr)
    finisher = types.ModuleType("interactions.interaction_finisher")
    finisher.FinishingType = type(
        "FinishingType", (), {"NATURAL": object(), "CANCELED": object()}
    )
    monkeypatch.setitem(sys.modules, "interactions.interaction_finisher", finisher)


def _sim_info(sim_instance):
    return type("SI", (), {
        "first_name": "Bella", "last_name": "Goth", "sim_id": 1234, "age": "ADULT",
        "career_tracker": None,
        "get_sim_instance": staticmethod(lambda: sim_instance),
    })()


def _drain(gt):
    stop = threading.Event()

    def _loop():
        while not stop.is_set():
            gt._drain()
            time.sleep(0.002)

    t = threading.Thread(target=_loop, daemon=True)
    t.start()
    return stop, t


def _fresh_modules():
    import ai_sim_mod.available_actions as aa
    import ai_sim_mod.game_thread as gt
    import ai_sim_mod.tool_executor as te
    gt.stop()
    gt._GENERATION += 1
    gt._ACTIVE = True
    gt._SIM_THREAD_IDENT = threading.get_ident()
    importlib.reload(aa)
    importlib.reload(te)
    return aa, te, gt


def _execute_with_pump(gt, te, name, args, sim_info):
    stop, thread = _drain(gt)
    try:
        return te.execute(
            name,
            args,
            sim_info=sim_info,
            dispatch_id="00000000-0000-4000-8000-000000000201",
        )
    finally:
        stop.set()
        thread.join(timeout=1)


def test_unknown_tool_is_an_invalid_server_response(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, gt = _fresh_modules()
    with pytest.raises(te.http_client.ControlPlaneError, match="unknown tool") as error:
        _execute_with_pump(gt, te, "nope", {}, _sim_info(None))
    assert error.value.code == "INVALID_RESPONSE"


def test_act_without_action_id_is_an_invalid_server_response(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, gt = _fresh_modules()
    with pytest.raises(te.http_client.ControlPlaneError, match="invalid act arguments") as error:
        _execute_with_pump(gt, te, "act", {}, _sim_info(None))
    assert error.value.code == "INVALID_RESPONSE"


def test_valid_action_without_dispatch_id_is_rejected_before_execution(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, te, _gt = _fresh_modules()
    calls = []
    monkeypatch.setattr(
        aa, "execute_on_thread",
        lambda *_args, **_kwargs: calls.append((_args, _kwargs)) or {"status": "acted"},
    )

    with pytest.raises(te.http_client.ControlPlaneError, match="non-UUID dispatch id"):
        te.execute(
            "act",
            {"action_id": "valid-action", "reason": "", "preempt": False},
            sim_info=_sim_info(_SimInstance([])),
            dispatch_id=None,
        )
    assert calls == []


def test_act_rejects_every_noncanonical_argument_shape_before_execution(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, te, _gt = _fresh_modules()
    calls = []
    monkeypatch.setattr(
        aa, "execute_on_thread",
        lambda *_args, **_kwargs: calls.append((_args, _kwargs)) or {"status": "acted"},
    )

    invalid = [
        {"action_id": "valid-action", "reason": ""},
        {"action_id": "valid-action", "reason": "", "preempt": 1},
        {
            "action_id": "valid-action",
            "reason": "",
            "preempt": False,
            "priority": "high",
        },
        {
            "action_id": "valid-action",
            "reason": "",
            "preempt": False,
            "interrupt": True,
        },
    ]

    for args in invalid:
        with pytest.raises(te.http_client.ControlPlaneError, match="invalid act arguments"):
            te.execute(
                "act", args, sim_info=_sim_info(_SimInstance([])),
                dispatch_id="00000000-0000-4000-8000-000000000201",
            )
    assert calls == []


def test_snapshot_omits_objects_without_the_exact_menu_contract(monkeypatch):
    sim = _SimInstance([])
    obj = type("EspressoMachine", (), {"_super_affordances": (MakeEspressoSuperInteraction,)})()
    _stub_game(monkeypatch, objects=[obj])
    aa, _te, gt = _fresh_modules()

    stop, t = _drain(gt)
    try:
        snapshot = aa.snapshot(_sim_info(sim))
    finally:
        stop.set()
        t.join(timeout=1)

    actions = snapshot["available_actions"]
    # Private super-affordances lose AOP parameters and SI relationships. They must not be guessed.
    assert snapshot["available_actions_health"]["status"] == "partial"
    assert "potential_interactions_unavailable" in snapshot["available_actions_health"]["reasons"]
    assert actions == []


def test_act_runs_the_enumerated_affordance(monkeypatch):
    pushed = []
    sim = _SimInstance(pushed)
    class EspressoMachine:
        id = 42

        def __init__(self):
            self.aop = _AOP(MakeEspressoSuperInteraction, self)

        def potential_interactions(self, _context):
            return iter((self.aop,))

    obj = EspressoMachine()
    _stub_game(monkeypatch, objects=[obj])
    aa, te, gt = _fresh_modules()

    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))["available_actions"]
        aid = actions[0]["id"]
        out = te.execute(
            "act",
            {"action_id": aid, "reason": "drink coffee", "preempt": False},
            sim_info=_sim_info(sim),
            dispatch_id="00000000-0000-4000-8000-000000000201",
        )
    finally:
        stop.set()
        t.join(timeout=1)

    assert out["status"] == "acted"
    assert out["action_id"] == aid
    assert len(sim.test_calls) == 3                       # menu + revalidation + fresh menu
    assert len(pushed) == 1
    assert pushed[0][0:2] == (MakeEspressoSuperInteraction, obj)
    assert pushed[0][3] == {}


def test_act_unavailable_when_id_not_in_menu(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, gt = _fresh_modules()
    out = _execute_with_pump(
        gt,
        te,
        "act",
        {"action_id": "does-not-exist", "reason": "", "preempt": False},
        _sim_info(_SimInstance([])),
    )
    assert out["status"] == "unavailable", out


def test_action_id_is_stable_across_snapshots(monkeypatch):
    # The same affordance+target must keep the SAME id across re-scans, or the control plane's
    # loop guard and novelty damping (which key on the id) are silently defeated.
    sim = _SimInstance([])
    class EspressoMachine:
        id = 42
        def potential_interactions(self, _context):
            return iter((_AOP(MakeEspressoSuperInteraction, self),))
    obj = EspressoMachine()
    _stub_game(monkeypatch, objects=[obj])
    aa, _te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        first = aa.snapshot(_sim_info(sim))["available_actions"]
        time.sleep(2.1)                       # let the TTL lapse so it actually re-scans
        second = aa.snapshot(_sim_info(sim))["available_actions"]
    finally:
        stop.set()
        t.join(timeout=1)
    assert first[0]["id"] == second[0]["id"]


def test_stale_id_from_prior_snapshot_still_resolves(monkeypatch):
    # An id chosen from snapshot N must still execute after snapshot N+1 ran (slow round-trip).
    sim = _SimInstance([])
    class EspressoMachine:
        id = 42
        def potential_interactions(self, _context):
            return iter((_AOP(MakeEspressoSuperInteraction, self),))
    obj = EspressoMachine()
    _stub_game(monkeypatch, objects=[obj])
    aa, te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))["available_actions"]
        aid = actions[0]["id"]
        time.sleep(2.1)
        aa.snapshot(_sim_info(sim))           # a newer snapshot happens before we execute
        out = te.execute(
            "act",
            {"action_id": aid, "reason": "drink coffee", "preempt": False},
            sim_info=_sim_info(sim),
            dispatch_id="00000000-0000-4000-8000-000000000202",
        )
    finally:
        stop.set()
        t.join(timeout=1)
    assert out["status"] == "acted"


def test_act_reports_gone_when_revalidation_fails(monkeypatch):
    # The world moved: the affordance was valid when enumerated but fails the re-test at execute.
    sim = _SimInstance([], tests=(True, False))
    class EspressoMachine:
        id = 42
        def __init__(self):
            self.aop = _AOP(MakeEspressoSuperInteraction, self)
        def potential_interactions(self, _context):
            return iter((self.aop,))
    obj = EspressoMachine()
    _stub_game(monkeypatch, objects=[obj])
    aa, te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))["available_actions"]
        out = te.execute(
            "act",
            {"action_id": actions[0]["id"], "reason": "drink coffee", "preempt": False},
            sim_info=_sim_info(sim),
            dispatch_id="00000000-0000-4000-8000-000000000203",
        )
    finally:
        stop.set()
        t.join(timeout=1)
    assert out["status"] == "gone"
    assert sim._pushed == []                   # never pushed an affordance that failed revalidation


# ── ONE derivation for actions and events ────────────────────────────────────


def test_describe_is_the_same_derivation_the_action_menu_uses(monkeypatch):
    """`describe()` is what makes "what I can do" and "what I noticed" one vocabulary.

    The event hook used to build its own description and emit a hard-coded `social_incoming`,
    so a Sim could witness an interaction under one name and be offered the same interaction
    under another, with nothing to reveal they were the same thing in the world. Two derivations
    drift, and the drift is silent.
    """
    sim = _SimInstance([])
    class EspressoMachine:
        id = 42
        def potential_interactions(self, _context):
            return iter((_AOP(MakeEspressoSuperInteraction, self),))
    obj = EspressoMachine()
    _stub_game(monkeypatch, objects=[obj])
    aa, _te, gt = _fresh_modules()

    stop, t = _drain(gt)
    try:
        from_menu = aa.snapshot(_sim_info(sim))["available_actions"][0]
        directly = aa.describe(MakeEspressoSuperInteraction, obj, action_id=from_menu["id"])
    finally:
        stop.set()
        t.join(timeout=1)

    # Byte-identical: the menu entry IS a describe() call.
    assert directly == from_menu


def test_describe_names_an_affordance_it_has_never_seen(monkeypatch):
    """No catalogue. An interaction from a pack this mod has never heard of must describe itself
    correctly the first time it occurs — which is the whole reason event types are derived rather
    than enumerated."""
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()

    invented = type("PetTheDinosaurSuperInteraction", (), {"guid64": 99123})
    target = type("Dinosaur", (), {"id": 7788})()
    out = aa.describe(invented, target)

    assert out["label"] == "Pet The Dinosaur"     # cleaned from the class name, no table consulted
    assert out["target"] == "Dinosaur"
    assert out["id"]


def test_ordinary_actions_use_the_exact_user_directed_high_context(monkeypatch):
    """The source and priority our actions carry is a research decision, not a style one.

    It used to be SOURCE_AUTONOMY at Priority.Low, queued LAST — the same source the game's own
    autonomy uses. An action the model chose was therefore indistinguishable from one the engine
    chose, in the queue and in any log, while being displaced by everything (`can_priority_displace`
    requires strictly greater). Since autonomy re-pings a Sim with an empty queue after 1.5-2.5
    sim-minutes, the gaps between decisions were filled by the engine and the record could not say
    which was which.
    """
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()

    captured = {}
    import interactions.context as ic
    from interactions.priority import Priority

    def _capture(self, sim, source, priority, **kw):
        captured['source'] = source
        captured['priority'] = priority
        captured['insert'] = kw.get('insert_strategy')
        captured['run_priority'] = kw.get('run_priority')

    monkeypatch.setattr(ic.InteractionContext, '__init__', _capture)
    ctx = aa._autonomy_context(object(), False)

    assert ctx is not None, 'a None context crashes every caller'
    # SOURCE_SCRIPT_WITH_USER_INTENT is what `is_user_directed` tests for. It also arms the
    # engine's 25-sim-minute autonomy delay, so the game stops choosing for a Sim we are living.
    assert captured['source'] == ic.InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT
    assert captured['source'] != ic.InteractionContext.SOURCE_AUTONOMY
    assert captured['priority'] is Priority.High
    assert captured['run_priority'] is Priority.High
    assert captured['insert'] == ic.QueueInsertStrategy.NEXT


def test_preempting_actions_push_critical_but_run_high(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()

    captured = {}
    import interactions.context as ic
    from interactions.priority import Priority

    def _capture(self, sim, source, priority, **kw):
        captured['source'] = source
        captured['priority'] = priority
        captured['insert'] = kw.get('insert_strategy')
        captured['run_priority'] = kw.get('run_priority')

    monkeypatch.setattr(ic.InteractionContext, '__init__', _capture)
    ctx = aa._autonomy_context(object(), True)

    assert ctx is not None
    assert captured['source'] is ic.InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT
    assert captured['priority'] is Priority.Critical
    assert captured['run_priority'] is Priority.High
    assert captured['insert'] is ic.QueueInsertStrategy.NEXT


# ── set_aspiration: the one sanctioned game write ───────────────────────────

def _stub_aspiration_manager(monkeypatch, tracks):
    """Stub services.get_instance_manager for ASPIRATION_TRACK, returning `tracks` (name -> track)."""
    services = sys.modules["services"]
    class _Mgr:
        types = {i: t for i, t in enumerate(tracks)}  # noqa: RUF012
    services.get_instance_manager = staticmethod(lambda _t: _Mgr())
    res = types.ModuleType("sims4.resources")
    res.Types = types.SimpleNamespace(ASPIRATION_TRACK=1)
    sims4 = sys.modules.get("sims4") or types.ModuleType("sims4")
    sims4.resources = res
    monkeypatch.setitem(sys.modules, "sims4", sims4)
    monkeypatch.setitem(sys.modules, "sims4.resources", res)


def test_set_aspiration_writes_primary_aspiration(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, gt = _fresh_modules()
    track = type("AspirationTrack_Author", (), {"is_valid_for_sim": staticmethod(lambda _s: True)})
    _stub_aspiration_manager(monkeypatch, [track])

    class SI:
        def __init__(self):
            self._primary_aspiration = None
            self.write_thread = None

        @staticmethod
        def get_sim_instance():
            return None

        @property
        def primary_aspiration(self):
            return self._primary_aspiration

        @primary_aspiration.setter
        def primary_aspiration(self, value):
            self.write_thread = threading.get_ident()
            self._primary_aspiration = value

    si = SI()
    out = _execute_with_pump(
        gt, te, "set_aspiration", {"aspiration": "AspirationTrack_Author"}, si
    )
    assert out["status"] == "acted"
    assert si.primary_aspiration is track   # THE write happened, to the verified attribute
    assert si.write_thread == gt.sim_thread_ident()


def test_set_aspiration_refuses_a_track_invalid_for_this_sim(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, gt = _fresh_modules()
    track = type("AspirationTrack_Adult", (), {"is_valid_for_sim": staticmethod(lambda _s: False)})
    _stub_aspiration_manager(monkeypatch, [track])

    class SI:
        primary_aspiration = None
        get_sim_instance = staticmethod(lambda: None)
    si = SI()
    out = _execute_with_pump(
        gt, te, "set_aspiration", {"aspiration": "AspirationTrack_Adult"}, si
    )
    assert out["status"] == "failed"
    assert si.primary_aspiration is None    # no write on refusal


def test_set_aspiration_unknown_id_fails_without_writing(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, gt = _fresh_modules()
    _stub_aspiration_manager(monkeypatch, [])
    class SI:
        primary_aspiration = "unchanged"
        get_sim_instance = staticmethod(lambda: None)
    si = SI()
    out = _execute_with_pump(gt, te, "set_aspiration", {"aspiration": "Nope"}, si)
    assert out["status"] == "failed"
    assert si.primary_aspiration == "unchanged"


# ─── the full pie menu, the always-available phone, and nearest-first scanning ───


def _vec(x):
    return type("V", (), {"x": float(x), "z": 0.0})()


def test_component_pie_leaves_use_the_exact_aop_pipeline(monkeypatch):
    class Recipe:
        guid64 = 2101
        get_name = staticmethod(lambda _target, _context, recipe=None: "Cook %s" % recipe)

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
    _stub_game(monkeypatch, objects=objects)
    aa, _te, gt = _fresh_modules()
    stop, thread = _drain(gt)
    try:
        snapshot = aa.snapshot(_sim_info(sim))
        labels = {action["label"]: action for action in snapshot["available_actions"]}
        assert {"Choice", "Cook soup", "Cook cake"} == set(labels)
        assert labels["Cook soup"]["id"] != labels["Cook cake"]["id"]
        assert station.expansion == {"surface": "object"}
        out = aa.execute_on_thread(
            _sim_info(sim), labels["Cook cake"]["id"],
            dispatch_id="00000000-0000-4000-8000-000000000206", preempt=False,
        )
        assert out["status"] == "acted"
        assert sim._pushed[0][0:2] == (Recipe, station)
        assert sim._pushed[0][3] == {"recipe": "cake"}

        objects[:] = [Station(57, BrokenChoice)]
        aa._last_snapshot.clear()
        broken = aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); thread.join(timeout=1)

    assert any(action["label"] == "Broken Choice" for action in broken["available_actions"])
    assert "pie_menu_sub_interactions_failed" in broken["available_actions_health"]["reasons"]


def test_aop_id_covers_tuning_target_super_relationship_and_canonical_parameters(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    target_a = type("Target", (), {"id": 11})()
    target_b = type("Target", (), {"id": 12})()
    affordance = type("ParameterizedMixer", (), {"guid64": 101})
    super_a = type("SocialSuper", (), {"guid64": 201})
    super_b = type("OtherSocialSuper", (), {"guid64": 202})

    first = _AOP(
        affordance, target_a, super_affordance=super_a,
        parameters={"picked_item_ids": {9, 3}, "recipe": ["tea", 2]},
    )
    reordered = _AOP(
        affordance, target_a, super_affordance=super_a,
        parameters={"recipe": ["tea", 2], "picked_item_ids": {3, 9}},
    )
    changed_parameter = _AOP(
        affordance, target_a, super_affordance=super_a,
        parameters={"picked_item_ids": {3, 10}, "recipe": ["tea", 2]},
    )
    changed_super = _AOP(
        affordance, target_a, super_affordance=super_b,
        parameters={"picked_item_ids": {3, 9}, "recipe": ["tea", 2]},
    )
    changed_target = _AOP(
        affordance, target_b, super_affordance=super_a,
        parameters={"picked_item_ids": {3, 9}, "recipe": ["tea", 2]},
    )
    class OtherAOP(_AOP):
        pass
    changed_aop_type = OtherAOP(
        affordance, target_a, super_affordance=super_a,
        parameters={"picked_item_ids": {3, 9}, "recipe": ["tea", 2]},
    )

    assert aa._aop_id(first) == aa._aop_id(reordered)
    assert len({
        aa._aop_id(first), aa._aop_id(changed_parameter),
        aa._aop_id(changed_super), aa._aop_id(changed_target), aa._aop_id(changed_aop_type),
    }) == 5


def test_parameterized_aops_use_the_native_parameter_aware_name_and_category(monkeypatch):
    coffee_category = type("PieMenuCategory_Coffee", (), {})
    tea_category = type("PieMenuCategory_Tea", (), {})

    class MakeDrink:
        guid64 = 707

        @staticmethod
        def get_name(_target, _context, recipe=None):
            return "Make %s" % recipe

        @staticmethod
        def get_pie_menu_category(recipe=None):
            return coffee_category if recipe == "coffee" else tea_category

    class Kettle:
        id = 808

        def potential_interactions(self, _context):
            return iter((
                _AOP(MakeDrink, self, parameters={"recipe": "coffee"}),
                _AOP(MakeDrink, self, parameters={"recipe": "tea"}),
            ))

    sim = _SimInstance([])
    _stub_game(monkeypatch, objects=[Kettle()])
    aa, _te, gt = _fresh_modules()
    stop, thread = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))["available_actions"]
    finally:
        stop.set(); thread.join(timeout=1)

    drinks = {action["label"]: action for action in actions if action["label"].startswith("Make ")}
    assert set(drinks) == {"Make coffee", "Make tea"}
    assert drinks["Make coffee"]["category"] == "coffee"
    assert drinks["Make tea"]["category"] == "tea"
    assert drinks["Make coffee"]["id"] != drinks["Make tea"]["id"]


def test_category_rejects_attribute_aliases_without_the_exact_method(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    category = type("PieMenuCategory_Social", (), {})
    affordance = type("Talk", (), {
        "category": category,
        "pie_menu_category": category,
    })

    assert aa._category_for(affordance) == ""


def test_inventory_rejects_private_object_collections_when_not_iterable(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    hidden_item = object()

    class Inventory:
        _objects = {1: hidden_item}
        objects = {1: hidden_item}

    state = {"complete": True, "reasons": []}
    sim = types.SimpleNamespace(inventory_component=Inventory())

    assert aa._inventory_objects(sim, state) == []
    assert state == {"complete": False, "reasons": ["inventory_scan_failed"]}


def test_object_manager_rejects_values_alias_without_exact_generator(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    state = {"complete": True, "reasons": []}
    manager = types.SimpleNamespace(values=lambda: [object()])

    assert aa._valid_objects(manager, state) == []
    assert state == {"complete": False, "reasons": ["scan_incomplete"]}


def test_sim_detection_requires_sim_info_identity_not_a_class_name(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    named_sim = type("Sim", (), {"id": 41})()
    actual_sim = types.SimpleNamespace(
        id=42,
        sim_info=types.SimpleNamespace(sim_id=99),
    )
    malformed_sim = types.SimpleNamespace(
        sim_id=88,
        sim_info=types.SimpleNamespace(id=99),
    )

    assert aa._is_sim(named_sim) is False
    assert aa._is_sim(actual_sim) is True
    assert aa._persistent_ident(actual_sim) == ["sim", 99]
    assert aa._is_sim(malformed_sim) is False
    assert aa._persistent_ident(malformed_sim) is None


def test_snapshot_key_requires_the_canonical_sim_info_id(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()

    for value in (None, 0, -1, "1234", True):
        with pytest.raises(ValueError):
            aa._sim_key(types.SimpleNamespace(sim_id=value))
    assert aa._sim_key(types.SimpleNamespace(sim_id=1234)) == "1234"


def test_unencodable_aop_is_omitted_and_menu_reports_partial(monkeypatch):
    class Affordance:
        guid64 = 303

    class Target:
        id = 404
        def potential_interactions(self, _context):
            return iter((_AOP(Affordance, self, parameters={"opaque": object()}),))

    sim = _SimInstance([])
    _stub_game(monkeypatch, objects=[Target()])
    aa, _te, gt = _fresh_modules()
    stop, thread = _drain(gt)
    try:
        snapshot = aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); thread.join(timeout=1)

    assert snapshot["available_actions"] == []
    assert snapshot["available_actions_health"]["status"] == "partial"
    assert "aop_identity_unencodable" in snapshot["available_actions_health"]["reasons"]


def test_aop_that_changes_while_being_tested_is_not_published_under_a_stale_id(monkeypatch):
    class Affordance:
        guid64 = 505

    class Target:
        id = 606

        def __init__(self):
            self.aop = _AOP(Affordance, self, parameters={"choice": "offered"})

        def potential_interactions(self, _context):
            return iter((self.aop,))

    target = Target()

    class MutatingSim(_SimInstance):
        def _test_aop(self, aop, context):
            result = super()._test_aop(aop, context)
            target.aop.interaction_parameters["choice"] = "changed"
            return result

    sim = MutatingSim([])
    _stub_game(monkeypatch, objects=[target])
    aa, _te, gt = _fresh_modules()
    stop, thread = _drain(gt)
    try:
        snapshot = aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); thread.join(timeout=1)

    assert snapshot["available_actions"] == []
    assert snapshot["available_actions_health"]["status"] == "partial"
    assert "aop_changed_during_test" in snapshot["available_actions_health"]["reasons"]


def test_context_does_not_fall_back_when_user_intent_contract_is_missing(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    import interactions.context as context_module
    monkeypatch.delattr(context_module.InteractionContext, "SOURCE_SCRIPT_WITH_USER_INTENT")

    assert aa._autonomy_context(object(), False) is None


def test_aop_contract_does_not_require_sim_level_test_or_push_methods(monkeypatch):
    class ExactAopSim:
        id = 10

        def __init__(self):
            self.aop = _AOP(MakeEspressoSuperInteraction, self)
            self.test_calls = []
            self.executed = []

        def potential_phone_interactions(self, _context):
            return iter((self.aop,))

        def _test_aop(self, aop, context):
            self.test_calls.append((aop, context))
            return True

        def _execute_aop(self, aop, context):
            self.executed.append((aop, context))
            return types.SimpleNamespace()

    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    sim = ExactAopSim()
    aa._reward_actions = lambda *_args, **_kwargs: []
    aa._club_actions = lambda *_args, **_kwargs: []
    aa._calendar_actions = lambda *_args, **_kwargs: []
    aa._map_navigation_targets = lambda *_args, **_kwargs: []

    actions, cache, health = aa._gather(_sim_info(sim), 40)
    assert len(actions) == 1
    assert health == {"status": "ready", "reasons": []}
    aa._cache[aa._sim_key(_sim_info(sim))] = cache
    assert aa.execute_on_thread(
        _sim_info(sim), actions[0]["id"],
        dispatch_id="00000000-0000-4000-8000-000000000205", preempt=False,
    )["status"] == "acted"
    assert sim.executed[0][0] is sim.aop
    assert not hasattr(sim, "test_super_affordance")
    assert not hasattr(sim, "push_super_affordance")


def test_menu_health_distinguishes_ready_empty_from_unavailable(monkeypatch):
    sim = _SimInstance([])
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    monkeypatch.setattr(aa, "_calendar_actions", lambda *_args, **_kwargs: [])
    monkeypatch.setattr(aa, "_club_actions", lambda *_args, **_kwargs: [])
    monkeypatch.setattr(aa, "_map_navigation_targets", lambda *_args, **_kwargs: [])

    actions, _cache, health = aa._gather(_sim_info(sim), 40)
    assert actions == []
    assert health == {"status": "ready", "reasons": []}

    monkeypatch.setattr(aa, "_autonomy_context", lambda _sim, _preempt: None)
    actions, _cache, health = aa._gather(_sim_info(sim), 40)
    assert actions == []
    assert health == {"status": "unavailable", "reasons": ["interaction_context_unavailable"]}


def test_inventory_sale_uses_stack_remove_currency_telemetry_and_destroy(monkeypatch):
    calls = {}

    class Item:
        id = 77
        current_value = 12
        non_deletable_by_user = False
        catalog_name = "Wild Mushroom"
        definition = types.SimpleNamespace(tuning_file_id=9001)

        @staticmethod
        def stack_count():
            return 3

        def potential_interactions(self, _ctx):
            return iter(())

        @staticmethod
        def get_tags():
            return {"collectible", "plant"}

    item = Item()

    class Inventory(list):
        def try_remove_object_by_id(self, item_id, count=1, sold=False):
            calls["remove"] = (item_id, count, sold)
            if sold:
                # SimInventoryComponent performs this hook internally when `sold=True`.
                self.publish_sell_from_inventory_telemetry(item.definition.tuning_file_id)
            return True

        def publish_sell_from_inventory_telemetry(self, tuning_id):
            calls["telemetry"] = tuning_id

    inventory = Inventory((item,))
    sim = _SimInstance([])
    sim.inventory_component = inventory

    class Household:
        def add_currency_amount(self, *args, **kwargs):
            calls["currency"] = (args, kwargs)

    info = _sim_info(sim)
    info.household = Household()
    _stub_game(monkeypatch, objects=[])
    services = sys.modules["services"]
    services.get_reset_and_delete_service = lambda: types.SimpleNamespace(
        trigger_batch_destroy=lambda objects: calls.setdefault("destroy", objects)
    )

    bucks = types.ModuleType("bucks")
    bucks_enums = types.ModuleType("bucks.bucks_enums")
    bucks_enums.BucksType = types.SimpleNamespace(INVALID=0)
    monkeypatch.setitem(sys.modules, "bucks", bucks)
    monkeypatch.setitem(sys.modules, "bucks.bucks_enums", bucks_enums)
    protocolbuffers = types.ModuleType("protocolbuffers")
    consts = types.ModuleType("protocolbuffers.Consts_pb2")
    consts.TELEMETRY_OBJECT_SELL = 123
    protocolbuffers.Consts_pb2 = consts
    monkeypatch.setitem(sys.modules, "protocolbuffers", protocolbuffers)
    monkeypatch.setitem(sys.modules, "protocolbuffers.Consts_pb2", consts)

    aa, _te, gt = _fresh_modules()
    stop, thread = _drain(gt)
    try:
        sale = next(a for a in aa.snapshot(info)["available_actions"]
                    if a["category"] == "inventory" and a["label"].startswith("Sell"))
    finally:
        stop.set(); thread.join(timeout=1)

    assert "§36" in sale["label"]
    out = aa.execute_on_thread(
        info, sale["id"], dispatch_id="00000000-0000-4000-8000-000000000205", preempt=False
    )
    assert out["status"] == "acted"
    assert calls["remove"] == (77, 3, True)
    assert calls["currency"][0][1:3] == (36, 123)
    assert calls["currency"][1]["tags"] == frozenset(("collectible", "plant"))
    assert calls["telemetry"] == 9001
    assert calls["destroy"] == [item]


def test_reward_is_revalidated_at_execution_and_refreshes_native_store(monkeypatch):
    class Reward:
        guid64 = 5150
        __name__ = "Reward_EnergizedPotion"

        def __init__(self):
            self.valid = True

        def is_valid(self, _sim_info):
            return self.valid

    reward = Reward()

    class Tracker:
        SATISFACTION_STORE_ITEMS = {reward: types.SimpleNamespace(cost=25)}

        def __init__(self):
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
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    action, resolver = aa._reward_actions(info)[0]
    aa._cache[aa._sim_key(info)] = {action["id"]: resolver}

    reward.valid = False
    assert aa.execute_on_thread(
        info, action["id"], dispatch_id="00000000-0000-4000-8000-000000000206", preempt=False
    )["status"] == "gone"
    assert tracker.purchases == []

    reward.valid = True
    assert aa.execute_on_thread(
        info, action["id"], dispatch_id="00000000-0000-4000-8000-000000000207", preempt=False
    )["status"] == "acted"
    assert tracker.purchases == [5150]
    assert tracker.sent == 1


def test_calendar_action_executes_a_fully_bound_plan_without_opening_ui(monkeypatch):
    sim = _SimInstance([])
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    info = _sim_info(sim)
    plan = {
        "kind": "calendar_schedule",
        "identity": (7001, 1234, ((1234, 8001),), 9001, 123456, True, ()),
        "zone_id": 9001,
        "label": "Schedule Birthday Party in one hour",
    }
    monkeypatch.setattr(aa.calendar_actions, "enumerate_plans", lambda _info: ([plan], []))
    action, resolver = aa._calendar_actions(info)[0]
    aa._cache[aa._sim_key(info)] = {action["id"]: resolver}
    calls = []
    monkeypatch.setattr(
        aa.calendar_actions,
        "execute_plan",
        lambda bound, selected: calls.append((bound, selected)) or {
            "status": "acted", "action_id": bound["action_id"], "calendar_entry_id": 33,
        },
    )

    assert aa.execute_on_thread(
        info, action["id"], dispatch_id="00000000-0000-4000-8000-000000000208", preempt=False
    )["status"] == "acted"
    assert calls == [(resolver, info)]
    assert action["label"] == "Schedule Birthday Party in one hour"
    assert action["target"] == "calendar"
    authored_descriptor = "%s %s" % (action["label"], action["target"])
    assert "Sim-hour" not in authored_descriptor
    assert "9001" not in authored_descriptor


def test_club_perk_gate_enforces_cost_prerequisites_conflicts_and_tests(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    aa, _te, _gt = _fresh_modules()
    resolver_module = types.ModuleType("event_testing.resolver")
    resolver_module.SingleSimResolver = lambda owner: ("resolver", owner)
    event_testing = types.ModuleType("event_testing")
    event_testing.resolver = resolver_module
    monkeypatch.setitem(sys.modules, "event_testing", event_testing)
    monkeypatch.setitem(sys.modules, "event_testing.resolver", resolver_module)

    required = object()
    conflict = object()

    class Tests:
        allowed = True

        def run_tests(self, resolver=None):
            assert resolver == ("resolver", "club")
            return self.allowed

    tests = Tests()
    class Perk:
        associated_bucks_type = "club_bucks"
        unlock_cost = 100
        required_unlocks = (required,)
        conflicting_perks = (conflict,)
        available_for_puchase_tests = tests

    perk = Perk()

    class Tracker:
        balance = 100
        unlocked = {required}

        def is_perk_unlocked(self, candidate):
            return candidate in self.unlocked

        def get_bucks_amount_for_type(self, _bucks_type):
            return self.balance

    tracker = Tracker()
    assert aa._club_perk_available(tracker, perk, "club") is True
    tracker.balance = 99
    assert aa._club_perk_available(tracker, perk, "club") is False
    tracker.balance = 100
    tracker.unlocked.clear()
    assert aa._club_perk_available(tracker, perk, "club") is False
    tracker.unlocked.update((required, conflict))
    assert aa._club_perk_available(tracker, perk, "club") is False
    tracker.unlocked.remove(conflict)
    tests.allowed = False
    assert aa._club_perk_available(tracker, perk, "club") is False


def test_navigation_is_tested_in_snapshot_and_executes_the_cached_exact_aop(monkeypatch):
    calls = {"build": [], "generated": []}
    sim = _SimInstance([])
    info = _sim_info(sim)
    _stub_game(monkeypatch, objects=[])
    sys.modules["services"].current_zone_id = lambda: 101
    aa, _te, _gt = _fresh_modules()
    monkeypatch.setattr(aa, "_reward_actions", lambda *_args, **_kwargs: [])
    monkeypatch.setattr(aa, "_club_actions", lambda *_args, **_kwargs: [])
    monkeypatch.setattr(aa, "_calendar_actions", lambda *_args, **_kwargs: [])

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
    sims4_math.Vector3 = lambda *xyz: ("vector",) + xyz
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
    monkeypatch.setattr(
        aa, "_map_navigation_targets", lambda *_args, **_kwargs: [destination]
    )
    actions, cache, health = aa._gather(info, 40)
    action = next(item for item in actions if item["category"] == "navigation")
    aa._cache[aa._sim_key(info)] = cache

    assert health == {"status": "ready", "reasons": []}
    assert action["id"] == aa._stable_id("navigate", "area:8:4")
    assert len(sim.test_calls) == 1
    assert calls["build"] == [(
        sim, ("vector", 1.0, 2.0, 3.0), (101, 4, "world"), "terrain-pick",
        terrain.TerrainPoint,
    )]
    snapshot_context = calls["generated"][0][1]
    assert calls["generated"] == [(target, built["context"])]
    assert snapshot_context is built["context"]
    assert snapshot_context.pick is built["pick"]
    assert snapshot_context.pick.target is target
    assert snapshot_context.group_id == 1
    assert sim.test_calls[0] == (
        GoHere, target, snapshot_context, {"routing": "exact"},
    )
    resolver = cache[action["id"]]
    assert resolver["aop"].target is target
    assert resolver["target"] is target
    assert resolver["pick"] is built["pick"]
    assert resolver["group_id"] == 1

    assert aa.execute_on_thread(
        info, action["id"], dispatch_id="00000000-0000-4000-8000-000000000209", preempt=False
    )["status"] == "acted"
    assert len(calls["build"]) == 1
    assert len(calls["generated"]) == 1
    execution_context = sim.test_calls[-1][2]
    assert execution_context is not snapshot_context
    context_type = sys.modules["interactions.context"].InteractionContext
    priority_type = sys.modules["interactions.priority"].Priority
    insert_strategy = sys.modules["interactions.context"].QueueInsertStrategy
    assert execution_context.source is context_type.SOURCE_SCRIPT_WITH_USER_INTENT
    assert execution_context.priority is priority_type.High
    assert execution_context.run_priority is priority_type.High
    assert execution_context.insert_strategy is insert_strategy.NEXT
    assert execution_context.pick is built["pick"]
    assert execution_context.group_id == 1
    assert sim.test_calls[-1] == (
        GoHere, target, execution_context, {"routing": "exact"},
    )
    assert sim._pushed == [(
        GoHere, target, execution_context, {"routing": "exact"},
    )]
    assert resolver["aop"].executions[0][0] is execution_context
    sim._tests = [False]
    scan_state = {"complete": True, "reasons": []}
    assert aa._terrain_navigation_choice(
        sim, destination, scan_state
    ) is None
    assert scan_state == {"complete": True, "reasons": []}

    sim_commands._build_terrain_interaction_target_and_context = (
        lambda *_args: (target, object())
    )
    scan_state = {"complete": True, "reasons": []}
    assert aa._terrain_navigation_choice(sim, destination, scan_state) is None
    assert scan_state == {
        "complete": False, "reasons": ["navigation_aop_unavailable"],
    }


def test_snapshot_offers_the_always_available_phone_in_an_empty_room(monkeypatch):
    class CallSomeone:
        __name__ = "CallSomeone"
        guid64 = 3001

    class _SimWithPhone(_SimInstance):
        def potential_phone_interactions(self, ctx):
            return iter([_AOP(CallSomeone, self)])

    sim = _SimWithPhone([])
    _stub_game(monkeypatch, objects=[])          # NOTHING nearby
    aa, _te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))["available_actions"]
    finally:
        stop.set(); t.join(timeout=1)
    # The phone travels with the Sim: an empty room still offers phone actions.
    assert any("Call" in a["label"] for a in actions)


def test_partial_phone_generator_marks_action_health_partial(monkeypatch):
    class CallSomeone:
        __name__ = "CallSomeone"
        guid64 = 3001

    class _BrokenPhone(_SimInstance):
        def potential_phone_interactions(self, _ctx):
            yield _AOP(CallSomeone, self)
            raise RuntimeError("pack interaction generator failed halfway")

    sim = _BrokenPhone([])
    _stub_game(monkeypatch, objects=[])
    aa, _te, gt = _fresh_modules()
    stop, thread = _drain(gt)
    try:
        snapshot = aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); thread.join(timeout=1)

    assert any("Call" in a["label"] for a in snapshot["available_actions"])
    assert snapshot["available_actions_health"]["status"] == "partial"
    assert "phone_menu_failed" in snapshot["available_actions_health"]["reasons"]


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
    _stub_game(monkeypatch, objects=[far, near])  # far is FIRST in manager order
    aa, _te, gt = _fresh_modules()
    monkeypatch.setattr(aa, "_MAX_OBJECTS", 1)     # only one object survives the cap
    far_navigation_id = aa._stable_id("navigate", "object:2")
    monkeypatch.setattr(aa, "_map_navigation_targets", lambda *_args, **_kwargs: [{
        "kind": "object", "semantic_id": "object:2", "label": "Go to Far Object",
        "target_label": "Far Object", "position": [500.0, 0.0, 0.0], "level": 0,
        "object": far,
    }])
    monkeypatch.setattr(
        aa,
        "_terrain_navigation_choice",
        lambda _sim, _destination, _scan_state=None: (
            {
                "id": far_navigation_id, "label": "Go to Far Object",
                "target": "Far Object", "category": "navigation",
                "commodities": [], "social": False,
            },
            {"kind": "navigate", "label": "Go to Far Object", "mapped_object": far},
        ),
    )
    stop, t = _drain(gt)
    try:
        snapshot = aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); t.join(timeout=1)
    sim_cache = aa._cache[aa._sim_key(_sim_info(sim))]
    scanned = {
        getattr(c["target"], "id", None)
        for c in sim_cache.values()
        if c.get("kind") == "aop"
    }
    assert 1 in scanned          # the NEAR object was scanned despite being second in manager order
    assert 2 not in scanned      # the far one was dropped by the cap
    assert any(item["id"] == far_navigation_id for item in snapshot["available_actions"])
    assert sim_cache[far_navigation_id]["mapped_object"] is far
    assert snapshot["available_actions_health"]["status"] == "partial"
    assert "nearby_object_cap" in snapshot["available_actions_health"]["reasons"]


def test_snapshot_is_cached_per_sim_never_served_across_sims(monkeypatch):
    # THE high-severity bug the review caught: a time-only snapshot cache handed Sim B the menu
    # enumerated for Sim A when both were driven inside the 2s TTL window. Each Sim must get its OWN.
    class CallAlice:
        __name__ = "CallAlice"
        guid64 = 5001

    class CallBob:
        __name__ = "CallBob"
        guid64 = 5002

    class _SimA(_SimInstance):
        def potential_phone_interactions(self, ctx):
            return iter([_AOP(CallAlice, self)])

    class _SimB(_SimInstance):
        def potential_phone_interactions(self, ctx):
            return iter([_AOP(CallBob, self)])

    def _info(sid, sim):
        return type("SI", (), {"sim_id": sid, "first_name": "X", "last_name": "Y",
                               "career_tracker": None,
                               "get_sim_instance": staticmethod(lambda: sim)})()

    _stub_game(monkeypatch, objects=[])
    aa, _te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        menu_a = aa.snapshot(_info(1, _SimA([])))["available_actions"]
        menu_b = aa.snapshot(_info(2, _SimB([])))["available_actions"]  # same TTL window
    finally:
        stop.set(); t.join(timeout=1)
    assert any("Alice" in a["label"] for a in menu_a)
    assert any("Bob" in a["label"] for a in menu_b)   # B got ITS OWN phone menu...
    assert not any("Alice" in a["label"] for a in menu_b)  # ...not A's cached one


def test_response_loop_executes_each_dispatch_once_and_requires_receipts(monkeypatch):
    import ai_sim_mod.tool_executor as te

    executed = []
    posted = []

    def execute(name, args, **kwargs):
        executed.append((name, args, kwargs["dispatch_id"]))
        return {"status": "acted", "ordinal": len(executed)}

    def post_tools_result(body):
        posted.append(body)
        dispatch_id = next(iter(body["results"]))
        next_calls = [] if dispatch_id == "00000000-0000-4000-8000-000000000202" else [
            {
                "id": "00000000-0000-4000-8000-000000000202",
                "name": "act",
                "args": {"action_id": "nap", "reason": "tired", "preempt": False},
            },
        ]
        return _wire_response("00000000-0000-4000-8000-000000000403", next_calls, body["results"])

    monkeypatch.setattr(te, "execute", execute)
    monkeypatch.setattr(te.http_client, "post_tools_result", post_tools_result)

    final = te.run_response_loop(_wire_response(
        "00000000-0000-4000-8000-000000000403",
        [
            {
                "id": "00000000-0000-4000-8000-000000000201",
                "name": "act",
                "args": {"action_id": "eat", "reason": "hungry", "preempt": False},
            },
        ],
    ), "00000000-0000-4000-8000-000000000403", sim_info=object(), generation=8)

    assert executed == [
        (
            "act",
            {"action_id": "eat", "reason": "hungry", "preempt": False},
            "00000000-0000-4000-8000-000000000201",
        ),
        (
            "act",
            {"action_id": "nap", "reason": "tired", "preempt": False},
            "00000000-0000-4000-8000-000000000202",
        ),
    ]
    assert posted == [
        {
            "request_id": "00000000-0000-4000-8000-000000000403",
            "results": {"00000000-0000-4000-8000-000000000201": {"status": "acted", "ordinal": 1}},
        },
        {
            "request_id": "00000000-0000-4000-8000-000000000403",
            "results": {"00000000-0000-4000-8000-000000000202": {"status": "acted", "ordinal": 2}},
        },
    ]
    assert final["tool_calls"] == []


def test_response_loop_does_not_execute_again_when_delivery_remains_ambiguous(monkeypatch):
    import pytest
    import ai_sim_mod.tool_executor as te

    executed = []
    monkeypatch.setattr(
        te,
        "execute",
        lambda name, args, **kwargs: executed.append(kwargs["dispatch_id"]) or {"status": "acted"},
    )
    monkeypatch.setattr(
        te.http_client,
        "post_tools_result",
        lambda _body: (_ for _ in ()).throw(te.http_client.ControlPlaneUnreachable("response lost")),
    )

    with pytest.raises(te.http_client.ControlPlaneUnreachable):
        te.run_response_loop(_wire_response(
            "00000000-0000-4000-8000-000000000403",
            [
                {
                    "id": "00000000-0000-4000-8000-000000000201",
                    "name": "act",
                    "args": {"action_id": "eat", "reason": "hungry", "preempt": False},
                },
            ],
        ), "00000000-0000-4000-8000-000000000403")

    assert executed == ["00000000-0000-4000-8000-000000000201"]
