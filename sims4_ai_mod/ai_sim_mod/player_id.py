# Python 3.7. Resolves a stable, opaque player_id for Sims4AI.
# Lookup order: $SIMS4AI_PLAYER_ID env var, ~/.sims4ai/player_id file, generate UUID.
import os
import uuid

_PREFIX = "player-"
_cached = None  # module-level cache for process lifetime


def _path():
    # Must follow SIMS4AI_HOME like everything else. Hardcoding ~/.sims4ai here meant that under
    # WSL — where SIMS4AI_HOME points at the Windows-side .sims4ai so the game and sidecar can
    # share token/port — the player_id landed in a DIFFERENT directory from the rest of the
    # state, and a fresh one was generated on the other side. player_id is half of the
    # (player_id, sim_id) identity key, so that silently split one Sim's life in two.
    from . import config
    return config.sims4ai_home() / "player_id"


def get_player_id():
    global _cached
    if _cached is not None:
        return _cached
    env = os.environ.get("SIMS4AI_PLAYER_ID")
    if env:
        _cached = env
        return _cached
    p = _path()
    if p.exists():
        try:
            val = p.read_text().strip()
            if val:
                _cached = val
                return _cached
        except OSError:
            pass
    new_id = _PREFIX + uuid.uuid4().hex
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(new_id)
        try:
            os.chmod(str(p), 0o600)
        except OSError:
            pass
    except OSError:
        # Read-only fs etc — don't crash the mod, just use in-memory id.
        pass
    _cached = new_id
    return _cached


def _reset_for_tests():
    """Test helper — drop the module-level cache so each test starts clean."""
    global _cached
    _cached = None
