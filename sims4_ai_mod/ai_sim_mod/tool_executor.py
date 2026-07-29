"""Validate and settle control-plane tool calls against the live game."""

import threading
import time
import uuid

from . import (
    aspiration_tool,
    available_actions,
    capture,
    decision_snapshot,
    dialog_events,
    driven,
    game_thread,
    http_client,
    queued_actions,
    sim_context,
)

_RESPONSE_KEYS = {"request_id", "reply", "provider", "tool_calls", "decision"}
_DECISIONS = {
    "noop", "off_lot", "deduped", "act", "loop_capped", "error", "busy",
}
_TOOL_OWNERS = {
    owner.TOOL_NAME: owner
    for owner in (available_actions, aspiration_tool)
}
_SETTLEMENT_POLL_S = 0.1


def _is_exact_text(value):
    return isinstance(value, str) and value != "" and value == value.strip()


def _is_canonical_uuid(value):
    if not _is_exact_text(value):
        return False
    try:
        return str(uuid.UUID(value)) == value
    except (ValueError, AttributeError, TypeError):
        return False


def _control_revoked():
    return http_client.ControlPlaneError(
        "response belongs to a revoked Sim execution identity",
        code="CONTROL_REVOKED",
    )


def _require_execution_current(
        sim_info, generation, control_epoch, capture_session_id):
    if (game_thread.generation() != generation
            or not driven.is_current(sim_info, control_epoch)
            or not capture.is_current_session(generation, capture_session_id)):
        raise _control_revoked()


def _require_current(
        sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id):
    _require_execution_current(
        sim_info, generation, control_epoch, capture_session_id,
    )
    if not capture.is_current_request(
            sim_context.wire_sim_id(sim_info),
            generation,
            capture_session_id,
            capture_sequence,
            request_id):
        raise _control_revoked()


def _validate_tool_args(name, args):
    owner = _TOOL_OWNERS.get(name)
    if owner is None:
        http_client.invalid_response("server returned an unknown tool name")
    if not owner.valid_args(args):
        http_client.invalid_response("server returned invalid %s arguments" % name)


def _validate_tool_call(call):
    if not isinstance(call, dict) or set(call) != {"id", "name", "args"}:
        http_client.invalid_response("server returned an invalid tool dispatch")
    if not _is_canonical_uuid(call["id"]):
        http_client.invalid_response("server returned a non-UUID dispatch id")
    if not isinstance(call["name"], str):
        http_client.invalid_response("server returned an invalid tool name")
    _validate_tool_args(call["name"], call["args"])
    return call


def _validate_tool_calls(calls):
    if not isinstance(calls, list):
        http_client.invalid_response("server returned invalid tool calls")
    dispatch_ids = set()
    owner_counts = {}
    body_calls = 0
    for raw_call in calls:
        call = _validate_tool_call(raw_call)
        if call["id"] in dispatch_ids:
            http_client.invalid_response("server returned a duplicate dispatch id")
        dispatch_ids.add(call["id"])
        owner = _TOOL_OWNERS[call["name"]]
        owner_counts[owner] = owner_counts.get(owner, 0) + 1
        if owner.IS_BODY:
            body_calls += 1
        elif body_calls:
            http_client.invalid_response("server returned a non-body tool after the body tool")
    if body_calls > 1:
        http_client.invalid_response("server returned more than one body tool call")
    for owner, count in owner_counts.items():
        if count > owner.MAX_CALLS:
            http_client.invalid_response("server returned more than one %s tool call" % owner.TOOL_NAME)
    return calls


def _validate_response(response, request_id):
    if not isinstance(response, dict) or set(response) != _RESPONSE_KEYS:
        http_client.invalid_response("server returned an invalid response envelope")
    if (response["request_id"] != request_id
            or not isinstance(response["reply"], str)
            or not _is_exact_text(response["provider"])
            or response["decision"] not in _DECISIONS):
        http_client.invalid_response("server returned invalid response fields or request identity")
    calls = _validate_tool_calls(response["tool_calls"])
    body = next((call for call in calls if _TOOL_OWNERS[call["name"]].IS_BODY), None)
    expected = None if body is None else "act"
    if ((expected is not None and response["decision"] != expected)
            or (expected is None and response["decision"] == "act")):
        http_client.invalid_response("server decision does not match its body tool call")
    return response


