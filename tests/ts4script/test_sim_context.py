"""Tests for the structured sim-context collector. Heavy mocking of Sims 4 APIs."""
from __future__ import annotations

import importlib
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


@pytest.fixture
def fake_sims4(monkeypatch):
    """Stub the sims4-only modules so sim_context can be imported on host Python."""
    services = types.ModuleType("services")
    sims4 = types.ModuleType("sims4")
    sims4_resources = types.ModuleType("sims4.resources")
    sims_pkg = types.ModuleType("sims")
    sims_sim_info = types.ModuleType("sims.sim_info")
    statistics_pkg = types.ModuleType("statistics")
    statistics_commodity = types.ModuleType("statistics.commodity")

    class _SimInfo:
        pass

    sims_sim_info.SimInfo = _SimInfo

    class _Commodity:
        pass

    statistics_commodity.Commodity = _Commodity

    # `conftest` installs a `sims4` stub carrying `.commands`, which `ai_sim_mod/__init__` needs
    # (it imports `main`, whose cheat commands are declared with `@sims4.commands.Command`).
    # Replacing `sys.modules["sims4"]` here SHADOWS that, so without carrying `commands` across,
    # this file only passed when some earlier test file had already imported the package — it was
    # never runnable on its own, and that is precisely the kind of order-dependence that makes a
    # green suite mean nothing.
    _existing = sys.modules.get("sims4")
    if _existing is not None and hasattr(_existing, "commands"):
        sims4.commands = _existing.commands
        monkeypatch.setitem(sys.modules, "sims4.commands", _existing.commands)

    monkeypatch.setitem(sys.modules, "services", services)
    monkeypatch.setitem(sys.modules, "sims4", sims4)
    monkeypatch.setitem(sys.modules, "sims4.resources", sims4_resources)
    monkeypatch.setitem(sys.modules, "sims", sims_pkg)
    monkeypatch.setitem(sys.modules, "sims.sim_info", sims_sim_info)
    monkeypatch.setitem(sys.modules, "statistics", statistics_pkg)
    monkeypatch.setitem(sys.modules, "statistics.commodity", statistics_commodity)


def test_build_context_dict_has_required_keys(fake_sims4):
    assert fake_sims4 is None  # fixture returns None; we just need the side effect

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

    ctx = sc.build_context_dict(sim_info)
    assert ctx["sim_name"] == "Bella Goth"
    assert ctx["sim_id"] == 1234
    assert ctx["age"] == "Adult"
    assert ctx["mood"]["name"] == "Neutral"
    assert isinstance(ctx["needs"], dict)
    assert isinstance(ctx["traits"], list)
    assert isinstance(ctx["queued_actions"], list)
    assert "current_action" in ctx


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


def test_roster_includes_a_sim_that_is_not_spawned(fake_sims4, monkeypatch):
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
        _Info("1001", "Bella", "Goth", instanced=True),
        _Info("1002", "Mortimer", "Goth", instanced=False),   # at work, no Sim instance
    ])

    roster = sc.household_roster()

    assert [r["sim_id"] for r in roster] == ["1001", "1002"]
    assert roster[1]["sim_name"] == "Mortimer Goth"


def test_roster_drops_the_no_sim_sentinel(fake_sims4, monkeypatch):
    # "0" is the mod's "no active Sim" marker. Registering it would create one shared life that
    # every id-less Sim in every household writes into.
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    _stub_household(monkeypatch, sc, [_Info("0", "", ""), _Info("1003", "Cassandra", "Goth")])

    assert [r["sim_id"] for r in sc.household_roster()] == ["1003"]


def test_roster_is_empty_rather_than_wrong_when_the_game_is_unreadable(fake_sims4, monkeypatch):
    # An unreadable household must leave the server's record alone. `lifecycle._sync_household`
    # skips the POST on an empty roster, so returning [] is what prevents a transient read failure
    # from wiping a known household.
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    monkeypatch.setattr(sc, "services", None)

    assert sc.household_roster() == []


def test_household_identity_is_read_for_grouping(fake_sims4, monkeypatch):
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


def test_household_identity_degrades_to_none_rather_than_raising(fake_sims4, monkeypatch):
    # An older game build, or a household the game will not name, must leave the Sims ungrouped
    # rather than take the whole roster sync down with it.
    import ai_sim_mod.sim_context as sc
    importlib.reload(sc)
    monkeypatch.setattr(sc, "services", None)

    assert sc.household_identity() == (None, None)
