# Python 3.7, stdlib only.
# Marshals work from background (HTTP) threads onto the Sims 4 SIM THREAD.
#
# VERIFIED (docs/AUTONOMY-api-verified.md, "LOAD-BEARING FINDING"): alarm callbacks
# run on the single main simulation thread — the same thread that mutates all Sim
# state — BUT `alarms.add_alarm*` mutate an unlocked timeline heap and MUST be
# called from the sim thread. So the safe marshalling primitive is:
#
#   * create ONE repeating real-time alarm ONCE, from the sim thread (start() is
#     invoked from a zone-spin-up hook or a cheat command — both already run on the
#     sim thread), and
#   * have background threads push zero-arg jobs onto a thread-safe queue.Queue that
#     the alarm callback drains on the sim thread.
#
# `add_alarm_real_time` keeps firing while the game is paused, so queued work still
# drains during a pause. Do NOT call add_alarm* from a background thread.

import logging
import threading

import queue

_log = logging.getLogger("sims4ai.game_thread")

_DRAIN_INTERVAL_REAL_S = 0.1
_MAX_PER_DRAIN = 32

_JOBS = queue.Queue()
_LOCK = threading.Lock()
_ALARM_HANDLE = None
_OWNER = None
_SIM_THREAD_IDENT = None
_GENERATION = 0
_ACTIVE = False
_AFTER_DRAIN = None


class _Owner(object):
    """A strong, weakref-able owner so the alarm is not garbage-collected."""


def generation():
    """The active zone generation, or ``None`` between zones.

    Background HTTP work captures this value before it leaves the simulation thread and supplies
    it when submitting its result. A response from a torn-down zone can therefore never mutate the
    next zone merely because the pump happened to restart before the response arrived.
    """
    with _LOCK:
        return _GENERATION if _ACTIVE else None


def submit(job, generation=None):
    """Enqueue a zero-arg callable for the current zone. Returns whether it was accepted."""
    with _LOCK:
        if not _ACTIVE:
            return False
        # Sim-thread callbacks may omit the token because they are already inside the active zone.
        # Background work must prove which zone created it; otherwise a late worker could observe a
        # newly started pump and accidentally attach itself to that generation.
        if (generation is None and _SIM_THREAD_IDENT is not None
                and threading.get_ident() != _SIM_THREAD_IDENT):
            return False
        if generation is not None and generation != _GENERATION:
            return False
        queued_generation = _GENERATION
    _JOBS.put((queued_generation, job))
    return True


def _drain(_handle=None):
    """Alarm callback — runs on the sim thread. Drains up to _MAX_PER_DRAIN jobs."""
    global _SIM_THREAD_IDENT
    if _SIM_THREAD_IDENT is None:
        _SIM_THREAD_IDENT = threading.get_ident()
        _log.info("[Sims4AI] game-thread pump active on sim-thread ident=%s", _SIM_THREAD_IDENT)
    n = 0
    while n < _MAX_PER_DRAIN:
        try:
            queued_generation, job = _JOBS.get_nowait()
        except queue.Empty:
            break
        n += 1
        with _LOCK:
            current = _ACTIVE and queued_generation == _GENERATION
        if not current:
            continue
        try:
            job()
        except Exception as e:  # a bad job must never kill the pump
            _log.warning("[Sims4AI] game-thread job raised: %s", e)
    with _LOCK:
        after_drain = _AFTER_DRAIN if _ACTIVE else None
        generation = _GENERATION
    if after_drain is not None:
        try:
            after_drain(generation)
        except Exception as e:
            _log.warning("[Sims4AI] game-thread after-drain callback raised: %s", e)


