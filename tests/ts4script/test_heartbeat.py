"""Heartbeat lifecycle and generation fencing."""
import sys

import ai_sim_mod.heartbeat as heartbeat
import pytest


@pytest.fixture(autouse=True)
def _reset():
    heartbeat.reset_for_test()
    yield
    heartbeat.reset_for_test()


def test_alarm_callback_is_bound_to_the_zone_that_installed_it(monkeypatch):
    state = {"generation": 5}
    captured = {}

    class _Handle:
        def cancel(self):
            captured["cancelled"] = True

    def add_alarm(_owner, _span, callback, repeating=False):
        captured.update(callback=callback, repeating=repeating)
        return _Handle()

    monkeypatch.setattr(heartbeat.game_thread, "generation", lambda: state["generation"])
    monkeypatch.setattr(sys.modules["alarms"], "add_alarm_real_time", add_alarm, raising=False)
    monkeypatch.setattr(
        sys.modules["clock"], "interval_in_real_seconds", lambda value: value, raising=False,
    )

    from ai_sim_mod import lifecycle
    synced = []
    emitted = []
    monkeypatch.setattr(
        lifecycle,
        "_sync_household",
        lambda wake_initial=False, zone_generation=None: synced.append(zone_generation),
    )
    monkeypatch.setattr(
        heartbeat.event_hooks,
        "emit_all",
        lambda etype, payload=None, now=None, urgent=False: emitted.append(etype) or 1,
    )

    assert heartbeat.start(zone_generation=5) is True
    assert captured["repeating"] is True
    assert heartbeat.health(5) == {"installed": True, "healthy": True, "errors": []}

    assert captured["callback"]() is True
    assert synced == [5]
    assert emitted == ["heartbeat"]

    state["generation"] = 6
    assert captured["callback"]() is False
    assert synced == [5]
    assert emitted == ["heartbeat"]


def test_stale_stop_cannot_cancel_a_newer_heartbeat(monkeypatch):
    cancelled = []

    class _Handle:
        def cancel(self):
            cancelled.append(True)

    monkeypatch.setattr(heartbeat.game_thread, "generation", lambda: 8)
    monkeypatch.setattr(
        sys.modules["alarms"], "add_alarm_real_time", lambda *_a, **_k: _Handle(), raising=False,
    )
    monkeypatch.setattr(
        sys.modules["clock"], "interval_in_real_seconds", lambda value: value, raising=False,
    )

    assert heartbeat.start(zone_generation=8) is True
    assert heartbeat.stop(zone_generation=7) is False
    assert heartbeat.is_running() is True
    assert cancelled == []

    assert heartbeat.stop(zone_generation=8) is True
    assert cancelled == [True]
    assert heartbeat.is_running() is False


def test_cancel_failure_is_reported_without_an_alarm_module_bridge(monkeypatch):
    bridge_calls = []

    class _Handle:
        @staticmethod
        def cancel():
            raise RuntimeError("broken handle")

    heartbeat._HANDLE = _Handle()
    heartbeat._OWNER = object()
    heartbeat._GENERATION = 9
    monkeypatch.setattr(
        sys.modules["alarms"],
        "cancel_alarm",
        lambda handle: bridge_calls.append(handle),
        raising=False,
    )

    assert heartbeat.stop(zone_generation=9) is False
    assert bridge_calls == []
    assert heartbeat.is_running() is False
    assert heartbeat._ERRORS == ["cancel failed: broken handle"]
