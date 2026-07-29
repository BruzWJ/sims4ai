"""Dynamic perception: the game's OWN event bus -> the agent, with no hardcoded event vocabulary."""
import sys
import types

import ai_sim_mod.event_hooks as eh
import ai_sim_mod.game_events as ge
import pytest


@pytest.fixture(autouse=True)
def _reset(monkeypatch):
    ge.reset_for_test()
    ge.driven.clear()
    eh.reset_for_test()
    ge._begin_health(17)
    monkeypatch.setattr(ge.game_thread, "generation", lambda: 17)
    monkeypatch.setattr(eh.http_client, "post_event", lambda body: {})
    yield


class _Info:
    def __init__(self, sim_id):
        self.sim_id = int(sim_id)


_TEST_EVENT = types.SimpleNamespace(**{
    name: types.SimpleNamespace(name=name)
    for name in ("BuffBeganEvent", "SimDeathTypeSet", "ObjectStateChange")
})


def _resolver(custom_keys=(), **event_kwargs):
    return types.SimpleNamespace(event_kwargs=event_kwargs, custom_keys=custom_keys)


def _enable(*sim_ids):
    ge.driven.replace_from_household_response({
        "player_id": "player-00000000000000000000000000000001",
        "sims": [
            {"sim_id": str(sim_id), "status": "enabled", "control_epoch": 17}
            for sim_id in sim_ids
        ],
    })


def _capture(monkeypatch, name="emit", result=True, seen=None):
    seen = [] if seen is None else seen
    def capture(etype, payload=None, sim_info=None, now=None, urgent=False):
        seen.append((etype, payload, sim_info, now, urgent))
        return result
    monkeypatch.setattr(ge.event_hooks, name, capture)
    return seen


def _live_motive(monkeypatch, value=50, failure=False, distress=None, ui=False, visible=True):
    buff_type = type("EnteredBuff", (), {"commodity": object()})
    stat_type = types.SimpleNamespace(
        visible=not visible,
        commodity_failure=types.SimpleNamespace(
            threshold=types.SimpleNamespace(compare=lambda _value: failure),
        ) if failure else None,
        commodity_distress=types.SimpleNamespace(threshold_value=distress)
        if distress is not None else None,
        ui_visible_distress_threshold=types.SimpleNamespace(
            threshold_value=25,
            comparison=types.SimpleNamespace(function=lambda *_args: ui),
        ),
    )
    resolved_guids = []
    monkeypatch.setattr(
        ge.services, "get_instance_manager", lambda _resource_type: types.SimpleNamespace(
            get=lambda guid: resolved_guids.append(guid) or stat_type,
        ), raising=False,
    )
    info = _Info("1")
    info.Buffs = types.SimpleNamespace(
        get_buff_by_type=lambda candidate: types.SimpleNamespace(commodity_guid=777)
        if candidate is buff_type else None,
    )
    info.get_tracker = lambda candidate: types.SimpleNamespace(
        get_statistic=lambda _stat: types.SimpleNamespace(
            is_visible=visible, get_value=lambda: value,
        ),
    ) if candidate is stat_type else None
    return info, buff_type, resolved_guids


class _Manager:
    def __init__(self, register_count=None, fail=False):
        self.register_count = register_count
        self.fail = fail
        self.register_calls = []
        self.unregister_calls = []
        self.registered = set()

    def register(self, handler, members):
        members = tuple(members)
        self.register_calls.append((handler, members))
        chosen = members if self.register_count is None else members[:self.register_count]
        self.registered.update((handler, member) for member in chosen)
        if self.fail:
            raise RuntimeError("registration stopped")

    def unregister(self, handler, members):
        members = tuple(members)
        self.unregister_calls.append((handler, members))
        for member in members:
            self.registered.discard((handler, member))

    def is_registered_for_event(self, handler, member):
        return (handler, member) in self.registered


# A stand-in for one build's TestEvent: some life events, plus one of each family the subscriber
# must refuse on structural grounds.
_BUILD_MEMBERS = (
    "MoodChange", "BuffBeganEvent", "MoneyLoot", "PivotalMomentCompleted", "SeasonChanged",
    "InteractionComplete",        # the world hook owns interactions
    "UIAchievementPanel",         # the operator's screen, not the Sim's life
    "Invalid",                    # bus machinery
)
_LIFE_MEMBERS = (
    "BuffBeganEvent", "MoneyLoot", "MoodChange", "PivotalMomentCompleted", "SeasonChanged",
)


