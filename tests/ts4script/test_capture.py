"""Zone capture ownership and per-Sim published-request ordering."""

import threading
import uuid

import pytest
from ai_sim_mod import capture


@pytest.fixture(autouse=True)
def _reset_capture():
    capture.reset_for_test()
    yield
    capture.reset_for_test()


def _publish(sim_id, generation, request_id, admitted=True):
    return capture.publish(
        sim_id,
        generation,
        request_id,
        lambda _identity, _committed: admitted,
    )


def test_capture_opens_only_after_the_exact_household_echo():
    session_id = capture.begin(7)
    request_id = "00000000-0000-4000-8000-000000000101"

    assert str(uuid.UUID(session_id)) == session_id
    assert capture.session_id(7) == session_id
    with pytest.raises(capture.CaptureUnavailableError):
        _publish("1", 7, request_id)
    with pytest.raises(capture.CaptureUnavailableError):
        capture.activate(7, "00000000-0000-4000-8000-000000000001")
    with pytest.raises(ValueError):
        capture.activate(7, session_id.upper())

    capture.activate(7, session_id)
    assert _publish("1", 7, request_id) == {
        "capture_session_id": session_id,
        "capture_sequence": "1",
    }


def test_event_and_chat_publish_one_shared_positive_stream():
    session_id = capture.begin(11)
    capture.activate(11, session_id)

    event = _publish(
        "1", 11, "00000000-0000-4000-8000-000000000111",
    )
    chat = _publish(
        "1", 11, "00000000-0000-4000-8000-000000000112",
    )
    another_event = _publish(
        "2", 11, "00000000-0000-4000-8000-000000000113",
    )

    assert [
        event["capture_sequence"],
        chat["capture_sequence"],
        another_event["capture_sequence"],
    ] == ["1", "2", "3"]
    assert {
        event["capture_session_id"],
        chat["capture_session_id"],
        another_event["capture_session_id"],
    } == {session_id}


def test_rejected_admission_consumes_nothing_and_does_not_supersede():
    session_id = capture.begin(12)
    capture.activate(12, session_id)
    first_request = "00000000-0000-4000-8000-000000000121"
    rejected_request = "00000000-0000-4000-8000-000000000122"
    next_request = "00000000-0000-4000-8000-000000000123"
    first = _publish("1", 12, first_request)

    assert _publish("1", 12, rejected_request, admitted=False) is None
    assert capture.is_current_request(
        "1", 12, session_id, first["capture_sequence"], first_request,
    )
    assert _publish("1", 12, next_request)["capture_sequence"] == "2"


def test_capture_retains_only_current_per_sim_request_identities():
    session_id = capture.begin(14)
    capture.activate(14, session_id)
    request_id = "00000000-0000-4000-8000-000000000141"
    _publish("1", 14, request_id)

    with pytest.raises(ValueError, match="reused"):
        _publish("2", 14, request_id)

    for index in range(1, 1001):
        _publish("1", 14, str(uuid.UUID(int=index)))

    assert len(capture._published_by_sim) == 1
    assert capture._reserved_requests == set()
    rebound = _publish("2", 14, request_id)
    assert capture.is_current_request(
        "2", 14, session_id, rebound["capture_sequence"], request_id)


def test_teardown_invalidates_the_session_and_published_requests():
    session_id = capture.begin(13)
    capture.activate(13, session_id)
    request_id = "00000000-0000-4000-8000-000000000131"
    identity = _publish("1234", 13, request_id)

    assert capture.clear(12) is False
    assert capture.is_current_session(13, session_id)
    assert capture.clear(13) is True
    assert not capture.is_current_session(13, session_id)
    assert not capture.is_current_request(
        "1234", 13, session_id, identity["capture_sequence"], request_id,
    )
    with pytest.raises(capture.CaptureUnavailableError):
        _publish(
            "1234",
            13,
            "00000000-0000-4000-8000-000000000132",
        )


def test_publication_currentness_is_independent_per_sim():
    session_id = capture.begin(17)
    capture.activate(17, session_id)
    older = "00000000-0000-4000-8000-000000000201"
    newer = "00000000-0000-4000-8000-000000000202"
    other = "00000000-0000-4000-8000-000000000203"
    older_identity = _publish("1", 17, older)
    newer_identity = _publish("1", 17, newer)
    other_identity = _publish("2", 17, other)

    assert not capture.is_current_request(
        "1", 17, session_id, older_identity["capture_sequence"], older,
    )
    assert capture.is_current_request(
        "1", 17, session_id, newer_identity["capture_sequence"], newer,
    )
    assert capture.is_current_request(
        "2", 17, session_id, other_identity["capture_sequence"], other,
    )


def test_mutation_linearizes_before_a_newer_request_can_be_published():
    session_id = capture.begin(18)
    capture.activate(18, session_id)
    older = "00000000-0000-4000-8000-000000000211"
    newer = "00000000-0000-4000-8000-000000000212"
    older_identity = _publish("1", 18, older)
    entered = threading.Event()
    release = threading.Event()
    published = threading.Event()
    outcomes = []

    def operation():
        entered.set()
        assert release.wait(1)
        outcomes.append("mutated")
        return "acted"

    mutation = threading.Thread(target=lambda: outcomes.append(
        capture.execute_current(
            "1",
            18,
            session_id,
            older_identity["capture_sequence"],
            older,
            operation,
        )
    ))
    later = threading.Thread(target=lambda: (
        _publish("1", 18, newer),
        published.set(),
    ))
    mutation.start()
    assert entered.wait(1)
    later.start()
    assert not published.wait(0.05)

    release.set()
    mutation.join(1)
    later.join(1)

    assert outcomes == ["mutated", "acted"]
    assert published.is_set()
    assert not capture.is_current_request(
        "1", 18, session_id, older_identity["capture_sequence"], older,
    )


