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
    ge._begin_health(17)
    monkeypatch.setattr(ge.game_thread, "generation", lambda: 17)
    monkeypatch.setattr(eh.http_client, "post_event", lambda body: {})
    yield


class _Info:
    def __init__(self, sim_id):
        self.sim_id = sim_id


def _resolver(**event_kwargs):
    return types.SimpleNamespace(event_kwargs=event_kwargs)


def _install_fake_manager(monkeypatch, members=None, manager=None):
    """Fake target-build TestEvent plus the exact EventManagerService surface we consume."""
    if members is None:
        members = ge.SALIENCE_EVENTS
    test_event = types.SimpleNamespace()
    class _Member:
        def __init__(self, name):
            self.name = name
    for name in members:
        setattr(test_event, name, _Member(name))
    te_mod = types.ModuleType("event_testing.test_events")
    te_mod.TestEvent = test_event
    et_mod = types.ModuleType("event_testing")
    et_mod.test_events = te_mod
    monkeypatch.setitem(sys.modules, "event_testing", et_mod)
    monkeypatch.setitem(sys.modules, "event_testing.test_events", te_mod)

    if manager is None:
        class _Manager:
            def __init__(self):
                self.register_calls = []
                self.unregister_calls = []
                self.registered = set()

            def register(self, handler, event_members):
                event_members = tuple(event_members)
                self.register_calls.append((handler, event_members))
                self.registered.update((handler, member) for member in event_members)

            def unregister(self, handler, event_members):
                event_members = tuple(event_members)
                self.unregister_calls.append((handler, event_members))
                for member in event_members:
                    self.registered.discard((handler, member))

            def is_registered_for_event(self, handler, member):
                return (handler, member) in self.registered

        manager = _Manager()

    monkeypatch.setattr(
        sys.modules["services"], "get_event_manager", lambda: manager, raising=False,
    )
    return test_event, manager


def test_install_uses_one_exact_register_and_matching_unregister(monkeypatch):
    _te, manager = _install_fake_manager(monkeypatch)

    assert ge.install(zone_generation=17) is True
    assert len(manager.register_calls) == 1
    handler, members = manager.register_calls[0]
    assert [member.name for member in members] == list(ge.SALIENCE_EVENTS)
    assert ge.health(17)["registered_members"] == list(ge.SALIENCE_EVENTS)

    assert ge.teardown(zone_generation=17) is True
    assert manager.unregister_calls == [(handler, members)]


def test_missing_required_member_aborts_without_partial_registration(monkeypatch):
    present = tuple(name for name in ge.SALIENCE_EVENTS if name != "MoodChange")
    _te, manager = _install_fake_manager(monkeypatch, members=present)

    assert ge.install(zone_generation=17) is False
    assert manager.register_calls == []
    snapshot = ge.health(17)
    assert snapshot["installed"] is False
    assert snapshot["missing_members"] == ["MoodChange"]
    assert any(error.get("member") == "MoodChange" for error in snapshot["errors"])


def test_partial_registration_is_rolled_back_and_reported(monkeypatch):
    class _PartialManager:
        def __init__(self):
            self.registered = set()
            self.unregister_calls = []

        def register(self, handler, members):
            self.registered.add((handler, members[0]))
            raise RuntimeError("registration stopped")

        def unregister(self, handler, members):
            members = tuple(members)
            self.unregister_calls.append((handler, members))
            for member in members:
                self.registered.discard((handler, member))

        def is_registered_for_event(self, handler, member):
            return (handler, member) in self.registered

    manager = _PartialManager()
    _te, manager = _install_fake_manager(monkeypatch, manager=manager)

    assert ge.install(zone_generation=17) is False
    assert len(manager.unregister_calls) == 1
    assert [member.name for member in manager.unregister_calls[0][1]] == [
        ge.SALIENCE_EVENTS[0]
    ]
    assert manager.registered == set()
    snapshot = ge.health(17)
    assert snapshot["registered_members"] == [ge.SALIENCE_EVENTS[0]]
    assert any(error["stage"] == "register" for error in snapshot["errors"])


def test_incomplete_registration_that_returns_success_is_rolled_back(monkeypatch):
    class _IncompleteManager:
        def __init__(self):
            self.registered = set()
            self.unregister_calls = []

        def register(self, handler, members):
            self.registered.add((handler, members[0]))

        def unregister(self, handler, members):
            members = tuple(members)
            self.unregister_calls.append((handler, members))
            for member in members:
                self.registered.discard((handler, member))

        def is_registered_for_event(self, handler, member):
            return (handler, member) in self.registered

    manager = _IncompleteManager()
    _install_fake_manager(monkeypatch, manager=manager)

    assert ge.install(zone_generation=17) is False
    assert len(manager.unregister_calls) == 1
    assert manager.registered == set()
    snapshot = ge.health(17)
    assert snapshot["missing_members"] == list(ge.SALIENCE_EVENTS[1:])
    assert snapshot["installed"] is False


