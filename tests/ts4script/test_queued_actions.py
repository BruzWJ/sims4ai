from __future__ import annotations

import sys
import types

import pytest
from ai_sim_mod import dispatch_coordinator, http_client, life_actions, queued_actions

from .test_tool_executor import (
    _current_fence,
    _drain,
    _enqueue_result,
    _runtime,
    _sim_info,
    _SimInstance,
)


def _pending_capability(monkeypatch, operation, preempt=False):
    _runtime(monkeypatch)
    sim = _SimInstance([])
    result = queued_actions.push_capability(
        sim, operation, preempt, lambda current: current(),
    )
    assert isinstance(result, queued_actions.DeferredResult)
    return sim, result


@pytest.mark.parametrize((
    "preempt", "outcome",
), [
    (False, {"status": "gone", "error": "reward was spent"}),
    (True, {"status": "acted"}),
])
def test_capability_mutates_only_inside_its_exact_queued_boundary(
        monkeypatch, preempt, outcome):
    mutations = []
    monkeypatch.setattr(
        dispatch_coordinator,
        "register",
        lambda *_args: pytest.fail("synthetic capability entered native dispatch"),
    )
    sim, result = _pending_capability(
        monkeypatch,
        lambda: mutations.append("ran") or outcome,
        preempt=preempt,
    )

    assert result.poll() is None
    assert mutations == []
    interaction = sim.queued[0]
    contexts = sys.modules["interactions.context"]
    priorities = sys.modules["interactions.priority"].Priority

    affordance, target, context, parameters = sim._pushed[0]
    assert affordance is queued_actions._capability_interaction()
    assert target is None
    assert parameters.keys() == {queued_actions._OPERATION_KEY}
    assert sim.test_calls[-1] == (affordance, target, context, parameters)
    assert context.sim is sim
    assert context.source is contexts.InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT
    assert context.priority is (
        priorities.Critical if preempt else priorities.High
    )
    assert context.run_priority is priorities.High
    assert context.insert_strategy is contexts.QueueInsertStrategy.NEXT
    assert interaction.run() is (outcome["status"] == "acted")
    assert mutations == ["ran"]
    assert queued_actions._OPERATION_KEY not in interaction.interaction_parameters
    assert result.poll() == outcome


def test_unobservable_push_is_killed_and_cannot_run_its_operation(monkeypatch):
    _runtime(monkeypatch)

    class UnobservableInteraction:
        def __init__(self, parameters):
            self.interaction_parameters = parameters
            self.killed = False

        def kill(self):
            self.killed = True
            return True

    class UnobservableSim(_SimInstance):
        def push_super_affordance(
                self, _affordance, _target, _context, **parameters):
            self.pushed = UnobservableInteraction(parameters)
            return _enqueue_result(True, self.pushed)

    sim = UnobservableSim([])
    mutations = []

    result = queued_actions.push_capability(
        sim,
        lambda: mutations.append("ran") or {"status": "acted"},
        False,
        lambda current: current(),
    )

    assert result["status"] == "failed"
    assert mutations == []
    assert sim.pushed.killed is True
    assert queued_actions._OPERATION_KEY not in sim.pushed.interaction_parameters


def test_one_resolver_reads_the_queued_interaction_off_the_enqueue_result():
    """Both push paths share this one reader, so no two call sites can disagree again."""
    interaction = object()
    pushed = _enqueue_result(True, interaction)

    # The engine's own accessor and the nested field are two paths to ONE value — which is why
    # the two push paths could disagree for so long without either looking wrong.
    assert pushed.interaction is pushed.execute_result.interaction
    assert queued_actions._pushed_interaction(pushed) is interaction

    # A push that enqueued nothing yields no interaction rather than a stray truthy handle.
    assert queued_actions._pushed_interaction(_enqueue_result(False)) is None
    # An object that cannot answer at all degrades to None instead of raising on the sim thread.
    assert queued_actions._pushed_interaction(types.SimpleNamespace(
        test_result=True, execute_result=True,
    )) is None


def test_the_one_outcome_envelope_bounds_the_reason_it_carries():
    """Every owner's outcome goes out through this envelope, so the bound has to live here.

    An engine exception can stringify into a whole traceback-sized blob; unbounded, that lands in
    the wire result, in the ledger, and back in the next prompt as if it were something the Sim
    could have noticed.
    """
    assert queued_actions.result("acted") == {"status": "acted"}

    bounded = queued_actions.result("failed", error=RuntimeError("x" * 5_000))
    assert bounded["status"] == "failed"
    assert len(bounded["error"]) == 200


def test_capability_push_without_a_resolvable_interaction_is_never_acted(monkeypatch):
    _runtime(monkeypatch)

    class OpaqueSim(_SimInstance):
        def push_super_affordance(self, *_args, **_kwargs):
            return types.SimpleNamespace(test_result=True, execute_result=True)

    mutations = []

    result = queued_actions.push_capability(
        OpaqueSim([]),
        lambda: mutations.append("ran") or {"status": "acted"},
        False,
        lambda current: current(),
    )

    assert result == {
        "status": "failed",
        "error": "unobserved capability interaction could not be removed",
    }
    assert mutations == []


def test_pipeline_exit_clears_an_operation_that_never_ran(monkeypatch):
    sim, result = _pending_capability(
        monkeypatch,
        lambda: {"status": "acted"},
    )
    interaction = sim.queued[0]

    interaction._exited_pipeline()

    assert queued_actions._OPERATION_KEY not in interaction.interaction_parameters
    assert result.poll() == {
        "status": "failed",
        "error": "capability exited before execution",
    }


def test_cancel_is_authoritative_when_disarmed_interaction_kill_raises(monkeypatch):
    mutations = []
    sim, result = _pending_capability(
        monkeypatch,
        lambda: mutations.append("ran") or {"status": "acted"},
    )
    interaction = sim.queued[0]

    def fail_kill():
        raise RuntimeError("already leaving the interaction queue")

    interaction.kill = fail_kill

    assert result.cancel("control epoch ended") is True
    assert queued_actions._OPERATION_KEY not in interaction.interaction_parameters
    assert result.poll() == {
        "status": "unavailable",
        "error": "control epoch ended",
    }
    assert interaction.run() is False
    assert mutations == []


def test_life_operation_reproves_full_execution_at_its_queued_mutation_boundary(
        monkeypatch):
    _runtime(monkeypatch)
    info = _sim_info(_SimInstance([]))
    generation, control_epoch = _current_fence(info)
    mutations = []
    current = [True]

    def execute_current(operation):
        if not current[0]:
            raise http_client.ControlPlaneError(
                "capture superseded", code="CONTROL_REVOKED",
            )
        return operation()

    monkeypatch.setattr(
        life_actions, "_operation",
        lambda *_args: mutations.append(True) or {"status": "acted"},
    )
    result = life_actions.execute(
        info, {"kind": "reward"}, "life-dispatch",
        {"preempt": False}, generation, control_epoch, execute_current,
    )

    current[0] = False
    _drain(info)

    assert mutations == []
    assert result.poll() == {
        "status": "unavailable", "error": "control execution revoked",
    }