def _install_fake_manager(monkeypatch, members=None, manager=None):
    """Fake target-build TestEvent plus the exact EventManagerService surface we consume."""
    if members is None:
        members = _BUILD_MEMBERS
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
        manager = _Manager()

    monkeypatch.setattr(
        ge.services, "get_event_manager", lambda: manager, raising=False,
    )
    return test_event, manager


def test_install_uses_one_exact_register_and_matching_unregister(monkeypatch):
    _te, manager = _install_fake_manager(monkeypatch)

    assert ge.install(zone_generation=17) is True
    assert len(manager.register_calls) == 1
    handler, members = manager.register_calls[0]
    assert [member.name for member in members] == list(_LIFE_MEMBERS)
    assert ge.health(17)["subscribed_members"] == list(_LIFE_MEMBERS)

    assert ge.teardown(zone_generation=17) is True
    assert manager.unregister_calls == [(handler, members)]
    monkeypatch.setattr(ge.game_thread, "generation", lambda: 18)
    _te, next_manager = _install_fake_manager(monkeypatch)
    assert ge.install(zone_generation=18) is True
    assert next_manager.register_calls[0][0] is not handler
    handler.handle_event(_Info("1"), types.SimpleNamespace(name="MoodChange"), object())
    assert ge.health(18)["counters"] == {"handled": 0, "emitted": 0, "filtered": 0}


def test_a_build_without_some_member_simply_has_a_smaller_vocabulary(monkeypatch):
    """There is no required list, so nothing can be missing from one.

    The subscriber used to demand 36 exact names and refuse the WHOLE bus if any one was absent —
    so a pack difference, or EA renaming a member, silently cost the Sim every state event it
    could otherwise have perceived. What a build does not emit is a fact about the build.
    """
    present = tuple(name for name in _BUILD_MEMBERS if name != "MoodChange")
    _te, manager = _install_fake_manager(monkeypatch, members=present)

    assert ge.install(zone_generation=17) is True
    assert len(manager.register_calls) == 1
    subscribed = ge.health(17)["subscribed_members"]
    assert "MoodChange" not in subscribed
    assert "MoneyLoot" in subscribed          # everything else still reaches the Sim


@pytest.mark.parametrize("fail", [False, True])
def test_partial_registration_is_rolled_back(monkeypatch, fail):
    manager = _Manager(register_count=1, fail=fail)
    _install_fake_manager(monkeypatch, manager=manager)

    assert ge.install(zone_generation=17) is False
    assert len(manager.unregister_calls) == 1
    assert manager.registered == set()
    snapshot = ge.health(17)
    assert snapshot["installed"] is False
    if fail:
        assert snapshot["subscribed_members"] == []
        assert any(error["stage"] == "register" for error in snapshot["errors"])
    else:
        assert snapshot["missing_members"] == list(_LIFE_MEMBERS[1:])


def test_sink_emits_dynamic_types_only_for_driven_sims(monkeypatch):
    enabled = _Info("1")
    _enable(1)
    emitted = _capture(monkeypatch)
    sink = ge._EventSink(17)
    event = types.SimpleNamespace(name="MoodChange")
    sink.handle_event(enabled, event, _resolver())
    sink.handle_event(_Info("999"), event, _resolver())

    assert emitted == [("mood_change", None, enabled, None, False)]
    assert ge.health(17)["counters"] == {"handled": 2, "emitted": 1, "filtered": 1}


def test_handle_event_lets_emit_use_its_own_wall_clock(monkeypatch):
    a = _Info("1")
    _enable(1)
    seen = _capture(monkeypatch)
    ge._EventSink(17).handle_event(
        a, types.SimpleNamespace(name="MoodChange"), _resolver(urgent=True),
    )

    assert seen == [("mood_change", {"urgent": True}, a, None, False)]


@pytest.mark.parametrize("motive, expected", [
    ({"failure": True}, True),
    ({"value": 20, "distress": 30}, True),
    ({"ui": True}, True),
    ({}, False),
    ({"ui": True, "visible": False}, False),
])
def test_buff_urgency_uses_the_live_visible_motive_threshold(monkeypatch, motive, expected):
    info, buff_type, resolved_guids = _live_motive(monkeypatch, **motive)
    assert ge._motive_emergency(info, _resolver(buff=buff_type)) is expected

    assert buff_type.commodity is not None
    assert resolved_guids == [777]


