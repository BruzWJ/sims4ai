# Python 3.7 stdlib only.
# Low-frequency BACKSTOP: a repeating real-time alarm that emits a `heartbeat` event so
# the sidecar can reconcile anything the event hooks missed (a need that quietly crossed
# critical, a stuck/idle Sim, bills, an imminent work shift). Real-time alarms keep firing
# while the game is paused, so we gate cost on the sidecar side, not here. Events remain
# the primary driver; this only guarantees liveness. Must be start()ed from the sim thread.

import logging
import threading

from . import event_hooks

_log = logging.getLogger("simai.heartbeat")

_INTERVAL_REAL_S = 90.0
_LOCK = threading.Lock()
_HANDLE = None
_OWNER = None


class _Owner(object):
    """Strong, weakref-able owner so the alarm survives GC."""


def start(interval_real_s=None):
    """Arm the heartbeat alarm. Idempotent. MUST run on the sim thread."""
    global _HANDLE, _OWNER
    with _LOCK:
        if _HANDLE is not None:
            return True
        try:
            import alarms
            import clock
        except Exception as e:
            _log.warning("[Sims4AI] heartbeat: cannot import alarms/clock: %s", e)
            return False
        _OWNER = _Owner()
        try:
            _HANDLE = alarms.add_alarm_real_time(
                _OWNER,
                clock.interval_in_real_seconds(interval_real_s or _INTERVAL_REAL_S),
                _tick,
                repeating=True,
            )
        except Exception as e:
            _log.warning("[Sims4AI] heartbeat: failed to arm alarm: %s", e)
            return False
        return _HANDLE is not None


def _tick(_handle=None):
    try:
        event_hooks.emit_all("heartbeat")
    except Exception as e:
        _log.warning("[Sims4AI] heartbeat tick failed: %s", e)


def stop():
    global _HANDLE, _OWNER
    with _LOCK:
        if _HANDLE is not None:
            try:
                _HANDLE.cancel()
            except Exception:
                try:
                    import alarms
                    alarms.cancel_alarm(_HANDLE)
                except Exception:
                    pass
            _HANDLE = None
        _OWNER = None


def is_running():
    return _HANDLE is not None
