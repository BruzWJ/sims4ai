"""Tests for the structured sim-context collector. Heavy mocking of Sims 4 APIs."""
from __future__ import annotations

import importlib
import sys
import types

import pytest


def test_build_context_dict_has_required_keys():

    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)

    sim_info = type(
        "SI",
        (),
        {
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
        },
    )()

    sources = sc.capture_decision_sources(sim_info)
    ctx = sc.build_context_dict(sim_info, sources)
    assert ctx["sim_name"] == "Bella Goth"
    assert ctx["sim_id"] == "1234"
    assert ctx["age"] == "Adult"
    assert ctx["mood"]["name"] == "Neutral"
    assert isinstance(ctx["needs"], dict)
    assert isinstance(ctx["traits"], list)
    assert isinstance(ctx["queued_actions"], list)
    assert "current_action" in ctx


@pytest.mark.parametrize("day, expected", [
    (0, 0), (6, 6), (7, None), (13, None), (-1, None),
])
def test_world_clock_accepts_only_canonical_weekdays(
        monkeypatch, day, expected):
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)

    now = type("Now", (), {
        "day": lambda self: day,
        "hour": lambda self: 7,
        "minute": lambda self: 5,
        "absolute_ticks": lambda self: 987654,
    })()
    clock = type("Clock", (), {
        "clock_speed": type("Speed", (), {"value": 3})(),
        "now": lambda self: now,
    })()
    manager = type("Manager", (), {"get_first_client": lambda self: None})()
    monkeypatch.setattr(sc, "services", types.SimpleNamespace(
        game_clock_service=lambda: clock,
        client_manager=lambda: manager,
    ))

    world = sc._get_world_state()

    assert world["day"] == expected
    assert world["sim_time"] == "07:05"
    assert world["abs_ticks"] == 987654
    assert world["game_speed"] == 3


def test_world_clock_uses_explicit_nulls_when_the_clock_is_unavailable(
        monkeypatch):
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    monkeypatch.setattr(sc, "services", types.SimpleNamespace(
        game_clock_service=lambda: None,
        client_manager=lambda: types.SimpleNamespace(get_first_client=lambda: None),
    ))

    assert sc._get_world_state() == {
        "day": None,
        "sim_time": None,
        "abs_ticks": None,
        "game_speed": 1,
        "build_mode": False,
        "household_funds": None,
    }


# ── household roster: every Sim, spawned or not ──────────────────────────────


class _Info:
    def __init__(self, sim_id, first, last, instanced=True):
        self.sim_id = sim_id
        self.first_name = first
        self.last_name = last
        self._inst = object() if instanced else None

    def get_sim_instance(self):
        return self._inst


def _stub_household(monkeypatch, sc, infos):
    """Stub just enough of `services` for the roster read."""
    household = type("HH", (), {"sim_info_gen": lambda self: iter(infos)})()
    client = type("C", (), {"household": household})()
    mgr = type("M", (), {"get_first_client": lambda self: client})()
    monkeypatch.setattr(sc, "services", type("S", (), {
        "client_manager": lambda self: mgr,
        "active_household": lambda self: household,
    })())


def test_roster_includes_a_sim_that_is_not_spawned(monkeypatch):
    """The whole point of the roster.

    Registration used to happen on the EVENT path, and events fired only for the SELECTED Sim — so
    an unselected Sim never registered, never appeared in the control plane, could never be
    enabled, and so never fired an event. Reading `SimInfo` rather than the instanced `Sim` is what
    breaks that loop: a household member at work in a rabbit hole has no instance but is still a
    person who lives here.
    """
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    _stub_household(monkeypatch, sc, [
        _Info(1001, "Bella", "Goth", instanced=True),
        _Info(1002, "Mortimer", "Goth", instanced=False),   # at work, no Sim instance
    ])

    roster = sc.household_roster()

    assert [r["sim_id"] for r in roster] == ["1001", "1002"]
    assert roster[1]["sim_name"] == "Mortimer Goth"


def test_roster_fails_closed_for_a_non_native_sim_id(monkeypatch):
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    _stub_household(monkeypatch, sc, [_Info("1003", "Cassandra", "Goth")])

    assert sc.household_roster() is None
    assert sc.contract_healthy("household_roster") is False


def test_roster_failure_is_distinct_from_a_successfully_empty_household(monkeypatch):
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    monkeypatch.setattr(sc, "services", types.SimpleNamespace(
        active_household=lambda: (_ for _ in ()).throw(RuntimeError("zone unavailable")),
    ))

    assert sc.household_roster() is None
    assert sc.contract_healthy("household_roster") is False

    household = type("HH", (), {"sim_info_gen": lambda self: iter(())})()
    monkeypatch.setattr(sc, "services", type("S", (), {
        "active_household": lambda self: household,
    })())
    assert sc.household_roster() == []
    assert sc.contract_healthy("household_roster") is True


