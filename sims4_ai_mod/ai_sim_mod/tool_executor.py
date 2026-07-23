"""Validate and settle control-plane tool calls against the live game."""

import threading
import uuid

from . import (
    aspiration_tool,
    available_actions,
    capture,
    decision_snapshot,
    driven,
    game_thread,
    http_client,
    queued_actions,
    sim_context,
)

_RESPONSE_KEYS = {"request_id", "reply", "provider", "tool_calls", "decision"}
_DECISIONS = {
    "no_sim", "noop", "off_lot", "deduped", "act", "loop_capped", "error", "busy",
}
_TOOL_OWNERS = {
    owner.TOOL_NAME: owner
    for owner in (available_actions, aspiration_tool)
}
_SETTLEMENT_POLL_S = 0.1


def _invalid_response(message):
    raise http_client.ControlPlaneError(message, code="INVALID_RESPONSE")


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
        _invalid_response("server returned an unknown tool name")
    if not owner.valid_args(args):
        _invalid_response("server returned invalid %s arguments" % name)


def _validate_tool_call(call):
    if not isinstance(call, dict) or set(call) != {"id", "name", "args"}:
        _invalid_response("server returned an invalid tool dispatch")
    if not _is_canonical_uuid(call["id"]):
        _invalid_response("server returned a non-UUID dispatch id")
    if not isinstance(call["name"], str):
        _invalid_response("server returned an invalid tool name")
    _validate_tool_args(call["name"], call["args"])
    return call


def _validate_tool_calls(calls):
    if not isinstance(calls, list):
        _invalid_response("server returned invalid tool calls")
    dispatch_ids = set()
    owner_counts = {}
    body_calls = 0
    for raw_call in calls:
        call = _validate_tool_call(raw_call)
        if call["id"] in dispatch_ids:
            _invalid_response("server returned a duplicate dispatch id")
        dispatch_ids.add(call["id"])
        owner = _TOOL_OWNERS[call["name"]]
        owner_counts[owner] = owner_counts.get(owner, 0) + 1
        if owner.IS_BODY:
            body_calls += 1
        elif body_calls:
            _invalid_response("server returned a non-body tool after the body tool")
    if body_calls > 1:
        _invalid_response("server returned more than one body tool call")
    for owner, count in owner_counts.items():
        if count > owner.MAX_CALLS:
            _invalid_response("server returned more than one %s tool call" % owner.TOOL_NAME)
    return calls


def _validate_response(response, request_id):
    if not isinstance(response, dict) or set(response) != _RESPONSE_KEYS:
        _invalid_response("server returned an invalid response envelope")
    if (response["request_id"] != request_id
            or not isinstance(response["reply"], str)
            or not _is_exact_text(response["provider"])
            or response["decision"] not in _DECISIONS):
        _invalid_response("server returned invalid response fields or request identity")
    calls = _validate_tool_calls(response["tool_calls"])
    body = next((call for call in calls if _TOOL_OWNERS[call["name"]].IS_BODY), None)
    expected = None if body is None else "act"
    if ((expected is not None and response["decision"] != expected)
            or (expected is None and response["decision"] == "act")):
        _invalid_response("server decision does not match its body tool call")
    return response


def _start_validated_batch(
        calls, sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id):
    """Execute once on the Sim thread and return its possibly-pending exact results."""
    sim_key = sim_context.wire_sim_id(sim_info)

    def _execute_current(operation):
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

    def _execute_batch():
        prepared = {}
        for call in calls:
            try:
                _require_current(
                    sim_info, generation, control_epoch, capture_session_id,
                    capture_sequence, request_id,
                )
                prepared[call["id"]] = _TOOL_OWNERS[call["name"]].prepare(
                    sim_info, call["args"]
                )
            except Exception as e:
                prepared[call["id"]] = e

        results = {}
        has_body_call = False
        body_deferred = False
        for call in calls:
            dispatch_id = call["id"]
            try:
                resolver = prepared[dispatch_id]
                if isinstance(resolver, Exception):
                    raise resolver
                owner = _TOOL_OWNERS[call["name"]]
                _require_current(
                    sim_info, generation, control_epoch, capture_session_id,
                    capture_sequence, request_id,
                )
                native = owner.execute(
                    sim_info,
                    resolver,
                    dispatch_id,
                    call["args"],
                    generation,
                    control_epoch,
                    _execute_current,
                )
                if isinstance(native, queued_actions.DeferredResult):
                    results[dispatch_id] = native
                    if owner.IS_BODY:
                        body_deferred = True
                else:
                    results[dispatch_id] = dict(native)
            except http_client.ControlPlaneError as e:
                if e.code == "CONTROL_REVOKED":
                    raise
                results[dispatch_id] = {"status": "failed", "error": str(e)[:200]}
            except Exception as e:
                results[dispatch_id] = {"status": "failed", "error": str(e)[:200]}
            if _TOOL_OWNERS[call["name"]].IS_BODY:
                has_body_call = True

        idle_state = None
        if has_body_call and not body_deferred:
            body_dispatch_id = next(
                call["id"] for call in calls
                if _TOOL_OWNERS[call["name"]].IS_BODY
            )
            try:
                if sim_info is not None and sim_context.queue_state(sim_info)["is_idle"]:
                    idle_state = decision_snapshot.capture(
                        sim_info,
                        fresh=True,
                        continuation_id=body_dispatch_id,
                    )
            except Exception:
                idle_state = None
            finally:
                available_actions.discard_continuation(
                    sim_info,
                    body_dispatch_id,
                )
        return {
            "results": results,
            "idle_state": idle_state,
            "body_deferred": body_deferred,
        }

    def _run():
        return _execute_current(_execute_batch)

    ok, results = game_thread.run_on_sim_thread_sync(
        _run, timeout=8.0, generation=generation
    )
    if ok:
        return results
    if (isinstance(results, http_client.ControlPlaneError)
            and results.code == "CONTROL_REVOKED"):
        raise results
    return {
        "results": {
            call["id"]: {"status": "failed", "error": str(results)[:200]}
            for call in calls
        },
        "idle_state": None,
        "body_deferred": False,
    }


