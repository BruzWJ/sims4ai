# Python 3.7 stdlib only.
# Emits dynamic game-authored events. Pacing is per Sim and type; queue-idle bypasses pacing, and
# routine emission holds while one deliberate turn is in flight for that Sim.
# Returned actions are marshalled back onto the simulation thread by tool_executor.

import logging
import queue
import threading
import time
import uuid

from . import (
    capture,
    decision_snapshot,
    dynamic_actions,
    game_thread,
    http_client,
    sim_context,
    tool_executor,
)
from . import (
    driven as control_projection,
)
from . import injector as _injector

_log = logging.getLogger("sims4ai.event_hooks")

# Event types are game-authored rather than registered. Both pacing stores are per Sim.
_PER_SIM_FLOOR_S = 8.0
# Urgency is paced, not exempt. Every admitted publication advances the per-Sim watermark and so
# revokes the turn already in flight; with no floor at all, directed mixers in a group conversation
# revoke faster than a turn can finish and the Sim is talked at forever without ever acting.
_URGENT_FLOOR_S = 3.0
# One deliberate turn per Sim may be in flight: from its request POST until the whole settlement —
# every drill-down hop included — completes. Routine emissions are dropped for that Sim while the
# marker lives, because an admitted publication revokes the request in flight: background noise
# must not sever the Sim's own act chain mid drill-down. Urgent events still preempt (the world
# genuinely interrupting) and queue_idle still bypasses everything. The cap measures how long the
# turn has gone without PROVING it is still running, never how long it has run: a marker whose
# completion signal was lost can never silence a Sim for good, and a chain that is still settling
# can never be cut loose for taking its time.
_TURN_IN_FLIGHT_CAP_S = 120.0
# How far away something can happen and still be noticed, in metres. A Sim cannot react to a
# conversation two houses over, and enumeration reaches every Sim in the zone.
_NOTICE_RADIUS_M = 12.0
_EVENT_WORKER_LIMIT = 8
_LANE_WORKERS = {
    "urgent": 2,
    "causal": 2,
    "routine": _EVENT_WORKER_LIMIT - 4,
}
_ROUTINE_QUEUE_LIMIT = 64

_LOCK = threading.Lock()
_SUPPRESSED = False
_INSTALLED = False
_INSTALL_ERRORS = []
# Keyed (sim_id, event_type) so two Sims never debounce each other.
_last_emit_by_type = {}
_last_emit_by_sim = {}
_routine_admissions = set()
# {sim_key: (request_id, wall-clock started)} — see _TURN_IN_FLIGHT_CAP_S.
_turns_in_flight = {}

# Injected by main.configure_event_hooks(...): providers that read live game state.
_driven_sims = [None]  # callable() -> [sim_info] — every Sim this install may live
_scope_of = [None]     # callable(sim_info) -> scope dict
_health_of = [None]    # callable(zone_generation) -> JSON-safe mod health dict