def test_reentrant_publication_observes_the_completed_mutation_then_commits():
    session_id = capture.begin(21)
    capture.activate(21, session_id)
    older = "00000000-0000-4000-8000-000000000501"
    newer = "00000000-0000-4000-8000-000000000502"
    older_identity = _publish("1", 21, older)
    mutated = []
    admitted = []

    def operation():
        capture.publish(
            "1",
            21,
            newer,
            lambda identity, _committed: (
                admitted.append((identity, list(mutated))) or True
            ),
        )
        assert capture.is_current_request(
            "1", 21, session_id, older_identity["capture_sequence"], older,
        )
        mutated.append("finished")

    capture.execute_current(
        "1",
        21,
        session_id,
        older_identity["capture_sequence"],
        older,
        operation,
    )

    assert admitted == [({
        "capture_session_id": session_id,
        "capture_sequence": "2",
    }, ["finished"])]
    assert capture.is_current_request("1", 21, session_id, "2", newer)


def test_admission_reentry_preserves_fifo_and_waits_for_the_outer_commit():
    session_id = capture.begin(22)
    capture.activate(22, session_id)
    outer_request = "00000000-0000-4000-8000-000000000511"
    nested_request = "00000000-0000-4000-8000-000000000512"
    admitted = []

    def admit_outer(identity, committed):
        admitted.append(("outer", identity, committed.is_set()))

        def admit_nested(nested_identity, _nested_committed):
            admitted.append(("nested", nested_identity, committed.is_set()))
            return True

        capture.publish("1", 22, nested_request, admit_nested)
        return True

    outer = capture.publish("1", 22, outer_request, admit_outer)

    assert outer["capture_sequence"] == "1"
    assert admitted == [
        ("outer", {
            "capture_session_id": session_id,
            "capture_sequence": "1",
        }, False),
        ("nested", {
            "capture_session_id": session_id,
            "capture_sequence": "2",
        }, True),
    ]
    assert capture.is_current_request(
        "1", 22, session_id, "2", nested_request,
    )


def test_teardown_releases_an_inflight_admission_without_committing_it():
    session_id = capture.begin(23)
    capture.activate(23, session_id)
    request_id = "00000000-0000-4000-8000-000000000521"
    entered = threading.Event()
    release = threading.Event()
    committed = []
    outcome = []

    def admit(_identity, latch):
        committed.append(latch)
        entered.set()
        assert release.wait(1)
        return True

    worker = threading.Thread(
        target=lambda: outcome.append(
            capture.publish("1", 23, request_id, admit)
        ),
    )
    worker.start()
    assert entered.wait(1)

    with pytest.raises(ValueError, match="reused"):
        _publish("2", 23, request_id)
    assert capture.clear(23)
    assert committed[0].is_set()
    assert capture._reserved_requests == set()
    release.set()
    worker.join(1)

    assert not worker.is_alive()
    assert outcome == [None]
    assert not capture.is_current_request(
        "1", 23, session_id, "1", request_id,
    )


def test_begin_rejects_queued_publications_from_the_previous_session():
    session_id = capture.begin(24)
    capture.activate(24, session_id)
    outer_request = "00000000-0000-4000-8000-000000000531"
    nested_request = "00000000-0000-4000-8000-000000000532"
    nested_queued = threading.Event()
    nested_rejected = threading.Event()
    release = threading.Event()

    def admit_outer(_identity, _committed):
        capture.publish(
            "1",
            24,
            nested_request,
            lambda _identity, _latch: True,
            rejected=nested_rejected.set,
        )
        nested_queued.set()
        assert release.wait(1)
        return True

    worker = threading.Thread(
        target=lambda: capture.publish(
            "1", 24, outer_request, admit_outer,
        ),
    )
    worker.start()
    assert nested_queued.wait(1)

    next_session = capture.begin(25)
    release.set()
    worker.join(1)

    assert nested_rejected.wait(1)
    assert next_session != session_id
    assert capture.session_id(25) == next_session


@pytest.mark.parametrize("request_id", [
    None,
    "",
    "00000000-0000-4000-8000-00000000030A",
    " 00000000-0000-4000-8000-000000000301",
])
def test_publication_requires_one_canonical_request_uuid(request_id):
    session_id = capture.begin(19)
    capture.activate(19, session_id)

    with pytest.raises(ValueError, match="canonical request id"):
        _publish("1", 19, request_id)


@pytest.mark.parametrize("sim_id", [None, "", "0", "01", "-1"])
def test_publication_requires_an_operational_positive_sim_id(sim_id):
    session_id = capture.begin(20)
    capture.activate(20, session_id)

    with pytest.raises(ValueError, match="positive Sim identity"):
        _publish(
            sim_id,
            20,
            "00000000-0000-4000-8000-000000000401",
        )
