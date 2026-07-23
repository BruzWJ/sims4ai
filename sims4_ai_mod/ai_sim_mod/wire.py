# Python 3.7 stdlib only. Canonical validation for identities received over the wire.

import re

_PLAYER_ID = re.compile(r"^player-[0-9a-f]{32}$")
_SIM_ID = re.compile(r"^[1-9][0-9]*$")


def is_player_id(value):
    return isinstance(value, str) and _PLAYER_ID.fullmatch(value) is not None


def is_sim_id(value):
    return isinstance(value, str) and _SIM_ID.fullmatch(value) is not None
