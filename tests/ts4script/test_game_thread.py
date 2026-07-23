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
    gt._AFTER_DRAIN = None
    gt._GENERATION += 1
    gt._ACTIVE = True
    yield
    gt._ACTIVE = False


def _drainer():
    stop = threading.Event()

    def _loop():
        while not stop.is_set():
            gt._drain()
            time.sleep(0.003)

    t = threading.Thread(target=_loop, daemon=True)
    t.start()
    return stop, t


def test_submit_and_drain_runs_jobs_in_order_and_contains_callback_failure(caplog):
    ran = []
    callbacks = []
    gt._AFTER_DRAIN = lambda generation: callbacks.append(generation)
    gt.submit(lambda: ran.append(1))
    gt.submit(lambda: (_ for _ in ()).throw(RuntimeError("boom")))
    gt.submit(lambda: ran.append(2))
    gt._drain()  # one failed job cannot strand the rest
    assert ran == [1, 2]
    assert callbacks == [gt.generation()]
    assert gt.sim_thread_ident() is not None

    gt._AFTER_DRAIN = lambda _generation: (_ for _ in ()).throw(RuntimeError("broken tick"))
    gt.submit(lambda: ran.append(3))
    gt._drain()
    assert ran == [1, 2, 3]
    assert "broken tick" in caplog.text


def test_run_on_sim_thread_sync_times_out_without_pump():
    mutations = []
    ok, result = gt.run_on_sim_thread_sync(lambda: mutations.append("late"), timeout=0.1)
    assert ok is False
    assert "timeout" in str(result)
    gt._drain()
    assert mutations == []


def test_started_sync_job_waits_for_its_real_result_past_the_queue_deadline():
    started = threading.Event()
    release = threading.Event()
    outcomes = []

    def job():
        started.set()
        release.wait(1)
        return "committed"

    caller = threading.Thread(
        target=lambda: outcomes.append(
            gt.run_on_sim_thread_sync(job, timeout=0.05, generation=gt.generation())
        ),
    )
    caller.start()
    stop, drainer = _drainer()
    assert started.wait(1)
    time.sleep(0.1)
    assert caller.is_alive()

    release.set()
    caller.join(timeout=1)
    stop.set()
    drainer.join(timeout=1)

    assert outcomes == [(True, "committed")]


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

    # `start` is exercised from the between-zones state, not the fixture's alarm-less active pump.
    gt._ACTIVE = False
    assert gt.start(None) is True
    assert gt.is_running() is True
    assert calls["repeating"] is True
    assert gt.start(None) is True  # idempotent — no second alarm
    gt.stop()
    assert calls.get("cancelled") is True
    assert gt.is_running() is False
    sys.modules["alarms"].add_alarm_real_time = lambda *a, **k: None
    assert gt.start(None) is False
    assert gt.is_running() is False


def test_stop_contains_cancel_failure_without_an_alarm_module_bridge(monkeypatch, caplog):
    bridge_calls = []

    class _Handle:
        @staticmethod
        def cancel():
            raise RuntimeError("broken handle")

    gt._ALARM_HANDLE = _Handle()
    monkeypatch.setattr(
        sys.modules["alarms"],
        "cancel_alarm",
        lambda handle: bridge_calls.append(handle),
        raising=False,
    )

    gt.stop()

    assert bridge_calls == []
    assert gt._ALARM_HANDLE is None
    assert "broken handle" in caplog.text


def test_old_generation_cannot_run_after_a_new_zone_starts(monkeypatch):
    old = gt.generation()
    gt.stop()
    assert gt.submit(lambda: None, generation=old) is False

    class _Handle:
        def cancel(self):
            pass

    monkeypatch.setattr(sys.modules["alarms"], "add_alarm_real_time", lambda *_a, **_k: _Handle())
    monkeypatch.setattr(sys.modules["clock"], "interval_in_real_seconds", lambda n: n)
    assert gt.start(None) is True
    ran = []
    assert gt.submit(lambda: ran.append("stale"), generation=old) is False
    assert gt.submit(lambda: ran.append("current"), generation=gt.generation()) is True
    gt._drain()
    assert ran == ["current"]


def test_background_submit_requires_an_explicit_generation():
    gt._SIM_THREAD_IDENT = threading.get_ident()
    accepted = []

    def worker():
        accepted.append(gt.submit(lambda: None))
        accepted.append(gt.submit(lambda: None, generation=gt.generation()))

    thread = threading.Thread(target=worker)
    thread.start()
    thread.join(timeout=1)
    assert accepted == [False, True]