def _poll_validated_batch(
        batch, sim_info, generation, control_epoch, capture_session_id,
        capture_sequence, request_id):
    """Advance one authoritative batch without waiting on a capability or queue drain."""
    _require_execution_current(
        sim_info,
        generation,
        control_epoch,
        capture_session_id,
    )
    pending = [
        result for result in batch["results"].values()
        if isinstance(result, queued_actions.DeferredResult)
    ]
    if not capture.is_current_request(
            sim_context.wire_sim_id(sim_info),
            generation,
            capture_session_id,
            capture_sequence,
            request_id):
        def _cancel():
            for result in pending:
                result.cancel("control execution revoked")

        if pending:
            game_thread.run_on_sim_thread_sync(
                _cancel, timeout=8.0, generation=generation,
            )
        batch["body_deferred"] = False

    unresolved = False
    for dispatch_id, result in tuple(batch["results"].items()):
        if not isinstance(result, queued_actions.DeferredResult):
            continue
        settled = result.poll()
        if settled is None:
            unresolved = True
        else:
            batch["results"][dispatch_id] = settled
    if unresolved:
        return False

    if not batch["body_deferred"]:
        return True
    if ((generation is not None and game_thread.generation() != generation)
            or not driven.is_current(sim_info, control_epoch)):
        return True
    ok, captured = game_thread.run_on_sim_thread_sync(
        lambda: (
            decision_snapshot.capture(sim_info, fresh=True)
            if sim_context.queue_state(sim_info)["is_idle"]
            else None
        ),
        timeout=8.0,
        generation=generation,
    )
    if not ok:
        return True
    if captured is None:
        return False
    batch["idle_state"] = captured
    return True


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
                _invalid_response(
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
        self._retire_completed(state.sim_key, except_identity=state.identity)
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
                _invalid_response(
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
                "results": state.batch["results"],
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

    def _retire_completed(self, sim_key, except_identity=None):
        with self._lock:
            completed = self._completed_by_sim.get(sim_key)
            if (
                    completed is not None
                    and completed.identity != except_identity):
                del self._completed_by_sim[sim_key]

    def retire_completed(self, sim_key):
        self._retire_completed(sim_key)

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
        pending = [
            result for result in batch["results"].values()
            if isinstance(result, queued_actions.DeferredResult)
        ]
        if not pending:
            return

        def _cancel():
            for result in pending:
                result.cancel("control execution revoked")

        game_thread.run_on_sim_thread_sync(
            _cancel, timeout=8.0, generation=state.generation,
        )

    def _revoke(self, state, error):
        self._cancel_deferred(state)
        self._abandon_receipts(state)
        state.complete(error=error)

    @staticmethod
    def _abandon_receipts(state):
        for call in state.current["tool_calls"]:
            abandon = getattr(
                _TOOL_OWNERS[call["name"]], "abandon_receipt", None,
            )
            if callable(abandon):
                abandon(call["id"])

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
        _invalid_response("active request id is invalid")
    if (sim_info is None
            or type(generation) is not int or generation < 0
            or type(control_epoch) is not int or control_epoch < 0
            or not _is_canonical_uuid(capture_session_id)
            or not isinstance(capture_sequence, str)
            or not capture_sequence.isdigit()
            or capture_sequence[0] == "0"):
        _invalid_response(
            "active response has no current capture and control execution"
        )
    current = _validate_response(response, request_id)
    if not current["tool_calls"]:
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