def test_teardown_then_next_zone_subscribes_a_fresh_generation(monkeypatch):
    _te, first = _install_fake_manager(monkeypatch)
    assert ge.install(zone_generation=17) is True
    first_sink = first.register_calls[0][0]
    assert ge.teardown(zone_generation=17) is True

    monkeypatch.setattr(ge.game_thread, "generation", lambda: 18)
    _te, second = _install_fake_manager(monkeypatch)
    assert ge.install(zone_generation=18) is True
    second_sink = second.register_calls[0][0]

    assert second_sink is not first_sink
    assert second_sink.zone_generation == 18
    assert ge.health(18)["registered_members"] == list(ge.SALIENCE_EVENTS)


def test_handle_event_emits_a_dynamic_type_for_a_driven_sim(monkeypatch):
    te, _ = _install_fake_manager(monkeypatch)
    a = _Info("1")
    eh.configure(driven_sims=lambda: [a])
    emitted = []
    monkeypatch.setattr(
        ge.event_hooks,
        "emit",
        lambda etype, payload=None, sim_info=None, now=None, urgent=False:
            emitted.append((etype, sim_info, urgent)) or True,
    )
    ge._EventSink(17).handle_event(a, te.MoodChange, _resolver())
    # The type IS the game's enum name, mechanically snake-cased — dynamic, not a hand-maintained map.
    assert emitted == [("mood_change", a, False)]


def test_handle_event_ignores_a_non_driven_sim(monkeypatch):
    te, _ = _install_fake_manager(monkeypatch)
    eh.configure(driven_sims=lambda: [_Info("1")])
    emitted = []
    monkeypatch.setattr(
        ge.event_hooks,
        "emit",
        lambda etype, payload=None, sim_info=None, now=None, urgent=False:
            emitted.append(etype) or True,
    )
    ge._EventSink(17).handle_event(_Info("999"), te.MoodChange, _resolver())
    assert emitted == []


def test_handle_event_lets_emit_use_its_own_wall_clock(monkeypatch):
    # THE clock bug the review caught: passing a monotonic `now` into emit()'s wall-clock debounce
    # reads as ~1.75e9 seconds in the past and silently suppresses EVERY state event. handle_event
    # must not pass `now` at all — emit stamps its own time.time().
    a = _Info("1")
    eh.configure(driven_sims=lambda: [a])
    seen = {}

    def _emit(etype, payload=None, sim_info=None, now=None, urgent=False):
        seen["now"] = now
        seen["urgent"] = urgent
        return True

    monkeypatch.setattr(ge.event_hooks, "emit", _emit)
    ge._EventSink(17).handle_event(a, types.SimpleNamespace(name="MoodChange"), _resolver())
    assert seen.get("now") is None
    assert seen.get("urgent") is False


def test_exact_urgent_field_marks_the_direct_emit_urgent(monkeypatch):
    a = _Info("1")
    eh.configure(driven_sims=lambda: [a])
    seen = {}

    def _emit(etype, payload=None, sim_info=None, now=None, urgent=False):
        seen.update(etype=etype, payload=payload, sim_info=sim_info, now=now, urgent=urgent)
        return True

    monkeypatch.setattr(ge.event_hooks, "emit", _emit)
    ge._EventSink(17).handle_event(
        a, types.SimpleNamespace(name="MoodChange"), _resolver(urgent=True),
    )

    assert seen["etype"] == "mood_change"
    assert seen["payload"] == {"urgent": True}
    assert seen["sim_info"] is a
    assert seen["now"] is None
    assert seen["urgent"] is True


def test_global_game_event_fans_out_with_its_urgent_keyword(monkeypatch):
    seen = {}

    def _emit_all(etype, payload=None, now=None, urgent=False):
        seen.update(etype=etype, payload=payload, now=now, urgent=urgent)
        return 2

    monkeypatch.setattr(ge.event_hooks, "emit_all", _emit_all)
    ge._EventSink(17).handle_event(
        None, types.SimpleNamespace(name="SituationStarted"), _resolver(urgent=True),
    )

    assert seen == {
        "etype": "situation_started",
        "payload": {"urgent": True},
        "now": None,
        "urgent": True,
    }


def test_handler_never_raises_onto_the_sim_thread(monkeypatch):
    a = _Info("1")
    eh.configure(driven_sims=lambda: [a])
    monkeypatch.setattr(ge, "_translate", lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("boom")))
    ge._EventSink(17).handle_event(
        a, types.SimpleNamespace(name="MoodChange"), object()
    )  # must not raise
    snapshot = ge.health(17)
    assert snapshot["healthy"] is False
    assert snapshot["counters"] == {"handled": 1, "emitted": 0, "filtered": 1}
    assert snapshot["errors"][0]["stage"] == "handle_event"


