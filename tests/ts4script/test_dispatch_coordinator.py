"""Exactly one fresh-menu delivery across result ACK and finishing-callback races."""

import pytest
from ai_sim_mod import dispatch_coordinator as coordinator

_CONTROL_EPOCH = 7


def _dispatch_id(suffix):
    return f"00000000-0000-4000-8000-{suffix:012d}"


class _Queue:
    running = None

    def __init__(self, size=0):
        self.size = size

    def __len__(self):
        return self.size


class _Info:
    def __init__(self, queue=None, sim_id=7):
        self.sim_id = sim_id
        self._sim = type("Sim", (), {"queue": queue or _Queue()})()

    def get_sim_instance(self):
        return self._sim


def _capture(monkeypatch, generation=4):
    emitted = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: generation)
    monkeypatch.setattr(
        coordinator.threading, "Timer",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("timer thread created")),
    )
    from ai_sim_mod import event_hooks
    monkeypatch.setattr(
        event_hooks,
        "emit_queue_idle",
        lambda sim_info=None, caused_by=None, caused_by_label=None, delivered=None:
            emitted.append((sim_info, caused_by, caused_by_label))
            or delivered(True) or True,
    )
    return emitted


def _tick(generation=4):
    coordinator.poll_on_sim_thread(generation)


def _ready(dispatch_id, info=None, label="Act"):
    info = info or _Info()
    assert coordinator.register(dispatch_id, info, label, 4, _CONTROL_EPOCH)
    assert coordinator.finished(dispatch_id)
    assert coordinator.acknowledge(dispatch_id, has_idle_state=False)
    return info


def setup_function():
    coordinator.clear()


def teardown_function():
    coordinator.clear()


@pytest.fixture(autouse=True)
def _current_epoch(monkeypatch):
    monkeypatch.setattr(
        coordinator.driven, "is_current",
        lambda _sim_info, control_epoch: control_epoch == _CONTROL_EPOCH,
    )


