"""Dynamic action executor: enumerate available actions, then run the chosen one via `act`."""
from __future__ import annotations

import importlib
import sys
import threading
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


class MakeEspressoSuperInteraction:   # real affordances are tuned classes; __name__ is the label source
    pass


class _SimInstance:
    def __init__(self, pushed):
        self._pushed = pushed

    def test_super_affordance(self, aff, target, ctx):
        return True   # valid right now

    def push_super_affordance(self, aff, target, ctx):
        assert ctx is not None            # never None (would crash in-game)
        self._pushed.append((aff, target))
        return True


def _stub_game(monkeypatch, *, objects):
    """Stub the Sims 4 modules the enumerator/executor touch."""
    services = types.ModuleType("services")
    services.object_manager = staticmethod(lambda: type("M", (), {"values": lambda self: list(objects)})())
    monkeypatch.setitem(sys.modules, "services", services)
    monkeypatch.setitem(sys.modules, "sims", types.ModuleType("sims"))
    ssi = types.ModuleType("sims.sim_info")
    ssi.SimInfo = type("SI", (), {})
    monkeypatch.setitem(sys.modules, "sims.sim_info", ssi)

    # Models the REAL interaction API, not just the subset the mod used to touch. The stub
    # previously offered only SOURCE_AUTONOMY / Priority.Low / QueueInsertStrategy.LAST, so it
    # encoded the very assumption that turned out to be wrong — and when the mod was corrected to
    # push as user-directed, every enumeration test failed with "0 actions" because the context
    # builder hit AttributeError on the missing names and returned None. A stub that models less
    # than the game does not fail the change, it fails the fix.
    ic = types.ModuleType("interactions.context")
    ic.InteractionContext = type("Ctx", (), {
        "SOURCE_PIE_MENU": 0,
        "SOURCE_AUTONOMY": 1,
        "SOURCE_SCRIPT": 2,
        "SOURCE_SCRIPT_WITH_USER_INTENT": 3,
        "__init__": lambda self, sim, source, priority, **kw: None,
    })
    ic.QueueInsertStrategy = type("QIS", (), {"LAST": 0, "NEXT": 1, "FIRST": 2})
    ic.InteractionSource = type("Src", (), {"AUTONOMY": 1, "SCRIPT_WITH_USER_INTENT": 3})
    monkeypatch.setitem(sys.modules, "interactions", types.ModuleType("interactions"))
    monkeypatch.setitem(sys.modules, "interactions.context", ic)
    pr = types.ModuleType("interactions.priority")
    pr.Priority = type("P", (), {"Low": 1, "Normal": 2, "High": 3, "Critical": 4})
    monkeypatch.setitem(sys.modules, "interactions.priority", pr)


def _sim_info(sim_instance):
    return type("SI", (), {
        "first_name": "Bella", "last_name": "Goth", "sim_id": 1234,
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
    importlib.reload(aa)
    importlib.reload(te)
    return aa, te, gt


def test_unknown_tool_returns_error(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, _gt = _fresh_modules()
    out = te.execute("nope", {}, sim_info=_sim_info(None))
    assert "error" in out


def test_act_without_action_id_fails(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, _gt = _fresh_modules()
    out = te.execute("act", {}, sim_info=_sim_info(None))
    assert out["status"] == "failed"


def test_snapshot_enumerates_valid_affordances(monkeypatch):
    pushed = []
    sim = _SimInstance(pushed)
    obj = type("EspressoMachine", (), {"_super_affordances": (MakeEspressoSuperInteraction,)})()
    _stub_game(monkeypatch, objects=[obj])
    aa, _te, gt = _fresh_modules()

    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))
    finally:
        stop.set()
        t.join(timeout=1)

    assert len(actions) == 1
    assert actions[0]["label"] == "Make Espresso"        # cleaned from the class name
    assert actions[0]["target"] == "EspressoMachine"
    assert actions[0]["id"].startswith("a")


def test_act_runs_the_enumerated_affordance(monkeypatch):
    pushed = []
    sim = _SimInstance(pushed)
    obj = type("EspressoMachine", (), {"_super_affordances": (MakeEspressoSuperInteraction,)})()
    _stub_game(monkeypatch, objects=[obj])
    aa, te, gt = _fresh_modules()

    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))
        aid = actions[0]["id"]
        out = te.execute("act", {"action_id": aid}, sim_info=_sim_info(sim))
    finally:
        stop.set()
        t.join(timeout=1)

    assert out["status"] == "acted"
    assert out["action_id"] == aid
    assert len(pushed) == 1                               # the exact enumerated affordance was pushed


