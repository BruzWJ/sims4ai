# Python 3.7 stdlib only.
"""The single queued, user-intent execution boundary for body actions."""

import threading

from . import dispatch_coordinator, game_thread

_OPERATION_KEY = "_sims4ai_operation"
_CAPABILITY_INTERACTION = None
_CAPABILITY_INITIALIZED = False


class DeferredResult:
    """One exact synthetic operation result, settled by its queued interaction."""

    def __init__(self, zone_generation):
        self.zone_generation = zone_generation
        self._lock = threading.Lock()
        self._value = None
        self._cancel = None

    def settle(self, value):
        if (not isinstance(value, dict)
                or value.get("status") not in (
                    "acted", "failed", "gone", "unavailable",
                )):
            value = result("failed", "capability returned an invalid result")
        else:
            value = result(value["status"], value.get("error"))
        with self._lock:
            if self._value is not None:
                return False
            self._value = value
        return True

    def bind_cancel(self, cancel):
        """Bind the exact queued interaction before this result is handed off."""
        with self._lock:
            if self._value is not None or self._cancel is not None:
                return False
            self._cancel = cancel
        return True

    def poll(self):
        """Return the authoritative result if settled; never wait for it."""
        if game_thread.generation() != self.zone_generation:
            self.settle(result("unavailable", "zone generation ended"))
        with self._lock:
            return None if self._value is None else dict(self._value)

    def cancel(self, message):
        """Revoke an operation that has not crossed its queued interaction boundary."""
        with self._lock:
            if self._value is not None:
                return False
            cancel = self._cancel
        if not callable(cancel) or not cancel():
            return False
        return self.settle(result("unavailable", message))


class _CapabilityPayload:
    def __init__(self, operation, completion):
        self.operation = operation
        self.completion = completion


def note_reason(reasons, reason):
    """Record one reason for a partial answer, once. Owners share this so a repeated cause reads
    once in health rather than once per attempt."""
    if reason not in reasons:
        reasons.append(reason)


def result(status, error=None):
    """The one owner-result envelope: a status, and a truncated reason only when there is one."""
    envelope = {"status": status}
    if error is not None:
        envelope["error"] = str(error)[:200]
    return envelope


def interaction_context(sim, preempt, pick=None, group_id=None):
    """Build the exact context shared by discovery tests and queued execution."""
    try:
        from interactions.context import InteractionContext, QueueInsertStrategy
        from interactions.priority import Priority

        kwargs = {
            "insert_strategy": QueueInsertStrategy.NEXT,
            "run_priority": Priority.High,
        }
        if pick is not None:
            kwargs["pick"] = pick
        if group_id is not None:
            kwargs["group_id"] = group_id
        return InteractionContext(
            sim,
            InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT,
            Priority.Critical if preempt else Priority.High,
            **kwargs
        )
    except Exception:
        return None


def _exact_test(sim, affordance, target, context, parameters):
    try:
        return bool(sim.test_super_affordance(
            affordance, target, context, **parameters
        ))
    except Exception:
        return False


def _capability_interaction():
    """Create the script-only affordance once for this Python runtime."""
    global _CAPABILITY_INITIALIZED, _CAPABILITY_INTERACTION
    if _CAPABILITY_INITIALIZED:
        return _CAPABILITY_INTERACTION
    _CAPABILITY_INITIALIZED = True
    try:
        from interactions.base.super_interaction import SuperInteraction
        from interactions.base.tuningless_interaction import (
            create_tuningless_superinteraction,
        )
        from sims4.tuning.instances import lock_instance_tunables

        class QueuedCapabilityInteraction(SuperInteraction):
            """Invisible queue element that owns one already-authorized capability mutation."""

            def _clear_operation(self):
                try:
                    return self.interaction_parameters.pop(_OPERATION_KEY, None)
                except Exception:
                    return None

            def _run_interaction_gen(self, _timeline):
                payload = self._clear_operation()
                if not isinstance(payload, _CapabilityPayload):
                    return False
                try:
                    outcome = payload.operation()
                except Exception as exc:
                    outcome = result("failed", exc)
                payload.completion.settle(outcome)
                return (
                    isinstance(outcome, dict)
                    and outcome.get("status") == "acted"
                )
                # NOT dead code: the unreachable yield is what makes this a GENERATOR, which is
                # the engine's contract for _run_interaction_gen — EA iterates it on the timeline.
                if False:
                    yield None

            def _exited_pipeline(self, *args, **kwargs):
                payload = self._clear_operation()
                if isinstance(payload, _CapabilityPayload):
                    payload.completion.settle(
                        result("failed", "capability exited before execution")
                    )
                return super()._exited_pipeline(*args, **kwargs)

        create_tuningless_superinteraction(QueuedCapabilityInteraction)
        lock_instance_tunables(
            QueuedCapabilityInteraction,
            allow_user_directed=True,
            allow_autonomous=False,
            visible=False,
            _cancelable_by_user=True,
            _must_run=False,
        )
        _CAPABILITY_INTERACTION = QueuedCapabilityInteraction
    except Exception:
        _CAPABILITY_INTERACTION = None
    return _CAPABILITY_INTERACTION


def capability_viable(sim, context):
    """Test the exact queued capability envelope before its owner advertises an action."""
    affordance = _capability_interaction()
    if affordance is None or context is None:
        return False
    completion = DeferredResult(game_thread.generation())
    return _exact_test(
        sim,
        affordance,
        None,
        context,
        {_OPERATION_KEY: _CapabilityPayload(lambda: result("acted"), completion)},
    )