def _capture_executor(
        sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id):
    """Return the exact current-request mutation fence used by every tool owner."""
    sim_key = sim_context.wire_sim_id(sim_info)

    def execute_current(operation):
        def _run():
            _require_execution_current(
                sim_info, generation, control_epoch, capture_session_id,
            )
            return operation()

        try:
            return capture.execute_current(
                sim_key,
                generation,
                capture_session_id,
                capture_sequence,
                request_id,
                _run,
            )
        except capture.CaptureUnavailableError:
            raise _control_revoked() from None

    return execute_current


def _start_validated_batch(
        calls, sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id):
    """Start calls in declared order until the one active call is deferred."""
    batch = {
        "calls": list(calls),
        "cursor": 0,
        "results": {},
        "active": None,
        "idle_state": None,
    }
    execute_current = _capture_executor(
        sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id,
    )

    def _start_batch():
        _advance_validated_batch(
            batch,
            sim_info,
            generation,
            control_epoch,
            capture_session_id,
            capture_sequence,
            request_id,
            execute_current,
        )
        return batch

    ok, outcome = game_thread.run_on_sim_thread_sync(
        lambda: execute_current(_start_batch),
        generation=generation,
    )
    if ok:
        return outcome
    if (isinstance(outcome, http_client.ControlPlaneError)
            and outcome.code == "CONTROL_REVOKED"):
        raise outcome
    batch["results"] = {
        call["id"]: queued_actions.result("failed", outcome)
        for call in calls
    }
    batch["cursor"] = len(calls)
    return batch


def _capture_next_choices(batch, sim_info, dispatch_id):
    """Carry the next choices whenever the pick left the Sim free to choose again."""
    result = batch["results"].get(dispatch_id) or {}
    try:
        # Only a dispatched interaction occupies the body. Anything else — a sub-menu
        # opened, an instant or failed pick — leaves the Sim free to choose at once,
        # even while an earlier action is still running.
        if (result.get("status") != "acted"
                or sim_context.queue_state(sim_info)["is_idle"]):
            batch["idle_state"] = decision_snapshot.capture(
                sim_info,
                fresh=True,
                continuation_id=dispatch_id,
            )
    except Exception:
        batch["idle_state"] = None
    finally:
        available_actions.discard_continuation(sim_info, dispatch_id)


def _advance_validated_batch(
        batch, sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id, execute_current):
    """Run synchronous calls serially and stop at the one active deferred call."""
    while batch["active"] is None and batch["cursor"] < len(batch["calls"]):
        call = batch["calls"][batch["cursor"]]
        dispatch_id = call["id"]
        owner = _TOOL_OWNERS[call["name"]]
        try:
            _require_current(
                sim_info, generation, control_epoch, capture_session_id,
                capture_sequence, request_id,
            )
            resolver = owner.prepare(sim_info, call["args"])
            _require_current(sim_info, generation, control_epoch, capture_session_id,
                             capture_sequence, request_id)
            result = owner.execute(
                sim_info,
                resolver,
                dispatch_id,
                call["args"],
                generation,
                control_epoch,
                execute_current,
            )
            if isinstance(result, queued_actions.DeferredResult):
                batch["active"] = (call, result)
                return
            batch["results"][dispatch_id] = dict(result)
        except Exception as error:
            if getattr(error, "code", None) == "CONTROL_REVOKED":
                raise
            batch["results"][dispatch_id] = {
                "status": "failed",
                "error": str(error)[:200],
            }
        batch["cursor"] += 1
        if owner.IS_BODY:
            _capture_next_choices(batch, sim_info, dispatch_id)