def test_roster_uses_only_canonical_sim_info_generator(
        monkeypatch):
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)

    class Household:
        @property
        def sim_infos(self):
            raise AssertionError("noncanonical attribute must not be read")

        @property
        def _sim_infos(self):
            raise AssertionError("private attribute must not be read")

        def sim_info_gen(self):
            return iter([_Info(1004, "Alex", "Goth")])

    household = Household()
    monkeypatch.setattr(sc, "services", type("S", (), {
        "active_household": lambda self: household,
    })())
    assert [row["sim_id"] for row in sc.household_roster()] == ["1004"]


def test_household_identity_is_read_for_grouping(monkeypatch):
    """Grouping only. Identity stays (player_id, sim_id), so reading this wrong mislabels a
    heading in the control plane and can never split a Sim's life in two."""
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    household = type("HH", (), {"id": 42, "name": "Goth", "sim_info_gen": lambda self: iter([])})()
    client = type("C", (), {"household": household})()
    mgr = type("M", (), {"get_first_client": lambda self: client})()
    monkeypatch.setattr(sc, "services", type("S", (), {
        "client_manager": lambda self: mgr,
        "active_household": lambda self: household,
    })())

    assert sc.household_identity() == ("42", "Goth")


def test_household_identity_signals_failure_without_an_active_household(monkeypatch):
    """Every Sim belongs to a household, so an absent one is a FAILED read to retry — None, not a
    value — and the roster sync refuses to publish rather than blanking a known household."""
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    monkeypatch.setattr(sc, "services", types.SimpleNamespace(active_household=lambda: None))

    assert sc.household_identity() is None


def test_household_identity_signals_failure_on_a_degraded_household(monkeypatch):
    """A non-positive id or an empty name is a degraded read, not a fact: None, so the sync retries
    instead of publishing a null the schema now forbids."""
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    for household in (
        type("HH", (), {"id": 0, "name": "Goth"})(),
        type("HH", (), {"id": 42, "name": ""})(),
    ):
        monkeypatch.setattr(
            sc, "services",
            types.SimpleNamespace(active_household=lambda h=household: h),
        )
        assert sc.household_identity() is None


# ── Restored: the metaclass-name fix, preferences, aspiration options + progress ──
# These pin engine-API fixes made this session. They were lost to an accidental `git checkout` of
# this test file; re-added because they are the falsifiable proof the fixes work.

def test_tuning_name_reads_a_class_by_its_own_name_not_its_metaclass():
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    trait = type("trait_Cheerful", (), {})
    assert trait.__class__.__name__ != "trait_Cheerful"     # the metaclass trap
    assert sc.tuning_name(trait) == "trait_Cheerful"       # reads the real name
    assert sc.tuning_name(trait()) == "trait_Cheerful"     # instance falls back correctly


def test_traits_render_their_names_not_the_metaclass():
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    tracker = type("T", (), {"equipped_traits": [type("trait_Cheerful", (), {}), type("trait_Bookworm", (), {})]})
    sim = type("S", (), {"trait_tracker": tracker()})
    assert sc._get_traits(sim()) == ["Cheerful", "Bookworm"]


def test_preferences_come_from_the_trait_tracker():
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    tracker = type("T", (), {
        "likes": [type("trait_Likes_Music_Pop", (), {})],
        "dislikes": [type("trait_Dislikes_Fitness", (), {})],
    })
    sim = type("S", (), {"trait_tracker": tracker()})
    prefs = sc._get_preferences(sim())
    assert prefs["likes"] == ["Likes Music Pop"]
    assert prefs["dislikes"] == ["Dislikes Fitness"]
    assert sc._get_preferences(type("S", (), {"trait_tracker": None})()) == {"likes": [], "dislikes": []}


def test_aspiration_options_only_valid_per_sim_tracks(monkeypatch):
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)

    def track(name, valid=True, hidden=False, available=True, category=None):
        return type(name, (), {
            "is_valid_for_sim": staticmethod(lambda _s, v=valid: v),
            "is_available": staticmethod(lambda a=available: a),
            "is_hidden_unlockable": hidden,
            "category": category,
        })

    cat = types.SimpleNamespace(__name__="Creativity")
    tracks = [
        track("AspirationTrack_BestsellingAuthor", category=cat),
        track("AspirationTrack_ToddlerOnly", valid=False),
        track("AspirationTrack_Locked", hidden=True),
    ]
    _set_asp(monkeypatch, tracks)
    opts = sc._get_aspiration_options(object())
    assert [o["label"] for o in opts] == ["Bestselling Author"]
    assert opts[0]["category"] == "Creativity"


