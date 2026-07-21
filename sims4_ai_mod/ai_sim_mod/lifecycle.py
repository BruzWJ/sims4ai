# Python 3.7 stdlib only.
# Wires the autonomous machinery to the zone lifecycle. On zone spin-up (which runs on
# the sim thread, after TimeService is up) we start the game-thread pump, install the
# event hooks + heartbeat, and emit a `session_start` so the sidecar reconciles the
# save's timeline and primes the loop. On teardown we stop the pump and heartbeat.
#
# Uses the verified do_zone_spin_up / on_teardown hooks (docs/AUTONOMY-api-verified.md).
# All best-effort: if the Sims 4 zone module isn't importable, we no-op and the manual
# cheats still work.

import logging
import threading

from . import event_hooks, game_events, game_thread, heartbeat, http_client, player_id, sim_context
from . import injector as _injector

_log = logging.getLogger("simai.lifecycle")

_INSTALLED = False


def install():
    global _INSTALLED
    if _INSTALLED:
        return True
    try:
        from zone import Zone
    except Exception:
        return False
    try:
        @_injector.inject_to(Zone, "do_zone_spin_up")
        def _spin_up(original, self, household_id, active_sim_id, *args, **kwargs):
            result = original(self, household_id, active_sim_id, *args, **kwargs)
            try:
                if result:
                    _on_zone_ready()
            except Exception as e:
                _log.warning("[Sims4AI] zone-ready wiring failed: %s", e)
            return result

        @_injector.inject_to(Zone, "on_teardown")
        def _teardown(original, self, client, *args, **kwargs):
            try:
                _on_zone_teardown()
            except Exception:
                pass
            return original(self, client, *args, **kwargs)

        _INSTALLED = True
        return True
    except Exception as e:
        _log.warning("[Sims4AI] lifecycle install failed: %s", e)
        return False


def _on_zone_ready():
    game_thread.start()     # arm the sim-thread drain pump (needs TimeService up)
    event_hooks.install()   # the world hook — interactions
    game_events.install()   # the state event bus — moods, buffs, whims, needs, life events
    heartbeat.start()       # liveness backstop
    _sync_household()       # make every household Sim visible in the control plane
    event_hooks.emit_all("session_start")


def _sync_household():
    """Tell the server who lives here, so a human can enable them in the control plane.

    Zone load is the right moment: the household is fully loaded, and it is the only point that
    reliably follows moving in, ageing up, a birth, or a Sim joining the family. Registration is an
    idempotent upsert, so re-syncing on every load costs one indexed write per Sim and keeps a
    roster that drifted back in step.

    Runs on a background thread — it makes a network call, and the zone-spin-up path is the game's,
    not ours. A server that is down must delay the roster, never the load screen.
    """
    def _run():
        try:
            roster = sim_context.household_roster()
            if not roster:
                return          # never overwrite a known household with an empty one
            hid, hname = sim_context.household_identity()
            player = player_id.get_player_id()
            http_client.post_household({
                "player_id": player,
                "household_id": hid,
                "household_name": hname,
                "sims": roster,
            })
        except Exception as e:
            _log.warning("[Sims4AI] household sync failed: %s", e)

    t = threading.Thread(target=_run)
    t.daemon = True
    t.start()


def _on_zone_teardown():
    heartbeat.stop()
    game_events.teardown()
    game_thread.stop()


def reset_for_test():
    global _INSTALLED
    _INSTALLED = False
