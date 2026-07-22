"""Tests for the in-game player_id resolver (Python 3.7-compatible module)."""
from __future__ import annotations

import re
import stat
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))

UUID_PATTERN = re.compile(r"^player-[0-9a-f]{32}$")


@pytest.fixture
def player_id_module(monkeypatch, tmp_path):
    """Reload the module fresh per test with HOME stubbed."""
    monkeypatch.setenv("HOME", str(tmp_path))
    import importlib

    import ai_sim_mod.player_id as pid
    importlib.reload(pid)
    pid._reset_for_tests()
    return pid


def test_generates_and_persists(tmp_path, player_id_module):
    pid = player_id_module
    val = pid.get_player_id()
    assert UUID_PATTERN.match(val), val
    f = tmp_path / ".sims4ai" / "player_id"
    assert f.exists()
    assert f.read_text().strip() == val
    assert stat.S_IMODE(f.stat().st_mode) == 0o600
    pid._reset_for_tests()
    assert pid.get_player_id() == val


def test_reads_existing_file(tmp_path, player_id_module):
    pid = player_id_module
    f = tmp_path / ".sims4ai" / "player_id"
    f.parent.mkdir(parents=True, exist_ok=True)
    existing = "player-" + "a" * 32
    f.write_text(existing)
    assert pid.get_player_id() == existing


def test_corrupted_empty_file_fails_closed_without_replacement(tmp_path, player_id_module):
    pid = player_id_module
    f = tmp_path / ".sims4ai" / "player_id"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text("")
    with pytest.raises(pid.PlayerIdentityError, match="exact nonblank identity"):
        pid.get_player_id()
    assert f.read_text() == ""
    assert pid.health()["healthy"] is False


@pytest.mark.parametrize(("raw", "message"), [
    ("0", "not a Sims4AI player identity"),
    (" 0 ", "exact nonblank identity"),
])
def test_noncanonical_file_identity_fails_instead_of_regenerating(
        tmp_path, player_id_module, raw, message):
    pid = player_id_module
    f = tmp_path / ".sims4ai" / "player_id"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(raw)
    with pytest.raises(pid.PlayerIdentityError, match=message):
        pid.get_player_id()
    assert f.read_text() == raw


def test_malformed_existing_file_fails_unchanged(tmp_path, player_id_module):
    pid = player_id_module
    f = tmp_path / ".sims4ai" / "player_id"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text("player-not-a-uuid")
    with pytest.raises(pid.PlayerIdentityError):
        pid.get_player_id()
    assert f.read_text() == "player-not-a-uuid"


def test_unreadable_existing_file_fails_closed_without_replacement(
        tmp_path, monkeypatch, player_id_module):
    pid = player_id_module
    f = tmp_path / ".sims4ai" / "player_id"
    f.parent.mkdir(parents=True, exist_ok=True)
    existing = "player-" + "c" * 32
    f.write_text(existing)
    path_type = type(f)
    original_open = path_type.open

    def denied(path, *args, **kwargs):
        if path == f:
            raise PermissionError("denied")
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(path_type, "open", denied)
    with pytest.raises(pid.PlayerIdentityError, match="cannot read"):
        pid.get_player_id()
    assert pid._cached is None
    monkeypatch.setattr(path_type, "open", original_open)
    assert f.read_text() == existing


def test_invalid_utf8_existing_file_fails_unchanged(tmp_path, player_id_module):
    pid = player_id_module
    f = tmp_path / ".sims4ai" / "player_id"
    f.parent.mkdir(parents=True, exist_ok=True)
    raw = b"player-\xff"
    f.write_bytes(raw)

    with pytest.raises(pid.PlayerIdentityError, match="cannot read"):
        pid.get_player_id()

    assert f.read_bytes() == raw


def test_first_run_directory_or_temp_creation_failure_never_caches_identity(
        tmp_path, monkeypatch, player_id_module):
    pid = player_id_module
    parent = tmp_path / ".sims4ai"
    path_type = type(parent)
    original_mkdir = path_type.mkdir

    def fail_mkdir(path, *args, **kwargs):
        if path == parent:
            raise OSError("read only directory")
        return original_mkdir(path, *args, **kwargs)

    monkeypatch.setattr(path_type, "mkdir", fail_mkdir)
    with pytest.raises(pid.PlayerIdentityError, match="cannot persist"):
        pid.get_player_id()
    assert pid._cached is None
    monkeypatch.setattr(path_type, "mkdir", original_mkdir)

    monkeypatch.setattr(
        pid.tempfile,
        "mkstemp",
        lambda **_kwargs: (_ for _ in ()).throw(OSError("cannot create temp file")),
    )
    with pytest.raises(pid.PlayerIdentityError, match="cannot persist"):
        pid.get_player_id()
    assert pid._cached is None
    assert list(parent.glob(".player_id.*")) == []


def test_failed_atomic_replace_is_not_cached_and_removes_temp_files(
        tmp_path, monkeypatch, player_id_module):
    pid = player_id_module
    original = pid.os.replace
    monkeypatch.setattr(pid.os, "replace", lambda *_args: (_ for _ in ()).throw(OSError("read only")))
    with pytest.raises(pid.PlayerIdentityError, match="cannot persist"):
        pid.get_player_id()
    assert pid.health()["healthy"] is False
    home = tmp_path / ".sims4ai"
    assert list(home.glob(".player_id.*")) == []
    monkeypatch.setattr(pid.os, "replace", original)
    value = pid.get_player_id()
    assert UUID_PATTERN.match(value)


def test_verification_failure_never_populates_process_cache(
        tmp_path, monkeypatch, player_id_module):
    pid = player_id_module
    original = pid._read_existing
    calls = {"count": 0}

    def fail_verification(path):
        calls["count"] += 1
        if calls["count"] == 1:
            return None
        raise pid.PlayerIdentityError("verification failed")

    monkeypatch.setattr(pid, "_read_existing", fail_verification)
    with pytest.raises(pid.PlayerIdentityError, match="verification failed"):
        pid.get_player_id()
    assert pid._cached is None
    monkeypatch.setattr(pid, "_read_existing", original)


def test_caches_in_process(tmp_path, player_id_module):
    pid = player_id_module
    val1 = pid.get_player_id()
    f = tmp_path / ".sims4ai" / "player_id"
    f.unlink()  # cache should ignore missing file
    val2 = pid.get_player_id()
    assert val1 == val2
