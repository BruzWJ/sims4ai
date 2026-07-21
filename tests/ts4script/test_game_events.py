"""Dynamic perception: the game's OWN event bus -> the agent, with no hardcoded event vocabulary."""
import sys
import types

import ai_sim_mod.event_hooks as eh
import ai_sim_mod.game_events as ge
import pytest


@pytest.fixture(autouse=True)
def _reset(monkeypatch):
    ge.reset_for_test()
    eh.reset_for_test()
    monkeypatch.setattr(eh.http_client, "post_event", lambda body: {})
    yield


class _Info:
    def __init__(self, sim_id):
        self.sim_id = sim_id


def _install_fake_manager(monkeypatch, members=("BuffBeganEvent", "MoodChange", "AgedUp")):
    """Fake TestEvent (a DynamicEnum where only `members` exist) + a recording event manager."""
    test_event = types.SimpleNamespace()
    for name in members:
        setattr(test_event, name, types.SimpleNamespace(name=name))
    te_mod = types.ModuleType("event_testing.test_events")
    te_mod.TestEvent = test_event
    et_mod = types.ModuleType("event_testing")
    et_mod.test_events = te_mod
    monkeypatch.setitem(sys.modules, "event_testing", et_mod)
    monkeypatch.setitem(sys.modules, "event_testing.test_events", te_mod)

    registered = []

    class _Manager:
        def register_single_event(self, handler, member):
            registered.append((handler, member))

    monkeypatch.setattr(sys.modules["services"], "get_event_manager", lambda: _Manager(), raising=False)
    return test_event, registered


def test_install_registers_only_the_salience_members_that_exist(monkeypatch):
    _te, registered = _install_fake_manager(monkeypatch, members=("BuffBeganEvent", "MoodChange"))
    assert ge.install() is True
    # Exactly the salience members present on this build; absent DynamicEnum members are skipped, not errors.
    assert {m.name for (_h, m) in registered} == {"BuffBeganEvent", "MoodChange"}


def test_handle_event_emits_a_dynamic_type_for_a_driven_sim(monkeypatch):
    te, _ = _install_fake_manager(monkeypatch)
    a = _Info("1")
    eh.configure(driven_sims=lambda: [a])
    emitted = []
    monkeypatch.setattr(ge.event_hooks, "emit",
                        lambda etype, payload=None, sim_info=None, now=None: emitted.append(etype) or True)
    ge._EventSink().handle_event(a, te.MoodChange, object())
    # The type IS the game's enum name, mechanically snake-cased — dynamic, not a hand-maintained map.
    assert emitted == ["mood_change"]


def test_handle_event_ignores_a_non_driven_sim(monkeypatch):
    te, _ = _install_fake_manager(monkeypatch)
    eh.configure(driven_sims=lambda: [_Info("1")])
    emitted = []
    monkeypatch.setattr(ge.event_hooks, "emit",
                        lambda etype, payload=None, sim_info=None, now=None: emitted.append(etype) or True)
    ge._EventSink().handle_event(_Info("999"), te.MoodChange, object())
    assert emitted == []


def test_handle_event_lets_emit_use_its_own_wall_clock(monkeypatch):
    # THE clock bug the review caught: passing a monotonic `now` into emit()'s wall-clock debounce
    # reads as ~1.75e9 seconds in the past and silently suppresses EVERY state event. handle_event
    # must not pass `now` at all — emit stamps its own time.time().
    a = _Info("1")
    eh.configure(driven_sims=lambda: [a])
    seen = {}

    def _emit(etype, payload=None, sim_info=None, now=None):
        seen["now"] = now
        return True

    monkeypatch.setattr(ge.event_hooks, "emit", _emit)
    ge._EventSink().handle_event(a, types.SimpleNamespace(name="MoodChange"), object())
    assert seen.get("now") is None


def test_handler_never_raises_onto_the_sim_thread(monkeypatch):
    a = _Info("1")
    eh.configure(driven_sims=lambda: [a])
    monkeypatch.setattr(ge, "_translate", lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("boom")))
    ge._EventSink().handle_event(a, types.SimpleNamespace(name="MoodChange"), object())  # must not raise


def test_install_degrades_when_there_is_no_event_manager(monkeypatch):
    _install_fake_manager(monkeypatch)
    monkeypatch.setattr(sys.modules["services"], "get_event_manager", lambda: None, raising=False)
    assert ge.install() is False


def test_event_type_string_is_a_mechanical_transform():
    mk = lambda n: types.SimpleNamespace(name=n)
    assert ge._event_type_string(mk("BuffBeganEvent")) == "buff_began"
    assert ge._event_type_string(mk("MoodChange")) == "mood_change"
    assert ge._event_type_string(mk("CareerPromoted")) == "career_promoted"


def test_get_needs_enumerates_all_visible_motives_not_a_fixed_six():
    import ai_sim_mod.sim_context as sc

    def _commodity(name, value, visible):
        stat_type = type(name, (), {})   # a tuning class whose __name__ is `name`
        return types.SimpleNamespace(stat_type=stat_type, is_visible=visible,
                                     get_value=lambda: value, max_value=100, min_value=-100)

    class _SI:
        commodity_tracker = [
            _commodity("motive_Hunger", 0, True),                 # base six -> friendly label
            _commodity("motive_VampirePower", -50, True),         # a PACK motive -> must appear, prettified
            _commodity("commodity_HiddenBookkeeping", 0, False),  # not visible -> excluded
        ]

    needs = sc._get_needs(_SI())
    assert "Hunger" in needs                    # base six, friendly-labelled
    assert "Vampire Power" in needs             # pack motive — NOT in the old frozen NEED_NAMES
    assert "Hidden Bookkeeping" not in needs     # non-visible bookkeeping stays out
