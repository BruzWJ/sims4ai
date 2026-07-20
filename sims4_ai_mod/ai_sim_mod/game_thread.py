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

try:
    import queue
except ImportError:  # pragma: no cover — 3.7 always has queue
    import Queue as queue  # noqa: N813

_log = logging.getLogger("simai.game_thread")

_DRAIN_INTERVAL_REAL_S = 0.1
_MAX_PER_DRAIN = 32

_JOBS = queue.Queue()
_LOCK = threading.Lock()
_ALARM_HANDLE = None
_OWNER = None
_SIM_THREAD_IDENT = None


class _Owner(object):
    """A strong, weakref-able owner so the alarm is not garbage-collected."""


def submit(job):
    """Enqueue a zero-arg callable to run on the sim thread. Thread-safe."""
    _JOBS.put(job)


def _drain(_handle=None):
    """Alarm callback — runs on the sim thread. Drains up to _MAX_PER_DRAIN jobs."""
    global _SIM_THREAD_IDENT
    if _SIM_THREAD_IDENT is None:
        _SIM_THREAD_IDENT = threading.get_ident()
        _log.info("[Sims4AI] game-thread pump active on sim-thread ident=%s", _SIM_THREAD_IDENT)
    n = 0
    while n < _MAX_PER_DRAIN:
        try:
            job = _JOBS.get_nowait()
        except queue.Empty:
            break
        n += 1
        try:
            job()
        except Exception as e:  # a bad job must never kill the pump
            _log.warning("[Sims4AI] game-thread job raised: %s", e)


def start():
    """Arm the repeating drain alarm. MUST be called from the sim thread. Idempotent."""
    global _ALARM_HANDLE, _OWNER
    with _LOCK:
        if _ALARM_HANDLE is not None:
            return True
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
            return False
        _ALARM_HANDLE = handle
        return True


def stop():
    """Cancel the drain alarm and reset state. Call from the sim thread (zone teardown)."""
    global _ALARM_HANDLE, _OWNER, _SIM_THREAD_IDENT
    with _LOCK:
        if _ALARM_HANDLE is not None:
            try:
                _ALARM_HANDLE.cancel()
            except Exception:
                try:
                    import alarms
                    alarms.cancel_alarm(_ALARM_HANDLE)
                except Exception:
                    pass
            _ALARM_HANDLE = None
        _OWNER = None
        _SIM_THREAD_IDENT = None


def is_running():
    return _ALARM_HANDLE is not None


def sim_thread_ident():
    return _SIM_THREAD_IDENT


def run_on_sim_thread_sync(job, timeout=8.0):
    """Run `job` on the sim thread and block the CALLING (background) thread for its result.

    Returns (ok, result_or_error). `ok` is False on timeout or if the job raised.
    Lets an HTTP worker push an affordance safely and still return a result upstream.
    """
    # Re-entrant: if the CALLER is already the sim thread (e.g. a cheat command like ai.chat runs
    # on it), run inline. Enqueuing + waiting would deadlock — the drain that runs the job also
    # needs this very thread.
    if _SIM_THREAD_IDENT is not None and threading.get_ident() == _SIM_THREAD_IDENT:
        try:
            return (True, job())
        except Exception as e:
            return (False, e)

    done = threading.Event()
    box = {}

    def _wrapped():
        try:
            box["result"] = job()
        except Exception as e:
            box["error"] = e
        finally:
            done.set()

    submit(_wrapped)
    if not done.wait(timeout):
        return (False, "timeout waiting for sim thread")
    if "error" in box:
        return (False, box["error"])
    return (True, box.get("result"))
