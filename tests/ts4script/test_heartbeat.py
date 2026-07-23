"""Heartbeat lifecycle and generation fencing."""
import sys

import ai_sim_mod.heartbeat as heartbeat
import pytest


class _Handle:
    def __init__(self, cancel):
        self._cancel = cancel

    def cancel(self):
        return self._cancel()


def _alarm_runtime(monkeypatch, generation, add_alarm):
    monkeypatch.setattr(heartbeat.game_thread, "generation", lambda: generation())
    monkeypatch.setattr(sys.modules["alarms"], "add_alarm_real_time", add_alarm, raising=False)
    monkeypatch.setattr(
        sys.modules["clock"], "interval_in_real_seconds", lambda value: value, raising=False,
    )


@pytest.fixture(autouse=True)
def _reset():
    heartbeat.reset_for_test()
    yield
    heartbeat.reset_for_test()


def test_alarm_callback_is_bound_to_the_zone_that_installed_it(monkeypatch):
    state = {"generation": 5}
    captured = {}

    def add_alarm(_owner, _span, callback, repeating=False):
        captured.update(callback=callback, repeating=repeating)
        return _Handle(lambda: captured.update(cancelled=True))

    _alarm_runtime(monkeypatch, lambda: state["generation"], add_alarm)

    from ai_sim_mod import lifecycle
    ordered = []
    monkeypatch.setattr(heartbeat.time, "time", lambda: 321.5)
    monkeypatch.setattr(
        lifecycle,
        "_sync_household",
        lambda zone_generation=None, wake_at=None: ordered.append(
            ("sync", zone_generation, wake_at)
        ),
    )

    assert heartbeat.start(zone_generation=5) is True
    assert captured["repeating"] is True
    assert heartbeat.health(5) == {"installed": True, "healthy": True, "errors": []}

    assert captured["callback"]() is True
    assert ordered == [("sync", 5, 321.5)]

    monkeypatch.setattr(
        lifecycle,
        "_sync_household",
        lambda zone_generation=None, wake_at=None: (_ for _ in ()).throw(
            RuntimeError("sync failed")
        ),
    )
    assert captured["callback"]() is False
    assert ordered == [("sync", 5, 321.5)]
    assert heartbeat._ERRORS == ["sync failed"]

    state["generation"] = 6
    assert captured["callback"]() is False
    assert ordered == [("sync", 5, 321.5)]


def test_stale_stop_cannot_cancel_a_newer_heartbeat(monkeypatch):
    cancelled = []

    _alarm_runtime(
        monkeypatch, lambda: 8,
        lambda *_args, **_kwargs: _Handle(lambda: cancelled.append(True)),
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

    def fail():
        raise RuntimeError("broken handle")

    heartbeat._HANDLE = _Handle(fail)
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