def _set_asp(monkeypatch, tracks):
    monkeypatch.setattr(
        sys.modules["services"], "get_instance_manager",
        lambda _t: type("M", (), {"types": dict(enumerate(tracks))})(),
        raising=False,
    )
    monkeypatch.setattr(
        sys.modules["sims4.resources"], "Types",
        types.SimpleNamespace(ASPIRATION_TRACK=1),
    )


class _AspTracker:
    def __init__(self, completed, objectives, done):
        self._c, self._o, self._d = set(completed), objectives, set(done)
    def milestone_completed(self, m):
        return m in self._c
    def get_objectives(self, m):
        return self._o.get(m, [])
    def objective_completed(self, o):
        return o in self._d


def test_aspiration_reports_progress_and_completion():
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    m1 = type("Aspiration_Author_Writer", (), {})
    m2 = type("Aspiration_Author_Bestselling", (), {})
    track = type("AspirationTrack_BestsellingAuthor", (), {"aspirations": {1: m1, 2: m2}})
    tracker = _AspTracker(completed=[m1], objectives={m2: ["a", "b", "c", "d"]}, done=["a"])
    tracker.active_track = track
    sim = type("S", (), {"aspiration_tracker": tracker})
    a = sc._get_aspiration(sim())
    assert a["name"] == "Bestselling Author"
    assert a["milestone"] == "Author Bestselling"
    assert a["progress"] == 0.25
    assert a["complete"] is False


def test_aspiration_omits_progress_rather_than_fabricating():
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    m1 = type("Aspiration_Author_Writer", (), {})
    track = type("AspirationTrack_BestsellingAuthor", (), {"aspirations": {1: m1}})
    tracker = _AspTracker(completed=[], objectives={m1: []}, done=[])
    tracker.active_track = track
    assert sc._get_aspiration(type("S", (), {"aspiration_tracker": tracker})())["progress"] is None


def _trait(name, trait_type):
    """A trait as the engine hands it over: a tuning class carrying its TraitType."""
    return type(name, (), {"trait_type": type("TT", (), {"name": trait_type})()})


def test_a_sim_is_told_only_the_traits_a_player_would_see():
    """The live infant was reciting its own CAS plumbing back to itself.

    Its 22 equipped traits included "Gender Options Pregnancy Can Not Impregnate", "Occult No
    Occult" and "Hidden Infant Milestones Bgunlock Core" — machine rows, handed to the model as
    though they were personality. Exactly ONE of the 22 was a trait a player would ever see.
    """
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    equipped = [
        _trait("trait_Infant_Cautious", "PERSONALITY"),
        _trait("trait_GenderOptions_Pregnancy_CanNotImpregnate", "GENDER_OPTIONS"),
        _trait("trait_Hidden_InfantMilestones_BGUnlock_Core", "HIDDEN"),
        _trait("trait_Likes_Music_Pop", "LIKE"),
        _trait("trait_Dislikes_Fitness", "DISLIKE"),
        _trait("trait_Aspiration_Bestselling_Author", "ASPIRATION"),
    ]
    sim = type("S", (), {"trait_tracker": type("T", (), {"equipped_traits": equipped})()})

    assert sc._get_traits(sim()) == ["Infant Cautious"]


def test_an_unclassified_trait_is_spoken_rather_than_silently_swallowed():
    """A pack or a mod can ship a trait type this build never heard of.

    Dropping what we cannot classify would quietly erase real personality; saying it costs at
    worst one odd phrase, which the researcher can see and fix.
    """
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    equipped = [
        type("trait_SomeNewPackTrait", (), {}),                 # no trait_type at all
        _trait("trait_Werewolf_Temperament_Hunger", "TEMPERAMENT"),   # a type we never listed
        _trait("trait_Fear_Of_The_Dark", "FEAR"),
    ]
    sim = type("S", (), {"trait_tracker": type("T", (), {"equipped_traits": equipped})()})

    assert sc._get_traits(sim()) == [
        "Some New Pack Trait", "Werewolf Temperament Hunger", "Fear Of The Dark",
    ]


def test_the_running_interaction_reaches_the_sim_as_words_not_a_tuning_token():
    """`InfantActions_PreSleep_Cry` was reaching the model as "Infantactions Presleep Cry".

    A bare .title() flattens the internal capitals a tuning name is built out of, so the phrase
    the Sim reads about its own body was an unreadable token.
    """
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    running = type("InfantActions_PreSleep_Cry", (), {})()
    queue = type("Q", (), {
        "running": running, "__len__": lambda self: 0, "__iter__": lambda self: iter(()),
    })()
    sim = type("S", (), {"queue": queue})()
    sim_info = type("SI", (), {"get_sim_instance": lambda self: sim})()

    assert sc.queue_state(sim_info)["current_action"] == "Infant Actions Pre Sleep Cry"
