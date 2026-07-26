"""Dynamic interaction events, per-Sim pacing, and the tool-result round trip."""
import sys
import threading
import time
import types
import uuid

import ai_sim_mod.event_hooks as eh
import pytest

_WAIT_WIRE_ID = "d" * 64
_PLAYER_ID = "player-00000000000000000000000000000001"
_CONTROL_EPOCH = 7


class _Info:
    def __init__(self, sim_id, sim=None):
        self.sim_id = int(sim_id)
        self._sim = sim

    def get_sim_instance(self):
        return self._sim


def _healthy_mod_health(generation):
    return {
        "zone_generation": generation,
        "active": True,
        "healthy": True,
        "components": {
            "world_hook": {"installed": True, "healthy": True, "errors": []},
            "state_bus": {
                "zone_generation": generation,
                "installed": True,
                "healthy": True,
                "required_members": ["MoodChange"],
                "registered_members": ["MoodChange"],
                "missing_members": [],
                "counters": {"handled": 0, "emitted": 0, "filtered": 0},
                "errors": [],
            },
            "heartbeat": {"installed": True, "healthy": True, "errors": []},
        },
        "player_identity": {
            "healthy": True,
            "source": "file",
            "path": "/mods/Sims4AI/player_id",
            "error": None,
        },
        "errors": [],
    }


def _wire_response(request_id, tool_calls):
    return {
        "request_id": request_id,
        "reply": "",
        "provider": "drive",
        "tool_calls": tool_calls,
        "decision": "act" if tool_calls else "noop",
    }


def _committed():
    committed = threading.Event()
    committed.set()
    return committed


def _context(day=3, sim_time="14:30", abs_ticks=123, game_speed=1, on_lot=True):
    return {
        "needs": {"Energy": 50},
        "world": {
            "day": day,
            "sim_time": sim_time,
            "game_speed": game_speed,
            "abs_ticks": abs_ticks,
        },
        "on_lot": on_lot,
        "is_idle": True,
    }


def _snapshot():
    return {
        "available_actions": {
            "dynamic": {
                "entries": [],
                "health": {"status": "ready", "reasons": []},
            },
            "life": {
                "entries": [],
                "health": {"status": "ready", "reasons": []},
            },
        },
    }


def _decision_state(ctx=None, snapshot=None):
    return {
        "sim_context": ctx if ctx is not None else _context(),
        **(snapshot if snapshot is not None else _snapshot()),
    }


def _project_enabled(*sim_ids, control_epoch=_CONTROL_EPOCH):
    eh.control_projection.replace_from_household_response({
        "player_id": _PLAYER_ID,
        "sims": [
            {
                "sim_id": str(sim_id),
                "status": "enabled",
                "control_epoch": control_epoch,
            }
            for sim_id in sim_ids
        ],
    })


def _event_body(etype="heartbeat", payload=None, scope=None, ctx=None, snapshot=None,
                dedupe_key=None, control_epoch=_CONTROL_EPOCH):
    event_id = str(uuid.uuid4())
    exact_scope = scope if scope is not None else {
        "player_id": _PLAYER_ID,
        "sim_id": "1",
    }
    identity = eh.capture.publish(
        exact_scope["sim_id"],
        1,
        event_id,
        lambda _identity, _committed: True,
    )
    return eh._build_event(
        event_id,
        etype,
        payload,
        exact_scope,
        control_epoch,
        identity,
        _decision_state(ctx, snapshot),
        _healthy_mod_health(1),
        dedupe_key=dedupe_key,
    )


@pytest.fixture(autouse=True)
def _reset(monkeypatch):
    eh.reset_for_test()
    eh.capture.reset_for_test()
    capture_session_id = eh.capture.begin(1)
    eh.capture.activate(1, capture_session_id)
    eh.sim_context.reset_contract_health()
    eh.control_projection.clear()
    _project_enabled("1")
    default = _Info("1")
    eh.configure(
        driven_sims=lambda: [default],
        scope_of=lambda si: {"player_id": _PLAYER_ID, "sim_id": str(si.sim_id)},
        health_of=_healthy_mod_health,
    )
    # These call sites originate on the Sim thread in game. Host tests execute the capture inline.
    monkeypatch.setattr(
        eh.game_thread,
        "run_on_sim_thread_sync",
        lambda job, timeout=8.0, generation=None: (True, job()),
    )
    monkeypatch.setattr(eh.game_thread, "generation", lambda: 1)
    monkeypatch.setattr(
        eh.decision_snapshot, "capture", lambda _si, fresh=False: _decision_state(),
    )
    monkeypatch.setattr(eh.http_client, "post_event", lambda _body: {})
    yield


def test_motive_contract_failure_suppresses_event_decisions(monkeypatch):
    monkeypatch.setattr(
        eh.decision_snapshot, "capture",
        lambda _si, fresh=False: (_ for _ in ()).throw(ValueError("motives unavailable")),
    )
    posted = []
    monkeypatch.setattr(eh.http_client, "post_event", lambda body: posted.append(body) or {})

    assert eh.emit("MoodChange", sim_info=_Info("1"), now=100.0) is False
    assert posted == []


