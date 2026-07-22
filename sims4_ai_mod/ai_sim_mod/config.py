# ============================================================
#  Sims4AI in-game config (Python 3.7, stdlib only)
#
#  No API keys, no model names, no personality prompts live here.
#  Provider credentials are per-user in the control plane's database, and
#  everything about how a Sim behaves is per-Sim in `sim.config`, edited from
#  the web UI. This file only knows: where the server is, and how long to wait.
# ============================================================

import os

DEFAULT_BASE_URL = "http://127.0.0.1:8765"
# Fixed current-contract transport limit. The server stops all generative work at 20s so fallback,
# durable settlement, and the response can finish before this connection closes.
TIMEOUT_S = 25
USER_AGENT = "ts4script/1.0"


def sims4ai_home():
    """Return the directory holding the `api_key` file.

    `$SIMS4AI_HOME` if set, else `~/.sims4ai`. It resolves against the home directory of the OS
    running The Sims 4, which is the whole point: on macOS, Windows or Linux the game and whatever
    else you run are on the same system, so the default is simply right and there is nothing to
    configure. SIMS4AI_HOME exists for the one case where you want the file somewhere else.
    """
    raw = os.environ.get("SIMS4AI_HOME")
    if raw:
        return _path(raw)
    return _path(os.path.expanduser("~/.sims4ai"))


def ensure_home():
    """Create the config directory and an EMPTY `api_key` file if they are missing.

    Returns the api_key path either way, so callers can name it in an error message.

    The point is that the player never has to work out WHERE the file goes. That is the single
    hardest part of setup: the game is a Windows process, so `~` is C:\\Users\\<u> and never WSL's
    /home/<u>, and a key written to the wrong side is invisible with no symptom but a 401. Letting
    the mod create the file means the path is correct BY CONSTRUCTION — it is resolved by the same
    process, on the same OS, through the same `sims4ai_home()` that will later read it. The player
    opens the file that appeared and pastes.

    NEVER overwrites an existing file: an empty write here would destroy a working key. The empty
    file is also not a false positive for "configured" — `_read_api_key()` checks the CONTENTS, not
    existence, so an empty file still raises the same "no key" error naming this path.
    """
    home = sims4ai_home()
    key = home / "api_key"
    try:
        home.mkdir(parents=True, exist_ok=True)
        if not key.exists():
            key.write_text("")
    except OSError:
        # Read-only home, a permissions quirk, a synced folder holding a lock — none of it is
        # fatal. The player can still create the file by hand, and the path we return tells them
        # exactly where. Failing the mod load over this would be far worse.
        pass
    return key


def _path(raw):
    # Local helper to avoid importing pathlib in case Sims' stdlib quirk surfaces
    from pathlib import Path
    return Path(raw)