def _poll_validated_batch(
        batch, sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id):
    """Advance the one active call; never start a later call before it settles."""
    _require_execution_current(
        sim_info, generation, control_epoch, capture_session_id,
    )
    sim_key = sim_context.wire_sim_id(sim_info)

    def request_is_current():
        return capture.is_current_request(
            sim_key,
            generation,
            capture_session_id,
            capture_sequence,
            request_id,
        )

    def _mark_unstarted_unavailable(start):
        for call in batch["calls"][start:]:
            batch["results"][call["id"]] = {
                "status": "unavailable", "error": "control execution revoked",
            }
        batch["cursor"] = len(batch["calls"])

    if not request_is_current() and batch["cursor"] < len(batch["calls"]):
        active = batch["active"]
        if active is not None:
            game_thread.run_on_sim_thread_sync(
                lambda: active[1].cancel("control execution revoked"),
                generation=generation,
            )
        _mark_unstarted_unavailable(
            batch["cursor"] + (1 if active is not None else 0)
        )

    active = batch["active"]
    if active is not None:
        settled = active[1].poll()
        if settled is None:
            return False
        if batch["cursor"] >= len(batch["calls"]):
            batch["results"][active[0]["id"]] = settled
            batch["active"] = None
            return True

        def _settle_and_advance():
            call = active[0]
            batch["results"][call["id"]] = settled
            batch["active"] = None
            batch["cursor"] += 1
            if not request_is_current():
                _mark_unstarted_unavailable(batch["cursor"])
                return
            if _TOOL_OWNERS[call["name"]].IS_BODY:
                _capture_next_choices(batch, sim_info, call["id"])
            execute_current = _capture_executor(
                sim_info, generation, control_epoch, capture_session_id,
                capture_sequence, request_id,
            )
            try:
                execute_current(lambda: _advance_validated_batch(
                    batch,
                    sim_info,
                    generation,
                    control_epoch,
                    capture_session_id,
                    capture_sequence,
                    request_id,
                    execute_current,
                ))
            except http_client.ControlPlaneError as error:
                if error.code != "CONTROL_REVOKED":
                    raise
                _mark_unstarted_unavailable(batch["cursor"])

        ok, outcome = game_thread.run_on_sim_thread_sync(
            _settle_and_advance,
            generation=generation,
        )
        if not ok:
            if (isinstance(outcome, http_client.ControlPlaneError)
                    and outcome.code == "CONTROL_REVOKED"):
                raise outcome
            raise RuntimeError(str(outcome))

    return batch["active"] is None and batch["cursor"] >= len(batch["calls"])


class _Settlement:
    """One request whose tool mutations and result receipts advance exactly once."""

    def __init__(
            self, current, sim_info, generation, control_epoch,
            capture_session_id, capture_sequence, callback):
        self.submitted = current
        self.current = current
        self.sim_info = sim_info
        self.generation = generation
        self.control_epoch = control_epoch
        self.capture_session_id = capture_session_id
        self.capture_sequence = capture_sequence
        self.sim_key = sim_context.wire_sim_id(sim_info)
        self.identity = (
            self.sim_key,
            generation,
            control_epoch,
            capture_session_id,
            int(capture_sequence),
            current["request_id"],
        )
        self.callbacks = [] if callback is None else [callback]
        self.body_allowed = True
        self.batch = None
        self.frozen_result = None
        self.retry_attempt = 0
        # Last wall-clock instant this settlement proved it was still running; read by the routine
        # emission hold, which must never release a chain that is still going.
        self.progress_at = time.time()
        self.done = threading.Event()
        self._lock = threading.Lock()
        self._outcome = None

    def add_callback(self, callback):
        if callback is None:
            return
        with self._lock:
            if not self.done.is_set():
                self.callbacks.append(callback)
                return
            value, error = self._outcome
        try:
            callback(value, error)
        except Exception:
            pass

    def complete(self, value=None, error=None):
        with self._lock:
            if self.done.is_set():
                return
            self._outcome = (value, error)
            callbacks = list(self.callbacks)
            self.callbacks[:] = []
            self.done.set()
        for callback in callbacks:
            try:
                callback(value, error)
            except Exception:
                pass

    def wait(self):
        self.done.wait()
        with self._lock:
            value, error = self._outcome
        if error is not None:
            raise error
        return value