def _pushed_interaction(pushed):
    """The interaction EA queued for a push, off the one enqueue result both paths get.

    `aop.test_and_execute(context)` — which `Sim.push_super_affordance` also returns — yields an
    `EnqueueResult(test_result, execute_result)`. Per the shipped `event_testing.results`, that
    class exposes an `interaction` PROPERTY delegating to `execute_result.interaction`, so the
    accessor and the nested field are two paths to ONE value. Reading the accessor is the engine's
    own idiom; `execute_result` stays purely the success flag the callers gate on before this runs.
    getattr's default also absorbs the AttributeError the property raises when nothing was queued,
    so an unresolvable push degrades to None instead of raising on the sim thread.
    """
    return getattr(pushed, "interaction", None)


def _observe_finish(interaction, finished):
    """Attach one self-removing observer to the interaction a push queued."""
    try:
        register = getattr(interaction, "register_on_finishing_callback", None)
        unregister = getattr(interaction, "unregister_on_finishing_callback", None)
        if interaction is None or not callable(register) or not callable(unregister):
            return False
        invoked = [False]

        def _on_finish(_finished):
            if invoked[0]:
                return
            invoked[0] = True
            try:
                unregister(_on_finish)
            except Exception:
                pass
            finished(interaction)

        register(_on_finish)
        return True
    except Exception:
        return False


def _observe_native_finish(interaction, dispatch_id, zone_generation):
    """Report one native interaction's authoritative finishing state."""
    try:
        from interactions.interaction_finisher import FinishingType
    except Exception:
        return False

    def _finished(finished_interaction):
        natural = getattr(
            finished_interaction, "finishing_type", None
        ) == FinishingType.NATURAL

        def _report():
            if natural:
                dispatch_coordinator.finished(dispatch_id)
            else:
                dispatch_coordinator.interrupted(dispatch_id)

        game_thread.submit(_report, generation=zone_generation)

    return _observe_finish(interaction, _finished)


def _kill(interaction):
    if interaction is None:
        return False
    try:
        killed = interaction.kill()
    except Exception:
        return False
    return (
        bool(killed)
        or bool(getattr(interaction, "has_been_killed", False))
        or bool(getattr(interaction, "is_finishing", False))
    )


def _disarm_capability(interaction):
    """Remove the private payload before killing a capability queue element."""
    if interaction is None:
        return False
    try:
        removed = (
            interaction.interaction_parameters.pop(_OPERATION_KEY, None)
            is not None
        )
    except Exception:
        removed = False
    killed = _kill(interaction)
    return removed or killed


def push_exact_aop(
        sim_info, sim, aop, dispatch_id, label, preempt,
        generation, control_epoch, execute_current, pick=None, group_id=None):
    """Execute one retained game-authored AOP without reconstructing its bindings."""
    context = interaction_context(
        sim, preempt, pick=pick, group_id=group_id,
    )
    if context is None:
        return result("unavailable")

    if game_thread.generation() != generation:
        return result("unavailable")
    if not dispatch_coordinator.register(
            dispatch_id, sim_info, label, generation, control_epoch):
        return result("failed", "dispatch is already registered")
    try:
        pushed = execute_current(
            lambda: aop.test_and_execute(context)
        )
    except Exception:
        dispatch_coordinator.abandon(dispatch_id)
        raise
    if not getattr(pushed, "test_result", False):
        dispatch_coordinator.abandon(dispatch_id)
        return result("gone")
    if not getattr(pushed, "execute_result", False):
        dispatch_coordinator.abandon(dispatch_id)
        return result("failed")
    interaction = _pushed_interaction(pushed)
    if not _observe_native_finish(interaction, dispatch_id, generation):
        dispatch_coordinator.abandon(dispatch_id)
        if not _kill(interaction):
            return result(
                "failed",
                "unobserved queued interaction could not be removed",
            )
        return result("failed", "queued interaction has no completion boundary")
    return result("acted")


def push_capability(sim, operation, preempt, execute_current):
    """Queue one synthetic capability; the supplied operation cannot run during dispatch."""
    affordance = _capability_interaction()
    if (affordance is None or not callable(operation)
            or not callable(execute_current)):
        return result("unavailable")
    zone_generation = game_thread.generation()
    if zone_generation is None:
        return result("unavailable")
    completion = DeferredResult(zone_generation)
    context = interaction_context(sim, preempt)
    if context is None:
        return result("unavailable")
    def _authorized_operation():
        try:
            return execute_current(operation)
        except Exception as exc:
            if getattr(exc, "code", None) == "CONTROL_REVOKED":
                return result("unavailable", "control execution revoked")
            raise

    parameters = {
        _OPERATION_KEY: _CapabilityPayload(
            _authorized_operation,
            completion,
        ),
    }
    if not _exact_test(sim, affordance, None, context, parameters):
        return result("gone")
    pushed = execute_current(
        lambda: sim.push_super_affordance(
            affordance, None, context, **parameters
        )
    )
    if not getattr(pushed, "test_result", False):
        return result("gone")
    if not getattr(pushed, "execute_result", False):
        return result("failed")
    interaction = _pushed_interaction(pushed)
    if not completion.bind_cancel(lambda: _disarm_capability(interaction)):
        if not _disarm_capability(interaction):
            return result(
                "failed",
                "unbound capability interaction could not be removed",
            )
        return result("failed", "capability completion could not be bound")
    if not _observe_finish(
            interaction,
            lambda _interaction: completion.settle(
                result("failed", "capability finished without an operation result")
            )):
        if not _disarm_capability(interaction):
            return result(
                "failed",
                "unobserved capability interaction could not be removed",
            )
        return result(
            "failed",
            "capability interaction has no completion boundary",
        )
    return completion
