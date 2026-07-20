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
TIMEOUT_S = 25  # ts4script waits up to 25s; the server enforces provider timeouts internally
USER_AGENT = "ts4script/1.0"


def sims4ai_home():
    """Return the directory holding the `api_key` file.

    Falls back to ~/.sims4ai when SIMS4AI_HOME is not set. Note that this resolves against the
    home directory of the OS running The Sims 4 — on a WSL setup that is Windows, never Linux.
    """
    raw = os.environ.get("SIMS4AI_HOME")
    if raw:
        return _path(raw)
    return _path(os.path.expanduser("~/.sims4ai"))


def _path(raw):
    # Local helper to avoid importing pathlib in case Sims' stdlib quirk surfaces
    from pathlib import Path
    return Path(raw)
