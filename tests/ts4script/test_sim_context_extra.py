"""Phase 7: sim_context additions (serviced_commodities, on_lot/is_idle/at_work)."""
from ai_sim_mod import sim_context as sc


def test_serviced_commodities_maps_keywords():
    assert "hunger" in sc._serviced_commodities("Eat Grilled Cheese", [])
    got = set(sc._serviced_commodities("Idle", ["Sleep In Bed", "Take Shower"]))
    assert got == {"energy", "hygiene"}
    assert sc._serviced_commodities("", []) == []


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