def test_per_sim_floor_debounces_across_types_without_pacing_another_sim():
    a, b = _Info("1001"), _Info("1002")
    _project_enabled("1001", "1002")

    assert eh.emit("mood_change", sim_info=a, now=100.0) is True
    assert eh.emit("social_incoming", sim_info=a, now=103.0) is False
    assert eh.emit("social_incoming", sim_info=b, now=103.0) is True


def test_scheduler_reserves_urgent_and_causal_workers_beyond_bounded_routine_capacity(
        monkeypatch):
    started = []

    class HeldThread:
        def __init__(self, target, args, name):
            self.target = target
            self.args = args
            self.name = name
            self.daemon = False

        def start(self):
            started.append(self)

        def join(self, _timeout=None):
            pass

    monkeypatch.setattr(eh.threading, "Thread", HeldThread)
    scheduler = eh._EVENT_SCHEDULER
    routine_item = ("routine", {}, None, 1, None, _committed())
    causal_item = ("queue_idle", {}, None, 1, None, _committed())
    urgent_item = ("fire", {}, None, 1, None, _committed())

    assert scheduler.submit(routine_item, "routine") is True
    assert len(started) == eh._EVENT_WORKER_LIMIT
    names = {thread.name for thread in started}
    assert {"Sims4AI-events-urgent-0", "Sims4AI-events-urgent-1"} <= names
    assert {"Sims4AI-events-causal-0", "Sims4AI-events-causal-1"} <= names
    assert all(
        scheduler.submit(routine_item, "routine")
        for _ in range(eh._ROUTINE_QUEUE_LIMIT - 1)
    )
    assert scheduler.submit(routine_item, "routine") is False
    assert all(
        scheduler.submit(causal_item, "causal")
        and scheduler.submit(urgent_item, "urgent")
        for _ in range(eh._ROUTINE_QUEUE_LIMIT + 1)
    )
    assert len(started) == eh._EVENT_WORKER_LIMIT

    for work in scheduler._queues.values():
        scheduler._discard(work)
    scheduler.stop()


def test_scheduler_stop_fences_held_retries_and_in_progress_submissions(monkeypatch):
    scheduler = eh._EventScheduler()
    retry_held = threading.Event()
    release_retry = threading.Event()
    delivery_done = threading.Event()
    deliveries = []

    def hold_retry(_delay):
        retry_held.set()
        release_retry.wait(1)

    def delivered(value):
        deliveries.append(value)
        delivery_done.set()

    monkeypatch.setattr(eh, "_emit_worker", lambda *_item: False)
    monkeypatch.setattr(eh.time, "sleep", hold_retry)
    item = (
        "queue_idle", _event_body(), _Info("1"), 1, delivered, _committed(),
    )
    assert scheduler.submit(item, "causal")
    assert retry_held.wait(1)

    scheduler.stop()
    release_retry.set()
    assert delivery_done.wait(1)
    for thread in scheduler._threads:
        thread.join(1)
    assert deliveries == [False]
    assert scheduler._queues["causal"].empty()

    submit_entered = threading.Event()
    release_submit = threading.Event()
    stopped = threading.Event()
    submitted = []
    discarded = []

    class BlockingQueue(eh.queue.Queue):
        def put_nowait(self, value):
            submit_entered.set()
            release_submit.wait(1)
            return super().put_nowait(value)

    class HeldThread:
        @staticmethod
        def join(_timeout=None):
            pass

    scheduler = eh._EventScheduler()
    scheduler._queues["causal"] = BlockingQueue()
    monkeypatch.setattr(
        scheduler,
        "_spawn",
        lambda _work, _lossless, _name: scheduler._threads.append(HeldThread()),
    )
    item = ("queue_idle", {}, None, 1, discarded.append, _committed())
    submitter = threading.Thread(
        target=lambda: submitted.append(scheduler.submit(item, "causal")),
    )
    submitter.start()
    assert submit_entered.wait(1)
    stopper = threading.Thread(target=lambda: (scheduler.stop(), stopped.set()))
    stopper.start()
    assert not stopped.wait(0.05)

    release_submit.set()
    submitter.join(1)
    stopper.join(1)
    assert submitted == [True]
    assert stopped.is_set()
    assert discarded == [False]


def test_causal_scheduler_drops_a_stale_epoch_without_retry(monkeypatch):
    scheduler = eh._EventScheduler()
    delivered = []
    done = threading.Event()
    _project_enabled("1", control_epoch=_CONTROL_EPOCH + 1)
    monkeypatch.setattr(
        eh.http_client, "post_event",
        lambda *_args: pytest.fail("stale epoch reached HTTP"),
    )

    assert scheduler.submit((
        "queue_idle", _event_body(), _Info("1"), 1,
        lambda value: (delivered.append(value), done.set()),
        _committed(),
    ), "causal")
    assert done.wait(1)
    scheduler.stop()
    assert delivered == [False]