class _EventScheduler:
    """Dedicated urgent/causal delivery plus bounded routine work."""

    def __init__(self):
        self._queues = {
            "urgent": queue.Queue(),
            "causal": queue.Queue(),
            "routine": queue.Queue(maxsize=_ROUTINE_QUEUE_LIMIT),
        }
        self._lock = threading.Lock()
        self._threads = []
        self._closed = False

    def submit(self, item, lane):
        with self._lock:
            if self._closed:
                return False
            if not self._threads:
                for name, count in _LANE_WORKERS.items():
                    for index in range(count):
                        self._spawn(
                            self._queues[name],
                            name != "routine",
                            "%s-%s" % (name, index),
                        )
            work = self._queues[lane]
            try:
                work.put_nowait(item)
                return True
            except queue.Full:
                _record_hook_error("routine event scheduler queue is full")
                return False

    def _spawn(self, work, lossless, name):
        thread = threading.Thread(
            target=self._work,
            args=(work, lossless),
            name="Sims4AI-events-%s" % name,
        )
        thread.daemon = True
        thread.start()
        self._threads.append(thread)

    def _work(self, work, lossless):
        while True:
            item = work.get()
            try:
                if item is None:
                    return
                succeeded = _emit_worker(*item)
                if (not succeeded and lossless and not self._closed and not _SUPPRESSED
                        and _event_is_current(item)):
                    time.sleep(0.5)
                    current = (
                        not _SUPPRESSED
                        and _event_is_current(item)
                    )
                    with self._lock:
                        if not self._closed and current:
                            work.put(item)
                            continue
                delivered = item[4]
                if (
                        not succeeded
                        and item[0] == "queue_idle"
                        and delivered is not None):
                    try:
                        delivered(False)
                    except Exception as exc:
                        _log.warning(
                            "[Sims4AI] emit(%s) completion callback failed: %s",
                            item[0], exc,
                        )
            finally:
                work.task_done()

    def stop(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
            threads = list(self._threads)
        for work in self._queues.values():
            self._discard(work)
        for name, count in _LANE_WORKERS.items():
            for _index in range(count):
                self._queues[name].put(None)
        for thread in threads:
            thread.join(0.1)

    @staticmethod
    def _discard(work):
        while True:
            try:
                item = work.get_nowait()
            except queue.Empty:
                return
            try:
                if (
                        item is not None
                        and item[0] == "queue_idle"
                        and item[4] is not None):
                    item[4](False)
            except Exception:
                pass
            finally:
                work.task_done()


_EVENT_SCHEDULER = _EventScheduler()


def _event_is_current(item):
    try:
        _etype, body, sim_info, zone_generation, _delivered, committed = item
        committed.wait()
        return (
            game_thread.generation() == zone_generation
            and capture.is_current_request(
                sim_context.wire_sim_id(sim_info),
                zone_generation,
                body["capture_session_id"],
                body["capture_sequence"],
                body["event_id"],
            )
            and control_projection.is_current(sim_info, body["control_epoch"])
        )
    except Exception:
        return False


def _once_delivery(callback):
    if callback is None:
        return None
    lock = threading.Lock()
    delivered = [False]

    def _deliver(value):
        with lock:
            if delivered[0]:
                return
            delivered[0] = True
        callback(value)

    return _deliver


def _record_hook_error(message):
    with _LOCK:
        _INSTALL_ERRORS.append(str(message))
        del _INSTALL_ERRORS[:-8]

def configure(scope_of=None, driven_sims=None, health_of=None):
    if driven_sims is not None:
        _driven_sims[0] = driven_sims
    if scope_of is not None:
        _scope_of[0] = scope_of
    if health_of is not None:
        _health_of[0] = health_of


def set_suppressed(flag):
    global _SUPPRESSED
    _SUPPRESSED = bool(flag)


def driven():
    """Return the explicit driven roster; selection is never an autonomy fallback."""
    if _driven_sims[0] is not None:
        try:
            out = [s for s in (_driven_sims[0]() or []) if s is not None]
            return out
        except Exception as e:
            _log.warning("[Sims4AI] driven-sims read failed: %s", e)
    return []


def _should_emit(etype, now, sim_key, urgent=False):
    if _SUPPRESSED:
        return False
    if etype == "queue_idle":
        return True
    s = _last_emit_by_sim.get(sim_key)
    if urgent:
        return s is None or now - s >= _URGENT_FLOOR_S
    if sim_key in _routine_admissions:
        return False
    if _turn_in_flight_locked(sim_key, now):
        return False
    if s is not None and now - s < _PER_SIM_FLOOR_S:
        return False
    last = _last_emit_by_type.get((sim_key, etype))
    if last is not None and now - last < 30.0:
        return False
    return True


def _turn_in_flight_locked(sim_key, now):
    """True while this Sim's deliberate turn lives. Caller holds _LOCK."""
    turn = _turns_in_flight.get(sim_key)
    if turn is None:
        return False
    # Age from the turn's last proof of life, never from its start. The settlement re-stamps that
    # proof on every hop, retry and poll, so a drill-down chain still working — however long the
    # act it dispatched takes — can never be released into the publication that would revoke it,
    # while a turn nothing is driving any more stops proving anything and expires below.
    proof = tool_executor.settlement_progress_at(sim_key, turn[0])
    # Symmetric window: emit samples its clock before the worker stamps the marker, so a hair of
    # negative age is normal cross-thread skew, while a leaked marker or a real wall-clock jump —
    # either direction — expires instead of silencing the Sim for good.
    age = now - (turn[1] if proof is None else max(turn[1], proof))
    if -_TURN_IN_FLIGHT_CAP_S < age < _TURN_IN_FLIGHT_CAP_S:
        return True
    del _turns_in_flight[sim_key]
    return False


def begin_turn_in_flight(sim_key, request_id):
    """Hold this Sim's routine emissions while one deliberate turn is in flight."""
    try:
        with _LOCK:
            _turns_in_flight[sim_key] = (request_id, time.time())
    except Exception:
        pass


def end_turn_in_flight(sim_key, request_id):
    """Release the hold — but never a newer turn's."""
    try:
        with _LOCK:
            turn = _turns_in_flight.get(sim_key)
            if turn is not None and turn[0] == request_id:
                del _turns_in_flight[sim_key]
    except Exception:
        pass


def _build_event(
        event_id, etype, payload, scope, control_epoch, capture_identity, state,
        mod_health, urgent=False, dedupe_key=None):
    ctx = state["sim_context"]
    details = dict(payload or {})
    body = {
        "event_id": event_id,
        "type": etype,
        "scope": scope,
        "control_epoch": control_epoch,
        **capture_identity,
        "ts": time.time(),
        "urgent": bool(urgent),
        "payload": details,
        "sim_context": ctx,
        "available_actions": state["available_actions"],
    }
    if dedupe_key:
        body["dedupe_key"] = dedupe_key
    body["mod_health"] = mod_health
    return body


def _unavailable_mod_health(zone_generation, message):
    """Canonical unhealthy wire shape used when the lifecycle health reader itself fails."""
    zone_generation = zone_generation if isinstance(zone_generation, int) else 0
    error = str(message)
    simple = {"installed": False, "healthy": False, "errors": [error]}
    return {
        "zone_generation": zone_generation,
        "active": False,
        "healthy": False,
        "components": {
            "world_hook": dict(simple),
            "state_bus": {
                "zone_generation": zone_generation,
                "installed": False,
                "healthy": False,
                "required_members": [],
                "registered_members": [],
                "missing_members": [],
                "counters": {"handled": 0, "emitted": 0, "filtered": 0},
                "errors": [{"stage": "health_snapshot", "message": error}],
            },
            "heartbeat": dict(simple),
        },
        "player_identity": {
            "healthy": False,
            "source": None,
            "path": "",
            "error": error,
        },
        "errors": [{"stage": "health_snapshot", "message": error}],
    }


def _health_snapshot(zone_generation):
    """Read local health on the simulation thread without making health a new failure mode."""
    provider = _health_of[0]
    if provider is None:
        return _unavailable_mod_health(zone_generation, "health provider unavailable")
    try:
        return provider(zone_generation)
    except Exception as e:
        _log.warning("[Sims4AI] local health snapshot failed: %s", e)
        return _unavailable_mod_health(zone_generation, e)


def emit(etype, payload=None, sim_info=None, now=None, urgent=False, dedupe_key=None,
         delivered=None):
    """Accept one paced event into exact capture; delivery and response handling are asynchronous."""
    now = time.time() if now is None else now
    # Resolve the Sim FIRST — the debounce is keyed by it, so deciding before we know who this is
    # would put every Sim in the household into one shared bucket.
    if sim_info is None:
        return False
    zone_generation = game_thread.generation()
    if zone_generation is None:
        return False
    try:
        key = sim_context.wire_sim_id(sim_info)
    except Exception:
        return False
    routine = not urgent and etype != "queue_idle"
    with _LOCK:
        if not _should_emit(etype, now, key, urgent):
            return False
        if routine:
            _routine_admissions.add(key)
        elif urgent:
            # Stamped on admission, not on delivery: two directed mixers landing in the same
            # instant must not both clear the floor and revoke each other.
            _last_emit_by_sim[key] = now
    event_id = str(uuid.uuid4())
    lane = "urgent" if urgent else "causal" if etype == "queue_idle" else "routine"
    delivery = _once_delivery(delivered) if etype == "queue_idle" else None

    def _release_routine(scheduled=False):
        if not routine:
            return
        with _LOCK:
            _routine_admissions.discard(key)
            if scheduled:
                _last_emit_by_sim[key] = now
                _last_emit_by_type[(key, etype)] = now

    def _rejected():
        _release_routine()
        if delivery is not None:
            delivery(False)

    def _capture_and_admit():
        def _admit(capture_identity, committed):
            scheduled = False
            try:
                scope = _scope_of[0](sim_info) if _scope_of[0] else {}
                control_epoch = control_projection.control_epoch(sim_info)
                state = decision_snapshot.capture(
                    sim_info, fresh=(etype == "queue_idle"),
                )
                mod_health = _health_snapshot(zone_generation)
                body = _build_event(
                    event_id,
                    etype,
                    payload,
                    scope,
                    control_epoch,
                    capture_identity,
                    state,
                    mod_health,
                    urgent=urgent,
                    dedupe_key=dedupe_key,
                )
                scheduled = _EVENT_SCHEDULER.submit(
                    (etype, body, sim_info, zone_generation, delivery, committed),
                    lane,
                )
                return scheduled
            finally:
                _release_routine(scheduled)

        return capture.publish(
            key,
            zone_generation,
            event_id,
            _admit,
            rejected=_rejected if routine or delivery is not None else None,
        )

    try:
        try:
            ok, published = game_thread.run_on_sim_thread_sync(
                _capture_and_admit,
                generation=zone_generation,
            )
        except (capture.CaptureUnavailableError, KeyError, TypeError, ValueError) as e:
            _release_routine()
            _log.warning("[Sims4AI] exact event snapshot unavailable: %s", e)
            return False
        if not ok:
            _release_routine()
            return False
        return published is not None
    except Exception as exc:
        _release_routine()
        _record_hook_error("event scheduler failed: %s" % exc)
        return False


def _emit_worker(
        etype, body, sim_info, zone_generation, delivered, committed):
    sim_key = None
    try:
        item = (
            etype,
            body,
            sim_info,
            zone_generation,
            delivered,
            committed,
        )
        if not _event_is_current(item):
            return False
        sim_key = sim_context.wire_sim_id(sim_info)
        # The response may carry an act chain whose drill-down settlement any newer routine
        # publication would revoke; hold this Sim's routine noise until the chain completes.
        begin_turn_in_flight(sim_key, body["event_id"])
        resp = http_client.post_event(body)
        def _completed(_response, error):
            end_turn_in_flight(sim_key, body["event_id"])
            if delivered is not None:
                delivered(error is None)

        tool_executor.submit_response(
            resp,
            body["event_id"],
            sim_info=sim_info,
            generation=zone_generation,
            control_epoch=body["control_epoch"],
            capture_session_id=body["capture_session_id"],
            capture_sequence=body["capture_sequence"],
            completed=_completed,
        )
        return True
    except http_client.ControlPlaneClientError as e:
        _log.warning("[Sims4AI] emit(%s) transport error: %s", etype, e)
    except Exception as e:
        _log.warning("[Sims4AI] emit(%s) failed: %s", etype, e)
    if sim_key is not None:
        end_turn_in_flight(sim_key, body["event_id"])
    return False


# ── Hook: anything happening near our Sim ───────────────────────────────────
def install():
    """Install the process-wide world hook and retain concrete installation errors for health."""
    global _INSTALLED
    with _LOCK:
        if _INSTALLED:
            return True
        try:
            from interactions.aop import AffordanceObjectPair
        except Exception as e:
            message = "cannot import AffordanceObjectPair: %s" % e
            _INSTALL_ERRORS.append(message)
            _log.warning("[Sims4AI] world hook: %s", message)
            return False
        try:
            @_injector.inject_to(AffordanceObjectPair, "execute_interaction")
            def _world_watch(original, interaction):
                result = original(interaction)
                if result:
                    try:
                        _notice_interaction(interaction)
                    except Exception as e:
                        # Perception must never break the interaction, but a broken world hook
                        # must become visible in the same operational health stream as the bus.
                        _record_hook_error("handler failed: %s" % e)
                        _log.warning("[Sims4AI] world hook handler failed: %s", e)
                return result

            _INSTALLED = True
            del _INSTALL_ERRORS[:]
            return True
        except Exception as e:
            message = "installation failed: %s" % e
            _INSTALL_ERRORS.append(message)
            _log.warning("[Sims4AI] world hook: %s", message)
            return False


def installation_health():
    with _LOCK:
        return {
            "installed": bool(_INSTALLED),
            "healthy": bool(_INSTALLED) and not _INSTALL_ERRORS,
            "errors": list(_INSTALL_ERRORS[-8:]),
        }


def _notice_interaction(interaction):
    """Describe every executed AOP and retain its engine-vs-directed attribution."""
    sim = interaction.sim
    what = dynamic_actions.describe_executed(interaction)
    if what is None:
        return
    _notice(
        sim, what, interaction.target,
        autonomous=bool(interaction.is_autonomous),
    )


def _notice(actor_sim, what, target, autonomous=False):
    """Publish nearby AOPs in the same game-authored vocabulary as the dynamic menu."""
    watchers = driven()
    if not watchers:
        return

    for info in watchers:
        try:
            our_sim = info.get_sim_instance()
        except Exception:
            our_sim = None
        # Not spawned in this zone — at work, on another lot. It has a SimInfo but cannot see.
        if our_sim is None:
            continue

        # A Sim's own action is not news to it. It already knows what it chose, and the server
        # records that on the decision which caused it. It IS news to everyone else in the room,
        # which is why this skips one watcher rather than returning.
        if actor_sim is our_sim and not autonomous:
            continue

        # Enumeration reaches every Sim in the zone; a Sim cannot notice something happening in a
        # house it is not in.
        if not _nearby(actor_sim, our_sim):
            continue

        direct = actor_sim is not our_sim and target is our_sim
        emit(
            what["id"],
            payload={
                # The same descriptor the agent sees in its action menu, so a thing it witnessed
                # and a thing it may do are recognisably the one thing.
                "what": what["label"],
                "category": what["category"],
                "actor": _actor(actor_sim.sim_info),
                "to_me": direct,
                "target": what["target"],
                # Who decided this: the game's autonomy, or somebody (us, or the player). Recorded
                # so the research record can separate what a model chose from what the engine did
                # while the model was thinking.
                "autonomous": autonomous,
            },
            sim_info=info,
            urgent=direct,
        )


def _nearby(a, b):
    """Same lot. Cheap and defensive — this runs on the sim thread for every affordance push in the
    zone, so it must never be more than a couple of attribute reads."""
    try:
        la = getattr(a, "level", None)
        lb = getattr(b, "level", None)
        if la is not None and lb is not None and la != lb:
            return False
        pa = getattr(a, "position", None)
        pb = getattr(b, "position", None)
        if pa is None or pb is None:
            return True                      # cannot tell — do not silence the world
        dx = float(pa.x) - float(pb.x)
        dz = float(pa.z) - float(pb.z)
        return (dx * dx + dz * dz) <= (_NOTICE_RADIUS_M * _NOTICE_RADIUS_M)
    except Exception:
        return True


def _full_name(sim_info):
    """The one name read, with this surface's word for a Sim it cannot name."""
    return (sim_context.full_name(sim_info) if sim_info is not None else None) or "someone"


def _actor(sim_info):
    """Canonical actor attribution shared by autonomous and directed world acts."""
    try:
        sim_id = sim_context.wire_sim_id(sim_info)
    except (TypeError, ValueError):
        sim_id = None
    return {
        "sim_id": sim_id,
        "name": _full_name(sim_info),
    }


def emit_all(etype, payload=None, now=None, urgent=False):
    """Accept independently for every Sim in the driven roster."""
    accepted = 0
    for info in driven():
        try:
            if emit(etype, payload=payload, sim_info=info, now=now, urgent=urgent):
                accepted += 1
        except Exception as e:
            # One Sim failing must not cost the rest of the household its heartbeat.
            _log.warning("[Sims4AI] emit_all(%s) failed for one Sim: %s", etype, e)
    return accepted


def emit_queue_idle(sim_info=None, caused_by=None, caused_by_label=None, delivered=None):
    """Emit the causal idle event for a naturally finished model dispatch."""
    if not caused_by:
        return False
    payload = {"caused_by": caused_by, "caused_by_label": caused_by_label}
    return emit(
        "queue_idle",
        payload=payload,
        sim_info=sim_info,
        urgent=False,
        dedupe_key="queue_idle:%s" % caused_by,
        delivered=delivered,
    )


def reset_for_test():
    global _INSTALLED, _SUPPRESSED, _EVENT_SCHEDULER
    old_scheduler = _EVENT_SCHEDULER
    _EVENT_SCHEDULER = _EventScheduler()
    old_scheduler.stop()
    tool_executor.clear_runtime_state()
    with _LOCK:
        _INSTALLED = False
        _SUPPRESSED = False
        _last_emit_by_type.clear()
        _last_emit_by_sim.clear()
        _routine_admissions.clear()
        _turns_in_flight.clear()
        del _INSTALL_ERRORS[:]


def clear_runtime_state():
    """Forget zone-local pacing/health without uninstalling the process-wide method injection."""
    global _EVENT_SCHEDULER
    old_scheduler = _EVENT_SCHEDULER
    _EVENT_SCHEDULER = _EventScheduler()
    old_scheduler.stop()
    with _LOCK:
        _last_emit_by_type.clear()
        _last_emit_by_sim.clear()
        _routine_admissions.clear()
        _turns_in_flight.clear()
        del _INSTALL_ERRORS[:]