class _CompletedSettlement:
    """Minimal idempotency receipt for one Sim's latest settled request."""

    def __init__(self, state, value, error):
        self.submitted = state.submitted
        self.identity = state.identity
        self.sim_key = state.sim_key
        self.done = threading.Event()
        self._value = value
        self._error = self._freeze_error(error)
        self.done.set()

    @staticmethod
    def _freeze_error(error):
        if error is None:
            return None
        if isinstance(error, http_client.ControlPlaneClientError):
            return (
                error.__class__,
                str(error)[:200],
                error.code,
                None if error.hint is None else str(error.hint)[:200],
                error.retryable,
            )
        return (RuntimeError, str(error)[:200], None, None, False)

    def _outcome(self):
        if self._error is None:
            return self._value, None
        error_type, message, code, hint, retryable = self._error
        if issubclass(error_type, http_client.ControlPlaneClientError):
            error = error_type(
                message,
                code=code,
                hint=hint,
                retryable=retryable,
            )
        else:
            error = error_type(message)
        return self._value, error

    def add_callback(self, callback):
        if callback is None:
            return
        value, error = self._outcome()
        try:
            callback(value, error)
        except Exception:
            pass

    def wait(self):
        value, error = self._outcome()
        if error is not None:
            raise error
        return value


class _SettlementCoordinator:
    """Independently settle every immutable published request identity."""

    def __init__(self):
        self._lock = threading.Lock()
        self._active_by_identity = {}
        self._completed_by_sim = {}
        self._closed = False

    def submit(
            self, current, sim_info, generation, control_epoch,
            capture_session_id, capture_sequence, callback=None):
        state = _Settlement(
            current, sim_info, generation, control_epoch,
            capture_session_id, capture_sequence, None,
        )
        with self._lock:
            if self._closed:
                raise http_client.ControlPlaneError(
                    "tool settlement coordinator is closed",
                    code="LOCAL_SETTLEMENT_CLOSED",
                )
            existing = self._active_by_identity.get(state.identity)
            completed = self._completed_by_sim.get(state.sim_key)
            if existing is None and (
                    completed is not None
                    and completed.identity == state.identity):
                existing = completed
            if existing is None:
                self._active_by_identity[state.identity] = state

        if existing is not None:
            if existing.submitted != current:
                http_client.invalid_response(
                    "one published request identity returned different responses"
                )
            self._require_exact(state)
            existing.add_callback(callback)
            return existing

        state.add_callback(callback)
        try:
            self._require_fresh(state)
        except Exception as error:
            self._finish(state, error=error)
            raise
        self.retire_completed(state.sim_key, except_identity=state.identity)
        thread = threading.Thread(
            target=self._drive,
            args=(state,),
            name="Sims4AI-tool-settlement-%s-%s" % (
                state.sim_key,
                state.capture_sequence,
            ),
        )
        thread.daemon = True
        thread.start()
        return state

    def _drive(self, state):
        while not state.done.is_set():
            try:
                delay = self._advance(state)
            except Exception as error:
                self._cancel_deferred(state)
                self._finish(state, error=error)
                return
            # Stamped after the advance, not before it: this is the turn's proof of life, and only
            # a completed step proves anything. A hop, a retry and a poll of the act already
            # dispatched all count — the chain is going somewhere in every one of them.
            state.progress_at = time.time()
            if delay is None:
                return
            if delay > 0:
                state.done.wait(delay)

    def _owns(self, state):
        with self._lock:
            return (
                not self._closed
                and self._active_by_identity.get(state.identity) is state
            )

    def _require_owned(self, state):
        if not self._owns(state):
            raise _control_revoked()

    def _require_fresh(self, state):
        self._require_owned(state)
        self._require_exact(state)

    @staticmethod
    def _require_exact(state):
        _require_current(
            state.sim_info, state.generation, state.control_epoch,
            state.capture_session_id, state.capture_sequence,
            state.submitted["request_id"],
        )

    def _require_execution(self, state):
        self._require_owned(state)
        _require_execution_current(
            state.sim_info,
            state.generation,
            state.control_epoch,
            state.capture_session_id,
        )

    def _advance(self, state):
        self._require_owned(state)
        if state.batch is None:
            self._require_fresh(state)
            calls = state.current["tool_calls"]
            if (not state.body_allowed and any(
                    _TOOL_OWNERS[call["name"]].IS_BODY for call in calls)):
                http_client.invalid_response(
                    "server returned a body tool without a fresh idle snapshot"
                )
            state.batch = _start_validated_batch(
                calls,
                sim_info=state.sim_info,
                generation=state.generation,
                control_epoch=state.control_epoch,
                capture_session_id=state.capture_session_id,
                capture_sequence=state.capture_sequence,
                request_id=state.submitted["request_id"],
            )
            self._require_execution(state)
            return 0.0

        self._require_execution(state)
        if state.frozen_result is None:
            if not _poll_validated_batch(
                    state.batch,
                    state.sim_info,
                    state.generation,
                    state.control_epoch,
                    state.capture_session_id,
                    state.capture_sequence,
                    state.submitted["request_id"]):
                return _SETTLEMENT_POLL_S
            self._require_execution(state)
            result_body = {
                "request_id": state.current["request_id"],
                "control_epoch": state.control_epoch,
                "results": {
                    call["id"]: state.batch["results"][call["id"]]
                    for call in state.batch["calls"]
                },
                "idle_state": state.batch["idle_state"],
            }
            state.frozen_result = http_client.freeze_body(result_body)
            return 0.0

        try:
            response = http_client.post_tools_result(state.frozen_result)
        except http_client.ControlPlaneClientError as error:
            if error.code == "CONTROL_REVOKED":
                self._acknowledge_receipts(
                    state,
                    state.batch["idle_state"] is not None,
                )
                raise
            if error.retryable:
                self._require_execution(state)
                delay = http_client.retry_delay(state.retry_attempt)
                state.retry_attempt += 1
                return delay
            raise
        current = _validate_response(response, state.current["request_id"])
        has_idle_state = state.batch["idle_state"] is not None
        self._acknowledge_receipts(state, has_idle_state)
        state.body_allowed = has_idle_state
        if not current["tool_calls"]:
            self._finish(state, value=current)
            return None
        self._require_fresh(state)
        state.current = current
        state.batch = None
        state.frozen_result = None
        state.retry_attempt = 0
        return 0.0

    def _finish(self, state, value=None, error=None):
        with self._lock:
            owned = self._active_by_identity.get(state.identity) is state
            closed = self._closed
            if owned:
                try:
                    self._require_exact(state)
                    current = True
                except Exception:
                    current = False
                del self._active_by_identity[state.identity]
                if not closed and current:
                    self._completed_by_sim[state.sim_key] = _CompletedSettlement(
                        state, value, error,
                    )
        if not owned:
            value = None
            error = (
                http_client.ControlPlaneError(
                    "tool settlement coordinator stopped",
                    code="LOCAL_SETTLEMENT_CLOSED",
                )
                if closed else _control_revoked()
            )
        if owned and error is not None:
            self._abandon_receipts(state)
        state.complete(value, error)

    def retire_completed(self, sim_key, except_identity=None):
        with self._lock:
            completed = self._completed_by_sim.get(sim_key)
            if (
                    completed is not None
                    and completed.identity != except_identity):
                del self._completed_by_sim[sim_key]

    def progress_at(self, sim_key, request_id):
        with self._lock:
            for state in self._active_by_identity.values():
                if (state.sim_key == sim_key
                        and state.submitted["request_id"] == request_id):
                    return state.progress_at
        return None

    @staticmethod
    def _acknowledge_receipts(state, has_idle_state):
        for call in state.current["tool_calls"]:
            _TOOL_OWNERS[call["name"]].after_receipt(
                call["id"],
                has_idle_state,
            )

    def _cancel_deferred(self, state):
        batch = state.batch
        if batch is None:
            return
        active = batch["active"]
        if active is None:
            return

        def _cancel():
            active[1].cancel("control execution revoked")

        game_thread.run_on_sim_thread_sync(
            _cancel, generation=state.generation,
        )

    def _revoke(self, state, error):
        self._cancel_deferred(state)
        self._abandon_receipts(state)
        state.complete(error=error)

    @staticmethod
    def _abandon_receipts(state):
        for call in state.current["tool_calls"]:
            _TOOL_OWNERS[call["name"]].abandon_receipt(call["id"])

    def stop(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
            states = list(self._active_by_identity.values())
            self._active_by_identity.clear()
            self._completed_by_sim.clear()
        error = http_client.ControlPlaneError(
            "tool settlement coordinator stopped",
            code="LOCAL_SETTLEMENT_CLOSED",
        )
        for state in states:
            self._revoke(state, error)


_SETTLEMENT_COORDINATOR = _SettlementCoordinator()


def submit_response(
        response, request_id, sim_info, generation, control_epoch,
        capture_session_id, capture_sequence,
        completed=None):
    """Validate and hand one current response to its exact settlement owner."""
    if not _is_canonical_uuid(request_id):
        http_client.invalid_response("active request id is invalid")
    if (sim_info is None
            or type(generation) is not int or generation < 0
            or type(control_epoch) is not int or control_epoch < 0
            or not _is_canonical_uuid(capture_session_id)
            or not isinstance(capture_sequence, str)
            or not capture_sequence.isdigit()
            or capture_sequence[0] == "0"):
        http_client.invalid_response(
            "active response has no current capture and control execution"
        )
    current = _validate_response(response, request_id)
    if not current["tool_calls"]:
        # The Sim was asked and answered with nothing. If a window was holding it and the window
        # permits being walked away from, that IS the answer — let it go, so the modal stops
        # holding the clock.
        try:
            dialog_events.release_unanswered(sim_info)
        except Exception:
            # release_unanswered logs its own failure; this guard exists only so a window that
            # cannot be released can never stop the turn from settling.
            pass
        _require_current(
            sim_info,
            generation,
            control_epoch,
            capture_session_id,
            capture_sequence,
            request_id,
        )
        _SETTLEMENT_COORDINATOR.retire_completed(
            sim_context.wire_sim_id(sim_info),
        )
        state = _Settlement(
            current,
            sim_info,
            generation,
            control_epoch,
            capture_session_id,
            capture_sequence,
            completed,
        )
        state.complete(value=current)
        return state
    return _SETTLEMENT_COORDINATOR.submit(
        current,
        sim_info,
        generation,
        control_epoch,
        capture_session_id,
        capture_sequence,
        callback=completed,
    )


def settlement_progress_at(sim_key, request_id):
    """When this request last proved its settlement is still running; None if none is."""
    return _SETTLEMENT_COORDINATOR.progress_at(sim_key, request_id)


def run_response_loop(
        response, request_id, sim_info, generation, control_epoch,
        capture_session_id, capture_sequence):
    """Synchronously await the same coordinator used by autonomous events."""
    return submit_response(
        response,
        request_id,
        sim_info=sim_info,
        generation=generation,
        control_epoch=control_epoch,
        capture_session_id=capture_session_id,
        capture_sequence=capture_sequence,
    ).wait()


def clear_runtime_state():
    """Revoke every zone-owned settlement and install a fresh coordinator."""
    global _SETTLEMENT_COORDINATOR
    old = _SETTLEMENT_COORDINATOR
    _SETTLEMENT_COORDINATOR = _SettlementCoordinator()
    old.stop()