def test_stale_queue_idle_notifies_once_so_the_coordinator_can_recapture(monkeypatch):
    scheduler = eh._EventScheduler()
    body = _event_body(etype="queue_idle")
    delivered = []
    done = threading.Event()
    _project_enabled("1")
    eh.capture.publish(
        "1",
        1,
        "00000000-0000-4000-8000-000000000501",
        lambda _identity, _committed: True,
    )
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda *_args: pytest.fail("stale queue-idle reached HTTP"),
    )

    assert scheduler.submit((
        "queue_idle",
        body,
        _Info("1"),
        1,
        lambda value: (delivered.append(value), done.set()),
        _committed(),
    ), "causal")
    assert done.wait(1)
    scheduler.stop()
    assert delivered == [False]


def test_stale_ordinary_work_is_dropped_without_completion_signal(monkeypatch):
    scheduler = eh._EventScheduler()
    body = _event_body(etype="mood_change")
    delivered = []
    eh.capture.publish(
        "1",
        1,
        "00000000-0000-4000-8000-000000000502",
        lambda _identity, _committed: True,
    )
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda *_args: pytest.fail("stale ordinary work reached HTTP"),
    )

    assert scheduler.submit((
        "mood_change",
        body,
        _Info("1"),
        1,
        delivered.append,
        _committed(),
    ), "routine")
    scheduler._queues["routine"].join()
    scheduler.stop()
    assert delivered == []


def test_per_type_interval_is_dynamic_and_per_sim():
    a, b = _Info("1001"), _Info("1002")
    _project_enabled("1001", "1002")
    novel = "some_affordance_the_game_invented"

    assert eh.emit(novel, sim_info=a, now=100.0) is True
    assert eh.emit(novel, sim_info=a, now=120.0) is False
    assert eh.emit(novel, sim_info=a, now=135.0) is True
    assert eh.emit(novel, sim_info=b, now=120.0) is True


def test_urgent_skips_routine_pacing_but_still_pays_its_own_floor():
    a, b = _Info("1001"), _Info("1002")
    _project_enabled("1001", "1002")

    # Urgency ignores the 30s per-type debounce and the 8s per-Sim floor...
    assert eh.emit("fire_started", sim_info=a, now=100.0, urgent=True) is True
    assert eh.emit("was_talked_to", sim_info=a, now=104.0, urgent=True) is True
    # ...but not its own floor, or a group conversation revokes every turn before it can act.
    assert eh.emit("was_talked_to", sim_info=a, now=105.0, urgent=True) is False
    assert eh.emit("was_talked_to", sim_info=a, now=106.9, urgent=True) is False
    assert eh.emit("was_talked_to", sim_info=a, now=107.0, urgent=True) is True
    # The floor is per Sim: one Sim being talked at never silences another.
    assert eh.emit("was_talked_to", sim_info=b, now=107.0, urgent=True) is True


def test_a_routine_emission_still_paces_the_urgent_that_follows_it():
    a = _Info("1001")
    _project_enabled("1001")

    assert eh.emit("mood_change", sim_info=a, now=100.0) is True
    assert eh.emit("was_talked_to", sim_info=a, now=102.0, urgent=True) is False
    assert eh.emit("was_talked_to", sim_info=a, now=103.0, urgent=True) is True


def test_queue_idle_bypasses_all_pacing():
    a = _Info("1001")
    _project_enabled("1001")

    assert eh.emit("fire_started", sim_info=a, now=100.0, urgent=True) is True
    assert eh.emit("queue_idle", sim_info=a, now=100.2) is True
    assert eh.emit("queue_idle", sim_info=a, now=100.3) is True


def test_routine_emission_holds_while_a_deliberate_turn_is_in_flight(monkeypatch):
    # Admitted events schedule nowhere: this test is about emit's admission decision alone.
    monkeypatch.setattr(eh._EVENT_SCHEDULER, "submit", lambda item, lane: True)
    a = _Info("1001")
    _project_enabled("1001")
    turn = str(uuid.uuid4())
    t0 = time.time()

    eh.begin_turn_in_flight("1001", turn)
    # The floors would admit this; only the in-flight deliberate turn holds it, because an
    # admitted publication would revoke the act chain — drill-down hops included — mid-flight.
    assert eh.emit("mood_change", sim_info=a, now=t0) is False
    # The world genuinely interrupting still revokes by design, and queue_idle still bypasses
    # everything.
    assert eh.emit("queue_idle", sim_info=a, now=t0) is True
    assert eh.emit("was_talked_to", sim_info=a, now=t0, urgent=True) is True

    # Only the exact holder releases: an older turn's late completion is a no-op.
    eh.end_turn_in_flight("1001", str(uuid.uuid4()))
    assert eh.emit("mood_change", sim_info=a, now=t0 + 10.0) is False
    eh.end_turn_in_flight("1001", turn)
    assert eh.emit("mood_change", sim_info=a, now=t0 + 10.0) is True
    # The hold is per Sim: one Sim's turn never silences another.
    eh.begin_turn_in_flight("1001", turn)
    _project_enabled("1001", "1002")
    assert eh.emit("mood_change", sim_info=_Info("1002"), now=t0 + 10.0) is True