def test_act_unavailable_when_id_not_in_menu(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, _gt = _fresh_modules()
    out = te.execute("act", {"action_id": "does-not-exist"}, sim_info=_sim_info(_SimInstance([])))
    assert out["status"] == "unavailable"


def test_action_id_is_stable_across_snapshots(monkeypatch):
    # The same affordance+target must keep the SAME id across re-scans, or the sidecar's loop guard
    # and novelty damping (which key on the id) are silently defeated.
    sim = _SimInstance([])
    obj = type("EspressoMachine", (), {"id": 42, "_super_affordances": (MakeEspressoSuperInteraction,)})()
    _stub_game(monkeypatch, objects=[obj])
    aa, _te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        first = aa.snapshot(_sim_info(sim))
        time.sleep(2.1)                       # let the TTL lapse so it actually re-scans
        second = aa.snapshot(_sim_info(sim))
    finally:
        stop.set()
        t.join(timeout=1)
    assert first[0]["id"] == second[0]["id"]


def test_stale_id_from_prior_snapshot_still_resolves(monkeypatch):
    # An id chosen from snapshot N must still execute after snapshot N+1 ran (slow round-trip).
    sim = _SimInstance([])
    obj = type("EspressoMachine", (), {"id": 42, "_super_affordances": (MakeEspressoSuperInteraction,)})()
    _stub_game(monkeypatch, objects=[obj])
    aa, te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))
        aid = actions[0]["id"]
        time.sleep(2.1)
        aa.snapshot(_sim_info(sim))           # a newer snapshot happens before we execute
        out = te.execute("act", {"action_id": aid}, sim_info=_sim_info(sim))
    finally:
        stop.set()
        t.join(timeout=1)
    assert out["status"] == "acted"


def test_act_reports_gone_when_revalidation_fails(monkeypatch):
    # The world moved: the affordance was valid when enumerated but fails the re-test at execute.
    class _Flaky(_SimInstance):
        def __init__(self, pushed):
            super().__init__(pushed)
            self._first = True

        def test_super_affordance(self, aff, target, ctx):
            if self._first:                   # valid during enumeration
                self._first = False
                return True
            return False                      # gone by execution time

    sim = _Flaky([])
    obj = type("EspressoMachine", (), {"id": 42, "_super_affordances": (MakeEspressoSuperInteraction,)})()
    _stub_game(monkeypatch, objects=[obj])
    aa, te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))
        out = te.execute("act", {"action_id": actions[0]["id"]}, sim_info=_sim_info(sim))
    finally:
        stop.set()
        t.join(timeout=1)
    assert out["status"] == "gone"
    assert sim._pushed == []                  # never pushed a stale affordance


# ── ONE derivation for actions and events ────────────────────────────────────


def test_describe_is_the_same_derivation_the_action_menu_uses(monkeypatch):
    """`describe()` is what makes "what I can do" and "what I noticed" one vocabulary.

    The event hook used to build its own description and emit a hard-coded `social_incoming`,
    so a Sim could witness an interaction under one name and be offered the same interaction
    under another, with nothing to reveal they were the same thing in the world. Two derivations
    drift, and the drift is silent.
    """
    pushed = []
    sim = _SimInstance(pushed)
    obj = type("EspressoMachine", (), {"_super_affordances": (MakeEspressoSuperInteraction,)})()
    _stub_game(monkeypatch, objects=[obj])
    aa, _te, gt = _fresh_modules()

    stop, t = _drain(gt)
    try:
        from_menu = aa.snapshot(_sim_info(sim))[0]
        directly = aa.describe(MakeEspressoSuperInteraction, obj)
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

    invented = type("PetTheDinosaurSuperInteraction", (), {})
    target = type("Dinosaur", (), {})()
    out = aa.describe(invented, target)

    assert out["label"] == "Pet The Dinosaur"     # cleaned from the class name, no table consulted
    assert out["target"] == "Dinosaur"
    assert out["id"]


def test_actions_are_pushed_as_user_directed_not_as_autonomy(monkeypatch):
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

    def _capture(self, sim, source, priority, **kw):
        captured['source'] = source
        captured['priority'] = priority
        captured['insert'] = kw.get('insert_strategy')

    monkeypatch.setattr(ic.InteractionContext, '__init__', _capture)
    ctx = aa._autonomy_context(object())

    assert ctx is not None, 'a None context crashes every caller'
    # SOURCE_SCRIPT_WITH_USER_INTENT is what `is_user_directed` tests for. It also arms the
    # engine's 25-sim-minute autonomy delay, so the game stops choosing for a Sim we are living.
    assert captured['source'] == ic.InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT
    assert captured['source'] != ic.InteractionContext.SOURCE_AUTONOMY
    # High, not Low: displacement is strictly-greater, so Low displaces nothing.
    assert captured['priority'] == 3
    # NEXT, not LAST — start what was just decided, not whatever the engine queued meanwhile.
    assert captured['insert'] == ic.QueueInsertStrategy.NEXT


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
    _aa, te, _gt = _fresh_modules()
    track = type("AspirationTrack_Author", (), {"is_valid_for_sim": staticmethod(lambda _s: True)})
    _stub_aspiration_manager(monkeypatch, [track])

    class SI:
        primary_aspiration = None
    si = SI()
    out = te.execute("set_aspiration", {"aspiration": "AspirationTrack_Author"}, sim_info=si)
    assert out["status"] == "acted"
    assert si.primary_aspiration is track   # THE write happened, to the verified attribute


