"""Verifies that control-plane error codes are rendered with player-friendly text."""
from __future__ import annotations

import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


def test_render_messages_table():
    # Stub sims4.commands and friends so main.py can import on host Python
    commands_mod = types.ModuleType("sims4.commands")
    commands_mod.output = lambda *a, **k: None
    commands_mod.Command = lambda *a, **k: (lambda fn: fn)
    commands_mod.CommandType = type("CT", (), {"Live": "live"})
    sims4_mod = types.ModuleType("sims4")
    sims4_mod.commands = commands_mod
    sys.modules["sims4"] = sims4_mod
    sys.modules["sims4.commands"] = commands_mod
    sys.modules["services"] = types.ModuleType("services")
    for n in ("sims", "sims.sim_info", "statistics", "statistics.commodity",
              "ui", "ui.ui_dialog_notification", "sims4.localization"):
        if n not in sys.modules:
            sys.modules[n] = types.ModuleType(n)
    sys.modules["sims.sim_info"].SimInfo = type("SI", (), {})
    sys.modules["statistics.commodity"].Commodity = type("C", (), {})

    import importlib

    import ai_sim_mod.main as m
    importlib.reload(m)

    assert "isn't reachable" in m.render_friendly_error("CONTROL_PLANE_UNREACHABLE", "x", None)
    assert "key rejected" in m.render_friendly_error("AUTH_KEY_MISMATCH", "x", None)
    assert "another account" in m.render_friendly_error("NOT_YOUR_SIM", "x", None)
    # Unknown code falls back to the raw message
    assert "raw thing" in m.render_friendly_error("WHATEVER", "raw thing", None)