def test_a_chain_that_keeps_settling_is_never_released_by_the_cap(monkeypatch):
    monkeypatch.setattr(eh._EVENT_SCHEDULER, "submit", lambda item, lane: True)
    a = _Info("1001")
    _project_enabled("1001")
    turn = str(uuid.uuid4())
    started = time.time()
    proof = [started]
    monkeypatch.setattr(
        eh.tool_executor,
        "settlement_progress_at",
        lambda _sim_key, request_id: proof[0] if request_id == turn else None,
    )

    eh.begin_turn_in_flight("1001", turn)
    # Ten caps' worth of one deliberate turn: a drill-down chain waiting on an act the Sim will
    # not reach until it finishes sleeping. It re-stamps its proof of life throughout, so the
    # safety valve never fires and the chain is never severed by our own background noise.
    for step in range(1, 11):
        now = started + step * eh._TURN_IN_FLIGHT_CAP_S
        proof[0] = now - 1.0
        assert eh.emit("mood_change", sim_info=a, now=now) is False
        # The world genuinely interrupting still preempts, and queue_idle still bypasses all of it.
        assert eh.emit("was_talked_to", sim_info=a, now=now, urgent=True) is True
        assert eh.emit("queue_idle", sim_info=a, now=now) is True

    eh.end_turn_in_flight("1001", turn)
    assert eh.emit(
        "mood_change", sim_info=a, now=started + 11 * eh._TURN_IN_FLIGHT_CAP_S,
    ) is True


def test_a_turn_that_stops_proving_it_is_alive_expires_instead_of_silencing_the_sim(monkeypatch):
    monkeypatch.setattr(eh._EVENT_SCHEDULER, "submit", lambda item, lane: True)
    a = _Info("1001")
    _project_enabled("1001")
    held_at = time.time()

    # Nothing is settling this one: the response never arrived, so the marker's own stamp is the
    # only proof it ever had and the cap runs from there.
    eh.begin_turn_in_flight("1001", str(uuid.uuid4()))
    assert eh.emit("mood_change", sim_info=a, now=held_at) is False
    assert eh.emit(
        "mood_change", sim_info=a, now=held_at + eh._TURN_IN_FLIGHT_CAP_S + 1.0,
    ) is True

    # And a settlement that stopped stamping — a thread gone without ever completing — expires a
    # cap after its LAST proof, not a cap after the turn began.
    stalled_at = held_at + 600.0
    monkeypatch.setattr(
        eh.tool_executor, "settlement_progress_at",
        lambda _sim_key, _request_id: stalled_at,
    )
    eh.begin_turn_in_flight("1001", str(uuid.uuid4()))
    assert eh.emit("mood_change", sim_info=a, now=stalled_at + 100.0) is False
    assert eh.emit(
        "mood_change", sim_info=a, now=stalled_at + eh._TURN_IN_FLIGHT_CAP_S + 1.0,
    ) is True


def test_suppression_blocks_even_urgent_emission():
    a = _Info("1001")
    _project_enabled("1001")
    eh.set_suppressed(True)
    assert eh.emit("fire_started", sim_info=a, now=100.0, urgent=True) is False
    eh.set_suppressed(False)
    assert eh.emit("queue_idle", sim_info=a, now=100.0) is True


def test_emit_requires_an_explicit_sim_even_when_a_roster_exists():
    assert eh.driven()
    assert eh.emit("queue_idle", now=100.0) is False


def test_build_event_rejects_an_incomplete_snapshot_instead_of_rewriting_it():
    event_id = "00000000-0000-4000-8000-000000000101"
    identity = eh.capture.publish(
        "1", 1, event_id, lambda _identity, _committed: True,
    )
    with pytest.raises(KeyError):
        eh._build_event(
            event_id,
            "heartbeat", None,
            {"player_id": _PLAYER_ID, "sim_id": "1"},
            _CONTROL_EPOCH,
            identity,
            _decision_state(snapshot={}), _healthy_mod_health(1),
        )


def test_emit_treats_sim_context_as_the_sole_owner_of_world_fields(monkeypatch):
    context = {"world": _context()["world"]}
    posted = {}
    complete = threading.Event()
    monkeypatch.setattr(
        eh.decision_snapshot, "capture", lambda _si, fresh=False: _decision_state(context),
    )

    def capture(body):
        posted.update(body)
        complete.set()
        return _wire_response(body["event_id"], [])

    monkeypatch.setattr(eh.http_client, "post_event", capture)

    assert eh.emit("heartbeat", sim_info=_Info("1"), now=100.0) is True
    assert complete.wait(1.0)
    assert posted["sim_context"] == context
    assert "game_time" not in posted
    assert "on_lot" not in posted
    assert "game_speed" not in posted


