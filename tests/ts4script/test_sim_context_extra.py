"""Live queue-derived context (serviced commodities and presence/activity state)."""
import sys
import types

from ai_sim_mod import sim_context as sc


def test_serviced_commodities_come_from_live_interaction_tuning():
    hunger = type("Motive_Hunger", (), {})
    energy = type("Commodity_Motive_Energy", (), {})

    class Eat:
        commodity_flags = (hunger,)

    class Sleep:
        commodity_flags = (energy, hunger)

    queued = type("Queued", (), {"affordance": Eat})()
    running = type("Running", (), {"affordance": Sleep})()

    class Queue(list):
        pass

    queue = Queue([queued])
    queue.running = running
    sim = type("Sim", (), {"queue": queue})()
    sim_info = type("SI", (), {"get_sim_instance": staticmethod(lambda: sim)})()

    assert sc._serviced_commodities(sim_info) == ["energy", "hunger"]


def test_serviced_commodities_are_empty_without_a_live_queue():
    sim_info = type("SI", (), {"get_sim_instance": staticmethod(lambda: None)})()
    assert sc._serviced_commodities(sim_info) == []


def test_multiword_motive_key_is_identical_for_needs_and_affordance_flags():
    from ai_sim_mod import available_actions as aa

    vampire_power = type("Motive_VampirePower", (), {})
    commodity = types.SimpleNamespace(
        stat_type=vampire_power,
        is_visible=True,
        get_value=lambda: -50,
        max_value=100,
        min_value=-100,
    )
    interaction = types.SimpleNamespace(
        affordance=type("DrinkPlasma", (), {"commodity_flags": (vampire_power,)})
    )
    queue = [interaction]
    sim = types.SimpleNamespace(queue=queue)
    sim_info = types.SimpleNamespace(
        commodity_tracker=[commodity],
        get_sim_instance=lambda: sim,
    )

    assert sc._get_needs(sim_info) == {"vampire_power": 25}
    assert sc._serviced_commodities(sim_info) == ["vampire_power"]
    assert aa._commodities_for(interaction.affordance) == ["vampire_power"]


def test_visible_motives_are_dynamic_and_hidden_commodities_stay_excluded():
    hidden = types.SimpleNamespace(
        stat_type=type("Motive_SecretPower", (), {}),
        is_visible=False,
        get_value=lambda: 100,
        max_value=100,
        min_value=-100,
    )
    occult = types.SimpleNamespace(
        stat_type=type("Motive_WerewolfFury", (), {}),
        is_visible=True,
        get_value=lambda: 0,
        max_value=100,
        min_value=-100,
    )
    info = types.SimpleNamespace(commodity_tracker=[hidden, occult])

    assert sc._get_needs(info) == {"werewolf_fury": 50}
    assert sc.contract_healthy("motives") is True


def test_missing_visibility_member_fails_closed_without_name_inference():
    inferred_before = types.SimpleNamespace(
        stat_type=type("Motive_SecretPower", (), {}),
        get_value=lambda: 100,
        max_value=100,
        min_value=-100,
    )
    info = types.SimpleNamespace(commodity_tracker=[inferred_before])

    assert sc._get_needs(info) == {}
    assert sc.contract_healthy("motives") is False


def test_extra_state_detects_idle_on_lot():
    class _Q:
        running = None

        def __len__(self):
            return 0

    class _Sim:
        queue = _Q()

    class _SI:
        career_tracker = None

        def get_sim_instance(self):
            return _Sim()

    ex = sc._extra_state(_SI())
    assert ex["on_lot"] is True
    assert ex["is_idle"] is True
    assert ex["at_work"] is False


def test_extra_state_off_lot_when_no_instance():
    class _SI:
        career_tracker = None

        def get_sim_instance(self):
            return None

    ex = sc._extra_state(_SI())
    assert ex["on_lot"] is False
    assert ex["is_idle"] is False


def test_extra_state_at_work_flag():
    class _CT:
        currently_at_work = True

    class _SI:
        career_tracker = _CT()

        def get_sim_instance(self):
            return None

    assert sc._extra_state(_SI())["at_work"] is True


def test_inventory_calls_the_native_stack_count_method():
    item = types.SimpleNamespace(
        catalog_name="Seed Packet",
        stack_count=lambda: 7,
        current_value=4,
    )
    sim = types.SimpleNamespace(inventory_component=[item])
    info = types.SimpleNamespace(get_sim_instance=lambda: sim)
    assert sc._inventory(info) == [{"name": "Seed Packet", "count": 7, "value": 4}]