def start(after_drain):
    """Arm the repeating drain alarm. MUST be called from the sim thread. Idempotent."""
    global _ALARM_HANDLE, _OWNER, _SIM_THREAD_IDENT, _GENERATION, _ACTIVE, _AFTER_DRAIN
    with _LOCK:
        if _ALARM_HANDLE is not None:
            return True
        _SIM_THREAD_IDENT = threading.get_ident()
        try:
            import alarms
            import clock
        except Exception as e:
            _log.warning("[Sims4AI] game-thread pump: cannot import alarms/clock: %s", e)
            return False
        _OWNER = _Owner()
        try:
            handle = alarms.add_alarm_real_time(
                _OWNER,
                clock.interval_in_real_seconds(_DRAIN_INTERVAL_REAL_S),
                _drain,
                repeating=True,
            )
        except Exception as e:
            _log.warning("[Sims4AI] game-thread pump: failed to arm alarm: %s", e)
            return False
        if handle is None:  # add_alarm_real_time returns None before TimeService is up
            _log.warning("[Sims4AI] game-thread pump: alarm handle is None (TimeService not up)")
            _OWNER = None
            return False
        _ALARM_HANDLE = handle
        _AFTER_DRAIN = after_drain
        _GENERATION += 1
        _ACTIVE = True
        return True


def stop():
    """Cancel the drain alarm and reset state. Call from the sim thread (zone teardown)."""
    global _ALARM_HANDLE, _OWNER, _SIM_THREAD_IDENT, _GENERATION, _ACTIVE, _AFTER_DRAIN
    with _LOCK:
        # Invalidate first. A worker which finishes while teardown is cancelling the alarm will be
        # rejected rather than entering the queue, and an already queued job carries the old value.
        _ACTIVE = False
        _GENERATION += 1
        if _ALARM_HANDLE is not None:
            try:
                _ALARM_HANDLE.cancel()
            except Exception as e:
                _log.warning("[Sims4AI] game-thread pump cancel failed: %s", e)
            _ALARM_HANDLE = None
        _OWNER = None
        _SIM_THREAD_IDENT = None
        _AFTER_DRAIN = None
        while True:
            try:
                _JOBS.get_nowait()
            except queue.Empty:
                break


def is_running():
    return _ACTIVE and _ALARM_HANDLE is not None


def sim_thread_ident():
    return _SIM_THREAD_IDENT


def run_on_sim_thread_sync(job, timeout=8.0, generation=None):
    """Run `job` on the sim thread and block the CALLING (background) thread for its result.

    `timeout` is the queue-start deadline. If the job is still queued then, it is atomically
    cancelled and can never run. Once the Sim thread starts it, this waits for the real outcome so
    a completed game mutation can never be reported as a timeout while its job continues.

    Returns (ok, result_or_error). `ok` is False on a queue-start timeout or if the job raised.
    """
    # Re-entrant: if the CALLER is already the sim thread (e.g. a cheat command like ai.chat runs
    # on it), run inline. Enqueuing + waiting would deadlock — the drain that runs the job also
    # needs this very thread.
    if _SIM_THREAD_IDENT is not None and threading.get_ident() == _SIM_THREAD_IDENT:
        with _LOCK:
            if not _ACTIVE or (generation is not None and generation != _GENERATION):
                return (False, "game-thread generation is not active")
        try:
            return (True, job())
        except Exception as e:
            return (False, e)

    condition = threading.Condition()
    box = {"phase": "queued"}

    def _wrapped():
        with condition:
            if box["phase"] != "queued":
                return
            box["phase"] = "running"
            condition.notify_all()
        try:
            box["result"] = job()
        except Exception as e:
            box["error"] = e
        finally:
            with condition:
                box["phase"] = "done"
                condition.notify_all()

    if not submit(_wrapped, generation=generation):
        return (False, "game-thread generation is not active")
    with condition:
        if not condition.wait_for(lambda: box["phase"] != "queued", timeout=timeout):
            box["phase"] = "cancelled"
            return (False, "timeout waiting for sim thread to start")
        condition.wait_for(lambda: box["phase"] == "done")
        if "error" in box:
            return (False, box["error"])
        return (True, box.get("result"))