def test_native_motive_fire_and_death_events_emit_urgently(monkeypatch):
    a, buff_type, _resolved = _live_motive(monkeypatch, failure=True)
    _enable(1)
    seen = _capture(monkeypatch)
    sink = ge._EventSink(17)
    sink.handle_event(a, _TEST_EVENT.BuffBeganEvent, _resolver(buff=buff_type))
    value = types.SimpleNamespace(
        new_client_state=types.SimpleNamespace(ops={ge.StateChange.SET_FIRE: object()}),
    )
    sink.handle_event(a, _TEST_EVENT.ObjectStateChange, _resolver(custom_keys=(value,)))
    _capture(monkeypatch, "emit_all", 2, seen)
    sink.handle_event(None, _TEST_EVENT.SimDeathTypeSet, _resolver())

    assert [(event[0], event[4]) for event in seen] == [
        ("buff_began", True), ("object_state_change", True), ("sim_death_type_set", True),
    ]


def test_handler_never_raises_onto_the_sim_thread(monkeypatch):
    a = _Info("1")
    _enable(1)
    monkeypatch.setattr(ge, "_translate", lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("boom")))
    ge._EventSink(17).handle_event(
        a, types.SimpleNamespace(name="MoodChange"), object()
    )  # must not raise
    snapshot = ge.health(17)
    assert snapshot["healthy"] is False
    assert snapshot["counters"] == {"handled": 1, "emitted": 0, "filtered": 1}
    assert snapshot["errors"][0]["stage"] == "handle_event"


def test_urgency_failure_degrades_health_but_still_emits_nonurgent(monkeypatch):
    a = _Info("1")
    _enable(1)
    seen = _capture(monkeypatch)
    sink = ge._EventSink(17)
    monkeypatch.setattr(sink, "_urgent", lambda *_a: (_ for _ in ()).throw(RuntimeError("boom")))

    sink.handle_event(a, types.SimpleNamespace(name="MoodChange"), _resolver())

    assert seen[0][4] is False
    assert ge.health(17)["errors"][0]["stage"] == "urgent"


def test_install_degrades_when_there_is_no_event_manager(monkeypatch):
    _install_fake_manager(monkeypatch)
    monkeypatch.setattr(ge.services, "get_event_manager", lambda: None, raising=False)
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
    assert payload["targets"] == ["42"]
    assert "ignored_private" not in payload


def test_translate_requires_the_exact_event_kwargs_field():
    with pytest.raises(AttributeError):
        ge._translate(
            types.SimpleNamespace(name="MoodChange"),
            types.SimpleNamespace(urgent=True),
        )


def test_wire_values_preserve_identity_and_precision_without_sim_id_aliases():
    safe = ge._JS_MAX_SAFE_INTEGER
    assert [
        ge._wire_value(42, key="sim_id"),
        ge._wire_value(42, key="target_sim_id"),
        ge._wire_value(types.SimpleNamespace(sim_id=42)),
        ge._wire_value(types.SimpleNamespace(id=42)),
        ge._wire_value(safe),
        ge._wire_value(-safe),
        ge._wire_value(safe + 1),
        ge._wire_value(-safe - 1),
        ge._wire_value(True),
    ] == ["42", "42", "42", "42", safe, -safe, str(safe + 1), str(-safe - 1), True]
    assert ge._wire_value(float("nan")) is ge._UNSERIALIZABLE
    assert ge._wire_value(float("inf")) is ge._UNSERIALIZABLE
    assert ge._wire_value(
        types.SimpleNamespace(sim_id=0, id=999)
    ) is ge._UNSERIALIZABLE
    for value in (0, -1, "42", True):
        assert ge._translate(
            types.SimpleNamespace(name="MoodChange"), _resolver(sim_id=value),
        )[1] is None


def test_the_vocabulary_is_the_builds_own_minus_what_another_owner_carries():
    """Read live from the game's own enum, so a pack that adds an event needs no code change.

    Only three things are refused, and each for a reason that stays true for members nobody has
    seen yet: interactions (the world hook already fires for those, and re-registering would
    double every act), the operator's own UI panels (a Sim cannot perceive an interface), and bus
    machinery (sentinels are not things that happen to anybody).
    """
    build = types.SimpleNamespace()
    for name in (*_BUILD_MEMBERS, "SomePackEventNobodyHasSeen", "UiElementInteracted"):
        setattr(build, name, types.SimpleNamespace(name=name))

    chosen = ge.salience_members(build)

    # A member invented by a future pack is carried with no code change here.
    assert "SomePackEventNobodyHasSeen" in chosen
    assert "MoneyLoot" in chosen              # the one the old 36-name list dropped
    # The three structural refusals.
    assert "InteractionComplete" not in chosen
    assert "UIAchievementPanel" not in chosen
    assert "UiElementInteracted" not in chosen
    assert "Invalid" not in chosen