def test_reward_points_use_the_satisfaction_tracker_method():
    tracker = types.SimpleNamespace(get_satisfaction_points=lambda: 275)
    info = types.SimpleNamespace(aspiration_tracker=None, satisfaction_tracker=tracker)
    assert sc._reward_points(info) == 275


def test_calendar_reads_live_weakrefs_from_event_data_map(monkeypatch):
    class LocalizedString:
        def __str__(self):
            raise AssertionError("calendar context must not stringify LocalizedString")

    class DinnerParty:
        display_name = LocalizedString()

        @staticmethod
        def get_calendar_start_time():
            return "Friday 19:00"

    event = DinnerParty()
    service = types.SimpleNamespace(_event_data_map={1: lambda: event})
    monkeypatch.setattr(sc.services, "calendar_service", lambda: service, raising=False)
    assert sc._calendar() == [{"name": "Dinner Party", "starts_at": "Friday 19:00"}]


def test_location_map_uses_block_polygon_interior_even_for_empty_area(monkeypatch):
    sampled = {}

    class Polygon(list):
        def normalize(self):
            pass

        def area(self):
            return 16

    class CompoundPolygon(list):
        pass

    geometry = types.ModuleType("sims4.geometry")
    geometry.Polygon = Polygon
    geometry.CompoundPolygon = CompoundPolygon

    def sample(compound, num=1, random=None):
        sampled["compound"] = compound
        return [types.SimpleNamespace(x=2.5, y=0.0, z=3.5)]

    geometry.random_uniform_points_in_compound_polygon = sample
    monkeypatch.setitem(sys.modules, "sims4.geometry", geometry)

    plex_pkg = types.ModuleType("plex")
    plex_enums = types.ModuleType("plex.plex_enums")
    plex_enums.INVALID_PLEX_ID = -1
    plex_pkg.plex_enums = plex_enums
    monkeypatch.setitem(sys.modules, "plex", plex_pkg)
    monkeypatch.setitem(sys.modules, "plex.plex_enums", plex_enums)

    build_buy = types.ModuleType("build_buy")
    build_buy.get_all_block_polygons = lambda _plex: {
        8: (([(0, 0), (4, 0), (4, 4), (0, 4)],), 1)
    }
    build_buy.get_block_id = lambda _zone, _pos, _level: 8
    monkeypatch.setitem(sys.modules, "build_buy", build_buy)

    monkeypatch.setattr(sc.services, "current_zone_id", lambda: 99, raising=False)
    monkeypatch.setattr(
        sc.services,
        "get_plex_service",
        lambda: types.SimpleNamespace(get_active_zone_plex_id=lambda: 7),
        raising=False,
    )
    monkeypatch.setattr(
        sc.services,
        "object_manager",
        lambda: types.SimpleNamespace(get_valid_objects_gen=lambda: iter(())),
        raising=False,
    )
    sim = types.SimpleNamespace(position=types.SimpleNamespace(x=1, z=1), level=1)
    info = types.SimpleNamespace(get_sim_instance=lambda: sim)

    result = sc.location_map(info)

    assert result["current"] == "area 8"
    assert result["map"] == [{
        "name": "area 8", "notable": [],
    }]
    assert sampled["compound"]

    notable = type("CoffeeTable", (), {})()
    notable.id = 77
    notable.position = types.SimpleNamespace(x=3.0, y=0.0, z=2.0)
    notable.level = 1
    monkeypatch.setattr(
        sc.services,
        "object_manager",
        lambda: types.SimpleNamespace(get_valid_objects_gen=lambda: iter((notable,))),
        raising=False,
    )
    complete = sc.location_map(info, include_complete=True)

    assert complete["_complete"] is True
    assert complete["map"] == [{"name": "area 8", "notable": ["Coffee Table"]}]
    assert complete["_targets"][0] == {
        "kind": "area",
        "semantic_id": "area:8:1",
        "label": "Go to area 8",
        "target_label": "area 8",
        "position": [2.5, 0.0, 3.5],
        "level": 1,
    }
    assert complete["_targets"][1] == {
        "kind": "object",
        "semantic_id": "object:77",
        "label": "Go to Coffee Table",
        "target_label": "Coffee Table",
        "position": [3.0, 0.0, 2.0],
        "level": 1,
        "object": notable,
    }