def test_emit_captures_scope_context_and_menu_together(monkeypatch):
    captured = {}
    posted = threading.Event()
    _project_enabled("42")
    action = {
        "id": "c" * 64,
        "label": "Chat",
        "target": "Bob",
        "category": "social",
        "commodities": ["social"],
    }
    snapshot = {
        "available_actions": {
            "dynamic": {
                "entries": [action],
                "health": {
                    "status": "partial",
                    "reasons": ["potential_interactions_unavailable"],
                },
            },
            "life": {
                "entries": [],
                "health": {"status": "ready", "reasons": []},
            },
        },
    }
    monkeypatch.setattr(
        eh.decision_snapshot, "capture",
        lambda _si, fresh=False: _decision_state(snapshot=snapshot),
    )

    def fake_post_event(body):
        captured["body"] = body
        posted.set()
        return {}

    monkeypatch.setattr(eh.http_client, "post_event", fake_post_event)
    assert eh.emit("mood_change", sim_info=_Info("42"), now=100.0) is True
    assert posted.wait(1.0)
    assert captured["body"]["scope"]["sim_id"] == "42"
    assert captured["body"]["control_epoch"] == _CONTROL_EPOCH
    assert captured["body"]["capture_session_id"] == eh.capture.session_id(1)
    assert captured["body"]["capture_sequence"].isdigit()
    assert int(captured["body"]["capture_sequence"]) > 0
    assert captured["body"]["sim_context"]["needs"] == {"Energy": 50}
    assert captured["body"]["available_actions"] == snapshot["available_actions"]
    assert "available_actions_health" not in captured["body"]
    assert captured["body"]["payload"] == {}
    assert captured["body"]["mod_health"] == _healthy_mod_health(1)


def test_event_producers_share_one_capture_sequence(monkeypatch):
    scheduled = []
    monkeypatch.setattr(
        eh._EVENT_SCHEDULER,
        "submit",
        lambda item, lane: scheduled.append((item, lane)) or True,
    )
    _project_enabled("41", "42")

    assert eh.emit("heartbeat", sim_info=_Info("41"), now=100.0)
    assert eh.emit("queue_idle", sim_info=_Info("42"), now=100.0)

    bodies = [item[1] for item, _lane in scheduled]
    assert [body["capture_sequence"] for body in bodies] == ["1", "2"]
    assert {body["capture_session_id"] for body in bodies} == {
        eh.capture.session_id(1),
    }


def test_rejected_scheduler_slot_does_not_publish_or_consume_sequence(monkeypatch):
    scheduled = []

    def submit(item, lane):
        scheduled.append((item, lane))
        return len(scheduled) != 2

    monkeypatch.setattr(eh._EVENT_SCHEDULER, "submit", submit)
    info = _Info("1")
    assert eh.emit("queue_idle", sim_info=info, now=100.0)
    assert eh.emit("queue_idle", sim_info=info, now=101.0) is False
    first = scheduled[0][0][1]
    rejected = scheduled[1][0][1]
    assert capture_current(first)
    assert not eh.capture.is_current_request(
        "1",
        1,
        rejected["capture_session_id"],
        rejected["capture_sequence"],
        rejected["event_id"],
    )
    assert eh.emit("queue_idle", sim_info=info, now=102.0)
    assert scheduled[2][0][1]["capture_sequence"] == "2"


def test_reentrant_snapshot_cannot_bypass_routine_pacing(monkeypatch):
    scheduled = []
    nested = []
    info = _Info("1")
    monkeypatch.setattr(
        eh._EVENT_SCHEDULER,
        "submit",
        lambda item, lane: scheduled.append((item, lane)) or True,
    )

    def capture_state(_info, fresh=False):
        if not nested:
            nested.append(eh.emit(
                "mood_change",
                sim_info=info,
                now=100.0,
            ))
        return _decision_state()

    monkeypatch.setattr(eh.decision_snapshot, "capture", capture_state)

    assert eh.emit("heartbeat", sim_info=info, now=100.0)
    assert nested == [False]
    assert [(item[0], lane) for item, lane in scheduled] == [
        ("heartbeat", "routine"),
    ]


def test_queue_idle_delivery_is_terminal_exactly_once_across_competing_paths(
        monkeypatch):
    scheduled = []
    delivered = []
    monkeypatch.setattr(
        eh._EVENT_SCHEDULER,
        "submit",
        lambda item, lane: scheduled.append((item, lane)) or True,
    )

    assert eh.emit(
        "queue_idle",
        sim_info=_Info("1"),
        now=100.0,
        delivered=delivered.append,
    )
    completion = scheduled[0][0][4]
    gate = threading.Barrier(3)
    workers = [
        threading.Thread(
            target=lambda value=value: (gate.wait(), completion(value)),
        )
        for value in (True, False)
    ]
    for worker in workers:
        worker.start()
    gate.wait()
    for worker in workers:
        worker.join(1)

    assert len(delivered) == 1


def capture_current(body):
    return eh.capture.is_current_request(
        body["scope"]["sim_id"],
        1,
        body["capture_session_id"],
        body["capture_sequence"],
        body["event_id"],
    )


