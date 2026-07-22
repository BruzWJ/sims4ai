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
            {"sim_id": "1", "status": "enabled"},
            {"sim_id": "2", "status": "paused"},
        ],
    })
    assert [info.sim_id for info in driven.infos([_Info(1), _Info(2)])] == [1]


@pytest.mark.parametrize("response", [
    {},
    {"player_id": "player-00000000000000000000000000000001", "sims": None},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": 1, "status": "enabled"}]},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": "1", "configured": True}]},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": "1", "status": "running"}]},
    {"player_id": " player-00000000000000000000000000000001", "sims": []},
    {"player_id": "0", "sims": []},
    {"player_id": "player-00000000000000000000000000000001", "sims": [{"sim_id": " 1", "status": "enabled"}]},
])
def test_rejects_every_noncanonical_household_response(response):
    with pytest.raises(ValueError):
        driven.replace_from_household_response(response)
