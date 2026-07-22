# Python 3.7 stdlib only.
# Low-frequency BACKSTOP: a repeating real-time alarm that emits a `heartbeat` event so
# the control plane can reconcile anything the event hooks missed (a need that quietly crossed
# critical, a stuck/idle Sim, bills, an imminent work shift). Real-time alarms keep firing
# while the game is paused, so we gate cost in the control plane, not here. Events remain
# the primary driver; this only guarantees liveness. Must be start()ed from the sim thread.

import logging
import threading

from . import event_hooks, game_thread

_log = logging.getLogger("sims4ai.heartbeat")

_INTERVAL_REAL_S = 90.0
_LOCK = threading.Lock()
_HANDLE = None
_OWNER = None
_GENERATION = None
_ERRORS = []


def _remember_error(error):
    _ERRORS.append(str(error))
    del _ERRORS[:-8]


class _Owner(object):
    """Strong, weakref-able owner so the alarm survives GC."""


def start(interval_real_s=None, zone_generation=None):
    """Arm the heartbeat alarm. Idempotent. MUST run on the sim thread."""
    global _HANDLE, _OWNER, _GENERATION
    with _LOCK:
        if zone_generation is None:
            zone_generation = game_thread.generation()
        if zone_generation is None:
            message = "cannot start without an active zone generation"
            _remember_error(message)
            _log.warning("[Sims4AI] heartbeat: %s", message)
            return False
        if _HANDLE is not None:
            if _GENERATION == zone_generation:
                return True
            message = "refusing to reuse heartbeat from zone generation %s" % _GENERATION
            _remember_error(message)
            _log.warning("[Sims4AI] heartbeat: %s", message)
            return False
        try:
            import alarms
            import clock
        except Exception as e:
            _remember_error(e)
            _log.warning("[Sims4AI] heartbeat: cannot import alarms/clock: %s", e)
            return False
        _OWNER = _Owner()
        def _generation_tick(handle=None):
            return _tick(handle, zone_generation=zone_generation)
        try:
            _HANDLE = alarms.add_alarm_real_time(
                _OWNER,
                clock.interval_in_real_seconds(interval_real_s or _INTERVAL_REAL_S),
                _generation_tick,
                repeating=True,
            )
        except Exception as e:
            _remember_error(e)
            _OWNER = None
            _log.warning("[Sims4AI] heartbeat: failed to arm alarm: %s", e)
            return False
        if _HANDLE is None:
            message = "alarm handle is None (TimeService not up)"
            _remember_error(message)
            _OWNER = None
            _log.warning("[Sims4AI] heartbeat: %s", message)
            return False
        _GENERATION = zone_generation
        del _ERRORS[:]
        return True


def _tick(_handle=None, zone_generation=None):
    if zone_generation is None:
        zone_generation = _GENERATION
    if zone_generation is None or game_thread.generation() != zone_generation:
        return False
    try:
        from . import lifecycle
        lifecycle._sync_household(zone_generation=zone_generation)
        event_hooks.emit_all("heartbeat")
        return True
    except Exception as e:
        _remember_error(e)
        _log.warning("[Sims4AI] heartbeat tick failed: %s", e)
        return False


def stop(zone_generation=None):
    global _HANDLE, _OWNER, _GENERATION
    with _LOCK:
        if (zone_generation is not None and _GENERATION is not None
                and zone_generation != _GENERATION):
            _log.warning(
                "[Sims4AI] heartbeat: ignored stale stop for generation %s; active is %s",
                zone_generation, _GENERATION,
            )
            return False
        success = True
        if _HANDLE is not None:
            try:
                _HANDLE.cancel()
            except Exception as e:
                success = False
                message = "cancel failed: %s" % e
                _remember_error(message)
                _log.warning("[Sims4AI] heartbeat: %s", message)
            _HANDLE = None
        _OWNER = None
        _GENERATION = None
        return success


def is_running():
    return _HANDLE is not None


def health(zone_generation=None):
    with _LOCK:
        matches = zone_generation is None or zone_generation == _GENERATION
        installed = _HANDLE is not None and matches
        errors = list(_ERRORS[-8:])
        if not matches:
            errors.append(
                "heartbeat belongs to zone generation %s" % _GENERATION
            )
        return {
            "installed": installed,
            "healthy": installed and not errors,
            "errors": errors,
        }


def reset_for_test():
    global _HANDLE, _OWNER, _GENERATION
    with _LOCK:
        _HANDLE = None
        _OWNER = None
        _GENERATION = None
        del _ERRORS[:]