def test_newer_chat_publication_revokes_an_inflight_event_response(monkeypatch):
    info = _Info("1")
    body = _event_body()
    entered = threading.Event()
    release = threading.Event()
    outcome = []

    def post_event(_body):
        entered.set()
        assert release.wait(1)
        return _wire_response(body["event_id"], [])

    monkeypatch.setattr(eh.http_client, "post_event", post_event)
    worker = threading.Thread(target=lambda: outcome.append(
        eh._emit_worker(
            "heartbeat", body, info, 1, None, _committed(),
        )
    ))
    worker.start()
    assert entered.wait(1)
    chat_request = "00000000-0000-4000-8000-000000000503"
    chat_identity = eh.capture.publish(
        "1", 1, chat_request, lambda _identity, _committed: True,
    )
    chat = eh.tool_executor.submit_response(
        _wire_response(chat_request, []),
        chat_request,
        sim_info=info,
        generation=1,
        control_epoch=_CONTROL_EPOCH,
        **chat_identity,
    )
    release.set()
    worker.join(1)

    assert chat.wait()["request_id"] == chat_request
    assert outcome == [False]


def test_event_capture_stops_immediately_when_the_zone_session_is_cleared(monkeypatch):
    scheduled = []
    monkeypatch.setattr(
        eh._EVENT_SCHEDULER,
        "submit",
        lambda item, lane: scheduled.append((item, lane)) or True,
    )
    assert eh.capture.clear(1)

    assert eh.emit("queue_idle", sim_info=_Info("1"), now=100.0) is False
    assert scheduled == []


def test_queue_idle_requests_a_fresh_snapshot_while_other_events_use_the_ttl(monkeypatch):
    captures = []
    _project_enabled("41", "42")
    monkeypatch.setattr(
        eh.decision_snapshot,
        "capture",
        lambda info, fresh=False: (
            captures.append((info.sim_id, fresh)) or _decision_state()
        ),
    )
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda body: _wire_response(body["event_id"], []),
    )

    assert eh.emit("queue_idle", sim_info=_Info("41"), now=100.0) is True
    assert eh.emit("mood_change", sim_info=_Info("42"), now=100.0) is True
    assert captures == [(41, True), (42, False)]


def test_emit_worker_hands_the_exact_response_to_settlement_without_waiting(
        monkeypatch):
    body = _event_body()
    response = _wire_response(body["event_id"], [{
        "id": "00000000-0000-4000-8000-000000000001",
        "name": "act",
        "args": {"action_id": _WAIT_WIRE_ID, "reason": "", "preempt": False},
    }])
    submitted = {}
    delivered = []
    info = _Info("1")
    monkeypatch.setattr(eh.http_client, "post_event", lambda _body: response)

    def submit(received, request_id, **kwargs):
        submitted.update(response=received, request_id=request_id, **kwargs)
        return object()

    monkeypatch.setattr(eh.tool_executor, "submit_response", submit)

    assert eh._emit_worker(
        "heartbeat", body, info, 1, delivered.append, _committed(),
    ) is True
    completed = submitted.pop("completed")
    assert submitted == {
        "response": response,
        "request_id": body["event_id"],
        "sim_info": info,
        "generation": 1,
        "control_epoch": _CONTROL_EPOCH,
        "capture_session_id": body["capture_session_id"],
        "capture_sequence": body["capture_sequence"],
    }
    assert delivered == []

    completed({}, None)
    assert delivered == [True]


def test_emit_worker_holds_routine_noise_until_the_whole_settlement_completes(monkeypatch):
    body = _event_body(etype="object_state_changed")
    response = _wire_response(body["event_id"], [{
        "id": "00000000-0000-4000-8000-000000000001",
        "name": "act",
        "args": {"action_id": _WAIT_WIRE_ID, "reason": "", "preempt": False},
    }])
    captured = {}
    monkeypatch.setattr(eh.http_client, "post_event", lambda _body: response)
    monkeypatch.setattr(
        eh.tool_executor,
        "submit_response",
        lambda resp, request_id, **kwargs: captured.update(kwargs) or object(),
    )
    info = _Info("1")

    assert eh._emit_worker(
        "object_state_changed", body, info, 1, None, _committed(),
    ) is True

    # The act chain is still settling — every drill-down hop included — so this Sim's routine
    # noise is dropped instead of revoking the request in flight.
    assert eh.emit("mood_change", sim_info=info, now=time.time()) is False

    captured["completed"](None, None)
    assert eh.emit("mood_change", sim_info=info, now=time.time()) is True


def test_emit_worker_releases_the_turn_hold_when_transport_fails(monkeypatch):
    body = _event_body()

    def _refused(_body):
        raise eh.http_client.ControlPlaneClientError("connection refused")

    monkeypatch.setattr(eh.http_client, "post_event", _refused)
    info = _Info("1")

    assert eh._emit_worker("heartbeat", body, info, 1, None, _committed()) is False
    # No response means no chain to protect: the Sim keeps emitting.
    assert eh.emit("mood_change", sim_info=info, now=time.time()) is True


def test_emit_worker_waits_for_publication_commit_before_http(monkeypatch):
    body = _event_body()
    committed = threading.Event()
    posted = threading.Event()
    outcome = []
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda request: (
            posted.set() or _wire_response(request["event_id"], [])
        ),
    )
    worker = threading.Thread(
        target=lambda: outcome.append(eh._emit_worker(
            "heartbeat",
            body,
            _Info("1"),
            1,
            None,
            committed,
        )),
    )
    worker.start()

    assert not posted.wait(0.05)
    committed.set()
    worker.join(1)

    assert outcome == [True]
    assert posted.is_set()