def test_set_aspiration_refuses_a_track_invalid_for_this_sim(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, _gt = _fresh_modules()
    track = type("AspirationTrack_Adult", (), {"is_valid_for_sim": staticmethod(lambda _s: False)})
    _stub_aspiration_manager(monkeypatch, [track])

    class SI:
        primary_aspiration = None
    si = SI()
    out = te.execute("set_aspiration", {"aspiration": "AspirationTrack_Adult"}, sim_info=si)
    assert out["status"] == "failed"
    assert si.primary_aspiration is None    # no write on refusal


def test_set_aspiration_unknown_id_fails_without_writing(monkeypatch):
    _stub_game(monkeypatch, objects=[])
    _aa, te, _gt = _fresh_modules()
    _stub_aspiration_manager(monkeypatch, [])
    class SI:
        primary_aspiration = "unchanged"
    si = SI()
    out = te.execute("set_aspiration", {"aspiration": "Nope"}, sim_info=si)
    assert out["status"] == "failed"
    assert si.primary_aspiration == "unchanged"


# ─── the full pie menu, the always-available phone, and nearest-first scanning ───

class _AOP:
    """An AffordanceObjectPair as potential_interactions yields it: an affordance + its target."""
    def __init__(self, aff, target):
        self.affordance = aff
        self.target = target


def _vec(x):
    return type("V", (), {"x": float(x), "z": 0.0})()


def test_snapshot_enumerates_a_component_only_affordance(monkeypatch):
    # An object whose interaction lives ONLY in a component: NO _super_affordances, but
    # potential_interactions yields it. The old _super_affordances-only walk returned nothing for it.
    class ListenToStereo:
        __name__ = "ListenToStereo"

    class Stereo:
        id = 55
        def potential_interactions(self, ctx):
            return iter([_AOP(ListenToStereo, self)])

    sim = _SimInstance([])
    _stub_game(monkeypatch, objects=[Stereo()])
    aa, _te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); t.join(timeout=1)
    # The stereo has no _super_affordances at all, so any action proves potential_interactions was used.
    assert len(actions) >= 1
    assert any("Listen" in a["label"] for a in actions)


def test_snapshot_offers_the_always_available_phone_in_an_empty_room(monkeypatch):
    class CallSomeone:
        __name__ = "CallSomeone"

    class _SimWithPhone(_SimInstance):
        def potential_phone_interactions(self, ctx):
            return iter([_AOP(CallSomeone, self)])

    sim = _SimWithPhone([])
    _stub_game(monkeypatch, objects=[])          # NOTHING nearby
    aa, _te, gt = _fresh_modules()
    stop, t = _drain(gt)
    try:
        actions = aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); t.join(timeout=1)
    # The phone travels with the Sim: an empty room still offers phone actions.
    assert any("Call" in a["label"] for a in actions)


def test_snapshot_scans_the_nearest_objects_first_and_marks_truncation(monkeypatch):
    class Poke:
        __name__ = "Poke"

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
    stop, t = _drain(gt)
    try:
        aa.snapshot(_sim_info(sim))
    finally:
        stop.set(); t.join(timeout=1)
    scanned = {getattr(c["target"], "id", None) for c in aa._cache.values() if c.get("affordance") is not None}
    assert 1 in scanned          # the NEAR object was scanned despite being second in manager order
    assert 2 not in scanned      # the far one was dropped by the cap
    assert aa.last_snapshot_truncated() is True


def test_snapshot_is_cached_per_sim_never_served_across_sims(monkeypatch):
    # THE high-severity bug the review caught: a time-only snapshot cache handed Sim B the menu
    # enumerated for Sim A when both were driven inside the 2s TTL window. Each Sim must get its OWN.
    class CallAlice:
        __name__ = "CallAlice"

    class CallBob:
        __name__ = "CallBob"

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
        menu_a = aa.snapshot(_info(1, _SimA([])))
        menu_b = aa.snapshot(_info(2, _SimB([])))     # within the same TTL window
    finally:
        stop.set(); t.join(timeout=1)
    assert any("Alice" in a["label"] for a in menu_a)
    assert any("Bob" in a["label"] for a in menu_b)   # B got ITS OWN phone menu...
    assert not any("Alice" in a["label"] for a in menu_b)  # ...not A's cached one