def test_finish_before_ack_is_suppressed_when_result_contains_immediate_menu(monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    dispatch_id = _dispatch_id(101)
    assert coordinator.register(
        dispatch_id, info, "Cook", 4, _CONTROL_EPOCH,
    ) is True

    coordinator.finished(dispatch_id)
    _tick()
    assert emitted == []
    coordinator.acknowledge(dispatch_id, has_idle_state=True)
    coordinator.finished(dispatch_id)

    assert emitted == []


def test_earlier_unacknowledged_dispatch_blocks_a_ready_same_sim_successor(
        monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    cook_id, read_id = _dispatch_id(102), _dispatch_id(116)
    coordinator.register(cook_id, info, "Cook", 4, _CONTROL_EPOCH)
    coordinator.register(read_id, info, "Read", 4, _CONTROL_EPOCH)

    coordinator.finished(cook_id)
    coordinator.acknowledge(read_id, has_idle_state=False)
    coordinator.finished(read_id)
    _ready(_dispatch_id(119), _Info(sim_id=8), "Write")
    _tick()
    assert [(item[0].sim_id, item[2]) for item in emitted] == [(8, "Write")]
    coordinator.acknowledge(cook_id, has_idle_state=False)
    coordinator.acknowledge(cook_id, has_idle_state=False)
    coordinator.finished(cook_id)
    _tick()

    assert [item[2] for item in emitted] == ["Write", "Cook"]
    _tick()
    assert [item[2] for item in emitted] == ["Write", "Cook", "Read"]

def test_stale_zone_closes_without_waking(monkeypatch):
    state = {"generation": 4}
    emitted = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: state["generation"])
    from ai_sim_mod import event_hooks
    monkeypatch.setattr(event_hooks, "emit_queue_idle", lambda **_kwargs: emitted.append(True))
    dispatch_id = _dispatch_id(104)
    coordinator.register(dispatch_id, _Info(), "Travel", 4, _CONTROL_EPOCH)

    state["generation"] = 5
    coordinator.finished(dispatch_id)
    coordinator.acknowledge(dispatch_id, has_idle_state=False)

    assert emitted == []


def test_old_epoch_completion_cannot_emit_current_epoch_idle(monkeypatch):
    emitted = _capture(monkeypatch)
    epoch = {"current": _CONTROL_EPOCH}
    monkeypatch.setattr(
        coordinator.driven, "is_current",
        lambda _info, control_epoch: control_epoch == epoch["current"],
    )
    dispatch_id = _dispatch_id(105)
    assert coordinator.register(
        dispatch_id, _Info(), "Travel", 4, _CONTROL_EPOCH,
    )
    assert coordinator.acknowledge(dispatch_id, has_idle_state=False)

    epoch["current"] += 1

    assert coordinator.finished(dispatch_id) is False
    _tick()
    assert emitted == []


def test_duplicate_registration_is_rejected_without_overwriting_original_state(monkeypatch):
    emitted = _capture(monkeypatch)
    original = _Info()
    replacement = _Info()
    dispatch_id = _dispatch_id(110)

    assert coordinator.register(
        dispatch_id, original, "Original", 4, _CONTROL_EPOCH,
    ) is True
    assert coordinator.register(
        dispatch_id, replacement, "Replacement", 4, _CONTROL_EPOCH,
    ) is False
    assert coordinator.finished(dispatch_id) is True
    assert coordinator.acknowledge(dispatch_id, has_idle_state=False) is True
    _tick()

    assert emitted == [(original, dispatch_id, "Original")]


def test_interrupted_action_never_emits_completion_and_is_removed_after_ack(monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    dispatch_id = _dispatch_id(111)
    assert coordinator.register(
        dispatch_id, info, "Cook", 4, _CONTROL_EPOCH,
    ) is True

    assert coordinator.interrupted(dispatch_id) is True
    assert coordinator.finished(dispatch_id) is False
    assert coordinator.acknowledge(dispatch_id, has_idle_state=False) is True

    assert emitted == []
    assert coordinator.register(
        dispatch_id, info, "Cook again", 4, _CONTROL_EPOCH,
    ) is True


def test_delayed_successor_queue_drain_is_observed_before_emitting(monkeypatch):
    queue = _Queue(size=1)
    info = _Info(queue)
    emitted = _capture(monkeypatch)
    dispatch_id = _dispatch_id(112)
    _ready(dispatch_id, info, "Eat")
    _tick()
    assert emitted == []

    queue.size = 0
    _tick()

    assert emitted == [(info, dispatch_id, "Eat")]


def test_failed_event_scheduling_retries_and_removes_only_after_success(monkeypatch):
    attempts = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: 4)
    from ai_sim_mod import event_hooks
    def schedule(**kwargs):
        attempts.append(dict(kwargs))
        if len(attempts) == 1:
            return False
        kwargs["delivered"](True)
        return True

    monkeypatch.setattr(event_hooks, "emit_queue_idle", schedule)
    dispatch_id = _dispatch_id(113)
    successor_id = _dispatch_id(121)
    info = _ready(dispatch_id, label="Shower")
    _ready(successor_id, info, label="Dress")
    _tick()
    _tick()
    _tick()

    assert [attempt["caused_by_label"] for attempt in attempts] == [
        "Shower", "Shower", "Dress",
    ]
    assert coordinator.register(
        dispatch_id, info, "Shower again", 4, _CONTROL_EPOCH,
    ) is True


def test_delivery_is_owned_until_callback_and_a_failed_callback_retries(monkeypatch):
    callbacks = []
    labels = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: 4)
    from ai_sim_mod import event_hooks
    monkeypatch.setattr(
        event_hooks,
        "emit_queue_idle",
        lambda **kwargs: (
            labels.append(kwargs["caused_by_label"])
            or callbacks.append(kwargs["delivered"])
            or True
        ),
    )
    dispatch_id = _dispatch_id(118)
    successor_id = _dispatch_id(123)
    info = _ready(dispatch_id, label="Read")
    _ready(successor_id, info, label="Sleep")

    _tick()
    _tick()
    assert len(callbacks) == 1
    assert coordinator.register(
        dispatch_id, info, "Duplicate", 4, _CONTROL_EPOCH,
    ) is False

    callbacks[0](False)
    _tick()
    assert len(callbacks) == 2
    assert labels == ["Read", "Read"]
    callbacks[1](True)
    _tick()
    assert labels == ["Read", "Read", "Sleep"]

    coordinator.clear(zone_generation=4)
    callbacks[2](True)

    assert coordinator.register(
        dispatch_id, info, "Read again", 4, _CONTROL_EPOCH,
    ) is True


def test_teardown_removes_delayed_observer_and_fences_later_ticks(monkeypatch):
    queue = _Queue(size=1)
    emitted = _capture(monkeypatch)
    _ready(_dispatch_id(115), _Info(queue), "Travel")
    _tick()
    assert emitted == []

    coordinator.clear(zone_generation=4)
    queue.size = 0
    _tick()

    assert emitted == []