def test_emit_worker_does_not_acknowledge_a_200_error_envelope(monkeypatch):
    monkeypatch.setattr(
        eh.http_client,
        "post_event",
        lambda request: _wire_response(request["event_id"], [{
            "id": "00000000-0000-4000-8000-000000000001",
            "name": "act",
            "args": {"action_id": _WAIT_WIRE_ID, "reason": "", "preempt": False},
        }]),
    )
    attempted = []
    monkeypatch.setattr(
        eh.tool_executor,
        "submit_response",
        lambda *_args, **_kwargs: attempted.append(True) or (_ for _ in ()).throw(
            eh.http_client.ControlPlaneError("not settled")
        ),
    )

    assert eh._emit_worker(
        "heartbeat", _event_body(), _Info("1"), 1, None, _committed(),
    ) is False

    assert attempted == [True]


def test_empty_or_unreadable_roster_has_no_selected_sim_fallback():
    eh.configure(driven_sims=lambda: [])
    assert eh.driven() == []

    eh.configure(driven_sims=lambda: (_ for _ in ()).throw(RuntimeError("game moved on")))
    assert eh.driven() == []


def test_emit_all_reaches_every_explicitly_driven_sim():
    household = [_Info("1"), _Info("2"), _Info("3")]
    _project_enabled("1", "2", "3")
    eh.configure(driven_sims=lambda: household)
    assert eh.emit_all("heartbeat", now=500.0) == 3


def test_emit_all_keeps_going_when_one_sim_fails(monkeypatch):
    household = [_Info("1"), _Info("2"), _Info("3")]
    _project_enabled("1", "2", "3")
    eh.configure(driven_sims=lambda: household)
    real = eh.emit

    def explode(etype, payload=None, sim_info=None, now=None, urgent=False):
        if getattr(sim_info, "sim_id", None) == 2:
            raise RuntimeError("this Sim despawned mid-loop")
        return real(etype, payload=payload, sim_info=sim_info, now=now, urgent=urgent)

    monkeypatch.setattr(eh, "emit", explode)
    assert eh.emit_all("heartbeat", now=600.0) == 2


class _Interaction:
    def __init__(self, sim, autonomous):
        self.sim = sim
        self.affordance = object()
        self.target = None
        self.is_autonomous = autonomous


class _WorldSim:
    level = 0
    position = None

    def __init__(self, first_name, sim_id=None):
        self.sim_info = types.SimpleNamespace(
            first_name=first_name,
            last_name="Sim",
            sim_id=sim_id if sim_id is not None else 999,
        )


def _descriptor():
    return {"id": "wave", "label": "Wave", "category": "Social", "target": "someone"}


def _installed_world_wrapper(monkeypatch):
    aop_module = types.ModuleType("interactions.aop")
    aop_module.AffordanceObjectPair = type("AffordanceObjectPair", (), {})
    monkeypatch.setitem(sys.modules, "interactions.aop", aop_module)
    captured = {}

    def inject_to(target, name):
        assert target is aop_module.AffordanceObjectPair
        assert name == "execute_interaction"

        def decorate(wrapper):
            captured["wrapper"] = wrapper
            return wrapper

        return decorate

    monkeypatch.setattr(eh._injector, "inject_to", inject_to)
    assert eh.install() is True
    return captured["wrapper"]


def test_model_interaction_is_visible_to_other_driven_sims(monkeypatch):
    actor, witness = _WorldSim("Actor"), _WorldSim("Witness")
    actor_info, witness_info = _Info("1", actor), _Info("2", witness)
    eh.configure(driven_sims=lambda: [actor_info, witness_info])
    described = []
    monkeypatch.setattr(
        eh.dynamic_actions,
        "describe_executed",
        lambda interaction: described.append(interaction) or _descriptor(),
    )
    emitted = []
    monkeypatch.setattr(eh, "emit", lambda etype, **kw: emitted.append((etype, kw)) or True)

    # Model pushes are user-directed in the game (`is_autonomous=False`), but remain world events
    # for the other lives sharing that world. The actor does not perceive its own act twice.
    interaction = _Interaction(actor, autonomous=False)
    eh._notice_interaction(interaction)

    assert described == [interaction]
    assert [call[1]["sim_info"].sim_id for call in emitted] == [2]
    assert emitted[0][1]["payload"]["autonomous"] is False


def test_private_capability_envelope_is_not_a_world_event(monkeypatch):
    actor, witness = _WorldSim("Actor"), _WorldSim("Witness")
    actor_info, witness_info = _Info("1", actor), _Info("2", witness)
    eh.configure(driven_sims=lambda: [actor_info, witness_info])
    private_affordance = types.SimpleNamespace(guid64=123)
    emitted = []
    monkeypatch.setattr(eh, "emit", lambda *_args, **_kwargs: emitted.append(True))
    interaction = _Interaction(actor, autonomous=False)
    interaction.affordance = private_affordance
    parameters = {"_sims4ai_operation": object()}
    interaction.aop = types.SimpleNamespace(
        affordance=private_affordance,
        target=None,
        interaction_parameters=parameters,
    )
    interaction.context = object()
    interaction.interaction_parameters = parameters

    assert eh.dynamic_actions.describe_executed(interaction) is None

    eh._notice_interaction(interaction)

    assert emitted == []


