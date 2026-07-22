"""Tests for the in-game config loader. Runs under host Python but emulates 3.7 constraints."""
import sys
from pathlib import Path

# Make the in-game package importable from tests
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))

import importlib  # noqa: E402

import ai_sim_mod.config as cfg_mod  # noqa: E402


def test_default_control_plane_url():
    importlib.reload(cfg_mod)
    assert cfg_mod.DEFAULT_BASE_URL.startswith("http://127.0.0.1:")
    assert cfg_mod.TIMEOUT_S > 0


def test_no_api_key_in_config():
    importlib.reload(cfg_mod)
    # The legacy v0.1 config exposed API_KEY/MODEL/BASE_PERSONALITY at module level.
    # The new config must not.
    for forbidden in ("API_KEY", "MODEL", "BASE_PERSONALITY", "API_URL", "MAX_TOKENS"):
        assert not hasattr(cfg_mod, forbidden), f"{forbidden} should be removed in v1"


def test_default_sims4ai_home_resolution(monkeypatch, tmp_path):
    monkeypatch.setenv("SIMS4AI_HOME", str(tmp_path))
    importlib.reload(cfg_mod)
    assert cfg_mod.sims4ai_home() == tmp_path


def test_sims4ai_home_default_is_user_home(monkeypatch):
    monkeypatch.delenv("SIMS4AI_HOME", raising=False)
    importlib.reload(cfg_mod)
    home = cfg_mod.sims4ai_home()
    assert str(home).endswith(".sims4ai")


def test_ensure_home_creates_dir_and_empty_key_file(monkeypatch, tmp_path):
    """First run must leave a file the player can open — the path problem solved by construction."""
    home = tmp_path / "fresh" / ".sims4ai"
    monkeypatch.setenv("SIMS4AI_HOME", str(home))
    importlib.reload(cfg_mod)

    assert not home.exists()
    key = cfg_mod.ensure_home()

    assert home.is_dir(), "the config directory must be created"
    assert key.exists(), "api_key must exist after ensure_home, so the error can name a real file"
    assert key.read_text() == "", "it must be empty — anything else would be read AS the key"


def test_ensure_home_never_clobbers_an_existing_key(monkeypatch, tmp_path):
    """The destructive failure: an unconditional write would wipe a working install's key."""
    monkeypatch.setenv("SIMS4AI_HOME", str(tmp_path))
    importlib.reload(cfg_mod)
    (tmp_path / "api_key").write_text("sk-live-do-not-destroy")

    cfg_mod.ensure_home()

    assert (tmp_path / "api_key").read_text() == "sk-live-do-not-destroy"
