import ai_sim_mod.driven as driven
import pytest


class _Info:
    def __init__(self, sim_id):
        self.sim_id = sim_id


def setup_function():
    driven.clear()


def test_projects_only_enabled_sims_from_the_exact_household_response():
    driven.replace_from_household_response({
        "player_id": "player-00000000000000000000000000000001",
        "sims": [
            {"sim_id": "1", "status": "enabled", "control_epoch": 7},
            {"sim_id": "2", "status": "paused", "control_epoch": 8},
        ],
    })
    one, two = _Info(1), _Info(2)
    assert [info.sim_id for info in driven.infos([one, two])] == [1]
    assert driven.contains(one) is True
    assert driven.contains(two) is False
    assert driven.contains(_Info(0)) is False
    assert driven.control_epoch(one) == 7
    assert driven.is_current(one, 7) is True
    assert driven.is_current(one, 8) is False


@pytest.mark.parametrize("response", [
    {},
    {"player_id": "player-00000000000000000000000000000001", "sims": None},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": 1, "status": "enabled", "control_epoch": 1}]},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": "1", "configured": True}]},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": "1", "status": "running", "control_epoch": 1}]},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": "1", "status": "enabled", "control_epoch": -1}]},
    {"player_id": " player-00000000000000000000000000000001", "sims": []},
    {"player_id": "0", "sims": []},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": " 1", "status": "enabled", "control_epoch": 1}]},
])
def test_rejects_every_noncanonical_household_response(response):
    with pytest.raises(ValueError):
        driven.replace_from_household_response(response)
