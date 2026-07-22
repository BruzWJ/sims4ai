"""Exactly one fresh-menu delivery across result ACK and finishing-callback races."""

from ai_sim_mod import dispatch_coordinator as coordinator


class _Queue:
    running = None

    def __init__(self, size=0):
        self.size = size

    def __len__(self):
        return self.size


class _Info:
    sim_id = 7

    def __init__(self, queue=None):
        self._sim = type("Sim", (), {"queue": queue or _Queue()})()

    def get_sim_instance(self):
        return self._sim


def _capture(monkeypatch, generation=4):
    emitted = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: generation)
    monkeypatch.setattr(
        coordinator.game_thread, "submit", lambda job, generation=None: job() or True,
    )
    from ai_sim_mod import event_hooks
    monkeypatch.setattr(
        event_hooks,
        "emit_queue_idle",
        lambda sim_info=None, caused_by=None, caused_by_label=None:
            emitted.append((sim_info, caused_by, caused_by_label)) or True,
    )
    return emitted


def _capture_timers(monkeypatch):
    timers = []

    class FakeTimer:
        def __init__(self, interval, callback, args=()):
            self.interval = interval
            self.callback = callback
            self.args = args
            self.daemon = False
            self.cancelled = False

        def start(self):
            timers.append(self)

        def cancel(self):
            self.cancelled = True

        def fire(self):
            if not self.cancelled:
                self.callback(*self.args)

    monkeypatch.setattr(coordinator.threading, "Timer", FakeTimer)
    return timers


def setup_function():
    coordinator.reset_for_test()


def teardown_function():
    coordinator.reset_for_test()


