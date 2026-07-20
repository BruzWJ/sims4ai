"""Game-thread marshalling pump: queue drain, affinity capture, sync round-trip, alarm arming."""
import sys
import threading
import time

import ai_sim_mod.game_thread as gt
import pytest


@pytest.fixture(autouse=True)
def _reset_pump():
    try:
        while True:
            gt._JOBS.get_nowait()
    except Exception:
        pass
    gt._SIM_THREAD_IDENT = None
    gt._ALARM_HANDLE = None
    gt._OWNER = None
    yield


def _drainer():
    stop = threading.Event()

    def _loop():
        while not stop.is_set():
            gt._drain()
            time.sleep(0.003)

    t = threading.Thread(target=_loop, daemon=True)
    t.start()
    return stop, t


def test_submit_and_drain_runs_jobs_in_order():
    ran = []
    gt.submit(lambda: ran.append(1))
    gt.submit(lambda: ran.append(2))
    gt._drain()
    assert ran == [1, 2]
    assert gt.sim_thread_ident() is not None


def test_drain_swallows_job_exceptions():
    ran = []

    def _boom():
        raise RuntimeError("boom")

    gt.submit(_boom)
    gt.submit(lambda: ran.append("after"))
    gt._drain()  # must not raise
    assert ran == ["after"]


def test_run_on_sim_thread_sync_returns_result():
    stop, t = _drainer()
    try:
        ok, result = gt.run_on_sim_thread_sync(lambda: 21 * 2, timeout=2.0)
    finally:
        stop.set()
        t.join(timeout=1)
    assert ok is True and result == 42


def test_run_on_sim_thread_sync_times_out_without_pump():
    ok, result = gt.run_on_sim_thread_sync(lambda: 1, timeout=0.1)
    assert ok is False
    assert "timeout" in str(result)


def test_start_arms_repeating_alarm():
    calls = {}

    class _Handle:
        def cancel(self):
            calls["cancelled"] = True

    def _add(owner, span, cb, repeating=False, use_sleep_time=True):
        calls.update(owner=owner, cb=cb, repeating=repeating)
        return _Handle()

    sys.modules["alarms"].add_alarm_real_time = _add
    sys.modules["clock"].interval_in_real_seconds = lambda n: ("span", n)

    assert gt.start() is True
    assert gt.is_running() is True
    assert calls["repeating"] is True
    assert gt.start() is True  # idempotent — no second alarm
    gt.stop()
    assert calls.get("cancelled") is True
    assert gt.is_running() is False


def test_start_returns_false_when_timeservice_down():
    sys.modules["alarms"].add_alarm_real_time = lambda *a, **k: None
    sys.modules["clock"].interval_in_real_seconds = lambda n: n
    assert gt.start() is False
    assert gt.is_running() is False