def test_world_interaction_is_visible_to_every_nearby_driven_sim(monkeypatch):
    world_actor = _WorldSim("Neighbor")
    driven = [_Info("1", _WorldSim("One")), _Info("2", _WorldSim("Two"))]
    eh.configure(driven_sims=lambda: driven)
    monkeypatch.setattr(eh.dynamic_actions, "describe_executed", lambda *_a: {
        **_descriptor(), "label": "Fire Emergency Death Starvation", "category": "Emergency",
    })
    emitted = []
    monkeypatch.setattr(eh, "emit", lambda etype, **kw: emitted.append((etype, kw)) or True)

    interaction = _Interaction(world_actor, autonomous=True)
    interaction.target = driven[0].get_sim_instance()
    eh._notice_interaction(interaction)

    assert {call[1]["sim_info"].sim_id for call in emitted} == {1, 2}
    assert all(call[1]["payload"]["autonomous"] is True for call in emitted)
    assert all(call[1]["payload"]["actor"] == {
        "sim_id": "999",
        "name": "Neighbor Sim",
    } for call in emitted)
    assert all("who" not in call[1]["payload"] for call in emitted)
    assert {call[1]["sim_info"].sim_id: call[1]["urgent"] for call in emitted} == {1: True, 2: False}


def test_world_hook_observes_only_after_original_succeeds(monkeypatch):
    wrapper = _installed_world_wrapper(monkeypatch)
    interaction = _Interaction(_WorldSim("Actor"), autonomous=True)
    sequence = []
    monkeypatch.setattr(eh, "_notice_interaction", lambda seen: sequence.append(("notice", seen)))

    def succeeds(*args):
        sequence.append(("original", args))
        return "executed"

    assert wrapper(succeeds, interaction) == "executed"
    assert [kind for kind, _value in sequence] == ["original", "notice"]

    sequence.clear()
    assert wrapper(lambda *_a: False, interaction) is False
    assert sequence == []


def test_world_hook_handler_failure_is_reported_without_breaking_the_act(monkeypatch):
    wrapper = _installed_world_wrapper(monkeypatch)
    monkeypatch.setattr(
        eh, "_notice_interaction", lambda _seen: (_ for _ in ()).throw(RuntimeError("bad hook")),
    )

    interaction = _Interaction(_WorldSim("A"), True)
    assert wrapper(lambda *_a: "executed", interaction) == "executed"
    snapshot = eh.installation_health()
    assert snapshot["installed"] is True
    assert snapshot["healthy"] is False
    assert snapshot["errors"] == ["handler failed: bad hook"]


def test_emit_queue_idle_tags_each_dispatch_for_causal_dedupe(monkeypatch):
    calls = []
    monkeypatch.setattr(
        eh,
        "emit",
        lambda etype, payload=None, sim_info=None, now=None, urgent=False, dedupe_key=None,
        delivered=None:
            calls.append((etype, payload, sim_info, urgent, dedupe_key)) or True,
    )
    info = _Info("1")
    dispatch_id = "00000000-0000-4000-8000-000000000011"
    assert eh.emit_queue_idle(
        sim_info=info, caused_by=dispatch_id, caused_by_label="Take Shower",
    )
    assert calls == [(
        "queue_idle",
        {"caused_by": dispatch_id, "caused_by_label": "Take Shower"},
        info,
        False,
        f"queue_idle:{dispatch_id}",
    )]

    body = _event_body(
        "queue_idle", calls[0][1], {"player_id": _PLAYER_ID, "sim_id": "1"},
        dedupe_key=calls[0][4],
    )
    assert body["dedupe_key"] == f"queue_idle:{dispatch_id}"
    assert body["payload"]["caused_by"] == dispatch_id


def test_driven_sim_perceives_its_own_engine_autonomy(monkeypatch):
    actor = _WorldSim("Actor")
    actor_info = _Info("1", actor)
    eh.configure(driven_sims=lambda: [actor_info])
    monkeypatch.setattr(eh.dynamic_actions, "describe_executed", lambda *_a: _descriptor())
    emitted = []
    monkeypatch.setattr(eh, "emit", lambda etype, **kw: emitted.append((etype, kw)) or True)

    interaction = _Interaction(actor, autonomous=True)
    interaction.target = actor
    eh._notice_interaction(interaction)

    assert len(emitted) == 1
    assert emitted[0][1]["sim_info"] is actor_info
    assert emitted[0][1]["payload"]["autonomous"] is True
    assert emitted[0][1]["payload"]["to_me"] is False
    assert emitted[0][1]["urgent"] is False
    assert emitted[0][1]["payload"]["actor"] == {
        "sim_id": "999",
        "name": "Actor Sim",
    }