def test_health_counts_handled_emitted_and_filtered_events(monkeypatch):
    driven = _Info("1")
    eh.configure(driven_sims=lambda: [driven])
    emitted = []
    monkeypatch.setattr(
        ge.event_hooks,
        "emit",
        lambda etype, payload=None, sim_info=None, now=None, urgent=False:
            emitted.append(etype) or True,
    )
    sink = ge._EventSink(17)

    sink.handle_event(driven, types.SimpleNamespace(name="MoodChange"), _resolver())
    sink.handle_event(_Info("other"), types.SimpleNamespace(name="MoodChange"), _resolver())

    assert emitted == ["mood_change"]
    assert ge.health(17)["counters"] == {"handled": 2, "emitted": 1, "filtered": 1}


def test_stale_generation_sink_cannot_emit_or_mutate_current_health(monkeypatch):
    emitted = []
    monkeypatch.setattr(ge.game_thread, "generation", lambda: 18)
    monkeypatch.setattr(ge.event_hooks, "emit", lambda *_a, **_k: emitted.append(True))

    ge._EventSink(17).handle_event(
        _Info("1"), types.SimpleNamespace(name="MoodChange"), object(),
    )

    assert emitted == []
    assert ge.health(17)["counters"] == {"handled": 0, "emitted": 0, "filtered": 0}


def test_install_degrades_when_there_is_no_event_manager(monkeypatch):
    _install_fake_manager(monkeypatch)
    monkeypatch.setattr(sys.modules["services"], "get_event_manager", lambda: None, raising=False)
    assert ge.install() is False


def test_event_type_string_is_a_mechanical_transform():
    def mk(name):
        return types.SimpleNamespace(name=name)

    assert ge._event_type_string(mk("BuffBeganEvent")) == "buff_began"
    assert ge._event_type_string(mk("MoodChange")) == "mood_change"
    assert ge._event_type_string(mk("CareerPromoted")) == "career_promoted"
    with pytest.raises((AttributeError, ValueError)):
        ge._event_type_string(object())


def test_translate_serializes_data_resolver_event_kwargs():
    buff = type("Buff_Starving", (), {})
    target = types.SimpleNamespace(sim_id=42)
    resolver = types.SimpleNamespace(
        event_kwargs={
            "buff": buff,
            "severity": 3,
            "cleared": None,
            "targets": [target],
        },
        ignored_private="not private but still secondary",
    )

    etype, payload = ge._translate(types.SimpleNamespace(name="BuffBeganEvent"), resolver)

    assert etype == "buff_began"
    assert payload["buff"] == "Buff_Starving"
    assert payload["severity"] == 3
    assert payload["cleared"] is None
    assert payload["targets"] == [42]
    assert "ignored_private" not in payload


def test_translate_requires_the_exact_event_kwargs_field():
    with pytest.raises(AttributeError):
        ge._translate(
            types.SimpleNamespace(name="MoodChange"),
            types.SimpleNamespace(urgent=True),
        )


def test_urgency_accepts_only_the_exact_boolean_field():
    assert ge._urgent_event({"urgent": True}) is True
    for payload in (
        {"urgent": 1},
        {"is_urgent": True},
        {"emergency": True},
        {"is_emergency": True},
        {"buff": "Buff_Motive_Hunger_Starving"},
        {"situation": "FireSituation"},
        {"nested": {"urgent": True}},
        None,
    ):
        assert ge._urgent_event(payload) is False


def test_allowset_does_not_claim_nonexistent_current_test_events():
    # Current EA TestEvent has SeasonChanged, but no FireStarted/WeatherChanged enum members.
    assert "SeasonChanged" in ge.SALIENCE_EVENTS
    assert "FireStarted" not in ge.SALIENCE_EVENTS
    assert "WeatherChanged" not in ge.SALIENCE_EVENTS


def test_get_needs_enumerates_all_visible_motives_not_a_fixed_six():
    import ai_sim_mod.sim_context as sc

    def _commodity(name, value, visible):
        stat_type = type(name, (), {})   # a tuning class whose __name__ is `name`
        return types.SimpleNamespace(stat_type=stat_type, is_visible=visible,
                                     get_value=lambda: value, max_value=100, min_value=-100)

    class _SI:
        def __init__(self):
            self.commodity_tracker = [
                _commodity("motive_Hunger", 0, True),
                _commodity("motive_VampirePower", -50, True),
                _commodity("commodity_HiddenBookkeeping", 0, False),
            ]

    needs = sc._get_needs(_SI())
    assert "hunger" in needs
    assert "vampire_power" in needs             # pack motive keeps its full canonical identity
    assert "hidden_bookkeeping" not in needs     # non-visible bookkeeping stays out