def test_finish_before_ack_is_suppressed_when_result_contains_immediate_menu(monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    assert coordinator.register("00000000-0000-4000-8000-000000000101", info, "Cook", 4) is True

    coordinator.finished("00000000-0000-4000-8000-000000000101")
    assert emitted == []
    coordinator.acknowledge("00000000-0000-4000-8000-000000000101", has_menu=True)
    coordinator.finished("00000000-0000-4000-8000-000000000101")

    assert emitted == []


def test_finish_during_post_waits_for_busy_ack_then_wakes_once(monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    coordinator.register("00000000-0000-4000-8000-000000000102", info, "Cook", 4)

    coordinator.finished("00000000-0000-4000-8000-000000000102")
    assert emitted == []
    coordinator.acknowledge("00000000-0000-4000-8000-000000000102", has_menu=False)
    coordinator.acknowledge("00000000-0000-4000-8000-000000000102", has_menu=False)
    coordinator.finished("00000000-0000-4000-8000-000000000102")

    assert emitted == [(info, "00000000-0000-4000-8000-000000000102", "Cook")]


def test_busy_ack_before_finish_wakes_only_when_finish_arrives(monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    coordinator.register("00000000-0000-4000-8000-000000000103", info, "Shower", 4)

    coordinator.acknowledge("00000000-0000-4000-8000-000000000103", has_menu=False)
    assert emitted == []
    coordinator.finished("00000000-0000-4000-8000-000000000103")

    assert emitted == [(info, "00000000-0000-4000-8000-000000000103", "Shower")]


def test_mismatched_receipt_does_not_release_deferred_finish(monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    results = {"00000000-0000-4000-8000-000000000105": {"status": "acted"}}
    coordinator.register("00000000-0000-4000-8000-000000000105", info, "Eat", 4)
    coordinator.finished("00000000-0000-4000-8000-000000000105")

    receipt = {
        "receipt_id": "10000000-0000-4000-8000-000000000105",
        "request_id": "00000000-0000-4000-8000-000000000406",
        "result_fingerprint": coordinator.result_fingerprint(results),
        "dispatch_ids": ["00000000-0000-4000-8000-000000000105"],
    }
    assert coordinator.acknowledge_receipt("00000000-0000-4000-8000-000000000405", receipt, results) is False
    receipt["request_id"] = "00000000-0000-4000-8000-000000000405"
    receipt["result_fingerprint"] = "a" * 64
    assert coordinator.acknowledge_receipt("00000000-0000-4000-8000-000000000405", receipt, results) is False
    assert emitted == []

    receipt["result_fingerprint"] = coordinator.result_fingerprint(results)
    assert coordinator.acknowledge_receipt("00000000-0000-4000-8000-000000000405", receipt, results) is True
    assert emitted == [(info, "00000000-0000-4000-8000-000000000105", "Eat")]


def test_result_fingerprint_matches_the_control_plane_canonical_json():
    results = {
        "00000000-0000-4000-8000-000000000105": {
            "status": "acted",
            "ordinal": 1,
            "nested": {"z": False, "a": [None, 1, 0.000001, 1e21]},
        },
    }
    assert coordinator.result_fingerprint(results) == (
        "53cd6153edaf3bd8f3a333d4cf37e2357752e223f3a98165f8c6b827dd4302fe"
    )


def test_stale_zone_closes_without_waking(monkeypatch):
    state = {"generation": 4}
    emitted = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: state["generation"])
    from ai_sim_mod import event_hooks
    monkeypatch.setattr(event_hooks, "emit_queue_idle", lambda **_kwargs: emitted.append(True))
    coordinator.register("00000000-0000-4000-8000-000000000104", _Info(), "Travel", 4)

    state["generation"] = 5
    coordinator.finished("00000000-0000-4000-8000-000000000104")
    coordinator.acknowledge("00000000-0000-4000-8000-000000000104", has_menu=False)

    assert emitted == []


def test_duplicate_registration_is_rejected_without_overwriting_original_state(monkeypatch):
    emitted = _capture(monkeypatch)
    original = _Info()
    replacement = _Info()

    assert coordinator.register("00000000-0000-4000-8000-000000000110", original, "Original", 4) is True
    assert coordinator.register("00000000-0000-4000-8000-000000000110", replacement, "Replacement", 4) is False
    assert coordinator.finished("00000000-0000-4000-8000-000000000110") is True
    assert coordinator.acknowledge("00000000-0000-4000-8000-000000000110", has_menu=False) is True

    assert emitted == [(original, "00000000-0000-4000-8000-000000000110", "Original")]


def test_interrupted_action_never_emits_completion_and_is_removed_after_ack(monkeypatch):
    emitted = _capture(monkeypatch)
    info = _Info()
    assert coordinator.register("00000000-0000-4000-8000-000000000111", info, "Cook", 4) is True

    assert coordinator.interrupted("00000000-0000-4000-8000-000000000111") is True
    assert coordinator.finished("00000000-0000-4000-8000-000000000111") is False
    assert coordinator.acknowledge("00000000-0000-4000-8000-000000000111", has_menu=False) is True

    assert emitted == []
    assert coordinator.register("00000000-0000-4000-8000-000000000111", info, "Cook again", 4) is True


def test_delayed_successor_queue_drain_is_observed_before_emitting(monkeypatch):
    queue = _Queue(size=1)
    info = _Info(queue)
    emitted = _capture(monkeypatch)
    timers = _capture_timers(monkeypatch)
    coordinator.register("00000000-0000-4000-8000-000000000112", info, "Eat", 4)

    coordinator.finished("00000000-0000-4000-8000-000000000112")
    coordinator.acknowledge("00000000-0000-4000-8000-000000000112", has_menu=False)
    assert emitted == []
    assert len(timers) == 1
    assert timers[0].daemon is True

    queue.size = 0
    timers[0].fire()

    assert emitted == [(info, "00000000-0000-4000-8000-000000000112", "Eat")]


def test_failed_event_scheduling_retries_and_removes_only_after_success(monkeypatch):
    attempts = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: 4)
    monkeypatch.setattr(
        coordinator.game_thread, "submit", lambda job, generation=None: job() or True,
    )
    timers = _capture_timers(monkeypatch)
    from ai_sim_mod import event_hooks
    monkeypatch.setattr(
        event_hooks,
        "emit_queue_idle",
        lambda **_kwargs: attempts.append(dict(_kwargs)) or len(attempts) > 1,
    )
    info = _Info()
    coordinator.register("00000000-0000-4000-8000-000000000113", info, "Shower", 4)

    coordinator.finished("00000000-0000-4000-8000-000000000113")
    coordinator.acknowledge("00000000-0000-4000-8000-000000000113", has_menu=False)
    assert len(attempts) == 1
    assert len(timers) == 1

    timers[0].fire()

    assert len(attempts) == 2
    assert coordinator.register("00000000-0000-4000-8000-000000000113", info, "Shower again", 4) is True


def test_failed_sim_thread_submission_is_retried_through_a_timer(monkeypatch):
    submitted = []
    emitted = []
    monkeypatch.setattr(coordinator.game_thread, "generation", lambda: 4)

    def submit(job, generation=None):
        submitted.append(generation)
        if len(submitted) == 1:
            return False
        job()
        return True

    monkeypatch.setattr(coordinator.game_thread, "submit", submit)
    timers = _capture_timers(monkeypatch)
    from ai_sim_mod import event_hooks
    monkeypatch.setattr(
        event_hooks, "emit_queue_idle", lambda **kwargs: emitted.append(kwargs) or True,
    )
    coordinator.register("00000000-0000-4000-8000-000000000114", _Info(), "Nap", 4)

    coordinator.finished("00000000-0000-4000-8000-000000000114")
    coordinator.acknowledge("00000000-0000-4000-8000-000000000114", has_menu=False)
    assert submitted == [4]
    assert len(timers) == 1
    assert emitted == []

    timers[0].fire()

    assert submitted == [4, 4]
    assert len(emitted) == 1


def test_teardown_cancels_delayed_observer_and_fences_its_callback(monkeypatch):
    queue = _Queue(size=1)
    emitted = _capture(monkeypatch)
    timers = _capture_timers(monkeypatch)
    coordinator.register("00000000-0000-4000-8000-000000000115", _Info(queue), "Travel", 4)
    coordinator.finished("00000000-0000-4000-8000-000000000115")
    coordinator.acknowledge("00000000-0000-4000-8000-000000000115", has_menu=False)
    assert len(timers) == 1

    coordinator.clear(zone_generation=4)
    queue.size = 0
    timers[0].fire()

    assert timers[0].cancelled is True
    assert emitted == []
