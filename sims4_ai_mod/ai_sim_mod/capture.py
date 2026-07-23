"""Own the one zone-local causal stream shared by every decision producer."""

import logging
import threading
import uuid

_log = logging.getLogger("sims4ai.capture")
_MAX_SEQUENCE = 9223372036854775807
_DEFERRED = object()


class CaptureUnavailableError(RuntimeError):
    pass


class _Publication:
    def __init__(
            self, sim_id, generation, session_id, request_id, admit, rejected):
        self.sim_id = sim_id
        self.generation = generation
        self.session_id = session_id
        self.request_id = request_id
        self.admit = admit
        self.rejected = rejected
        self.committed = threading.Event()
        self.done = threading.Event()
        self.identity = None
        self.admitted = False
        self.detached = False
        self.canceled = False


_STATE = threading.Condition(threading.Lock())
_generation = None
_session_id = None
_active = False
_sequence = 0
_published_by_sim = {}
_identity_by_request = {}
_reserved_requests = set()
_publications = []
_active_publication = None
_publication_owner = None
_mutation_owner = None
_mutation_depth = 0


def _valid_generation(value):
    return type(value) is int and value >= 0


def _canonical_uuid(value):
    if not isinstance(value, str) or not value or value != value.strip():
        return False
    try:
        return str(uuid.UUID(value)) == value
    except (ValueError, AttributeError, TypeError):
        return False


def _positive_sequence(value):
    if not isinstance(value, str) or not value.isdigit() or value[0] == "0":
        return False
    try:
        return int(value) <= _MAX_SEQUENCE
    except (TypeError, ValueError):
        return False


def _positive_sim_id(value):
    return (
        isinstance(value, str)
        and value.isdigit()
        and value[0] != "0"
    )


def _current_locked(
        sim_id, generation, capture_session_id, capture_sequence, request_id):
    return (
        _generation == generation
        and _active
        and _session_id == capture_session_id
        and _published_by_sim.get(sim_id) == (
            generation,
            capture_session_id,
            int(capture_sequence),
            request_id,
        )
    )


def _publication_valid_locked(publication):
    return (
        not publication.canceled
        and _generation == publication.generation
        and _active
        and _session_id == publication.session_id
    )


def _start_drain_locked(owner):
    global _publication_owner
    if (
            _publication_owner is None
            and _mutation_owner is None
            and _publications):
        _publication_owner = owner
        return True
    return False


def _notify_rejected(publication):
    if publication.detached and callable(publication.rejected):
        try:
            publication.rejected()
        except Exception:
            pass


def _finish_without_admission(publication):
    publication.committed.set()
    publication.done.set()
    _notify_rejected(publication)


def _drain_publications(owner):
    """Serialize admission outside the state lock, then expose only committed identities."""
    global _active_publication, _publication_owner, _sequence
    try:
        while True:
            with _STATE:
                if _publication_owner != owner or _mutation_owner is not None:
                    return
                if not _publications:
                    _publication_owner = None
                    _STATE.notify_all()
                    return
                publication = _publications.pop(0)
                if not _publication_valid_locked(publication) or _sequence >= _MAX_SEQUENCE:
                    _reserved_requests.discard(publication.request_id)
                    invalid = True
                    identity = None
                else:
                    invalid = False
                    identity = {
                        "capture_session_id": publication.session_id,
                        "capture_sequence": str(_sequence + 1),
                    }
                    _active_publication = publication

            if invalid:
                _finish_without_admission(publication)
                continue

            admitted = False
            try:
                admitted = publication.admit(
                    dict(identity),
                    publication.committed,
                ) is True
            except Exception as exc:
                _log.warning("[Sims4AI] capture admission failed: %s", exc)

            with _STATE:
                committed = admitted and _publication_valid_locked(publication)
                if committed:
                    sequence = int(identity["capture_sequence"])
                    _sequence = sequence
                    _published_by_sim[publication.sim_id] = (
                        publication.generation,
                        publication.session_id,
                        sequence,
                        publication.request_id,
                    )
                    _identity_by_request[publication.request_id] = (
                        publication.sim_id,
                        publication.generation,
                        publication.session_id,
                        sequence,
                    )
                publication.identity = identity
                publication.admitted = committed
                _reserved_requests.discard(publication.request_id)
                if _active_publication is publication:
                    _active_publication = None
                _STATE.notify_all()

            publication.committed.set()
            publication.done.set()
            if not committed:
                _notify_rejected(publication)
    finally:
        with _STATE:
            if _publication_owner == owner:
                _publication_owner = None
                _STATE.notify_all()


def begin(generation):
    """Create the inactive capture session for one exact game-thread generation."""
    global _generation, _session_id, _active, _sequence
    if not _valid_generation(generation):
        raise ValueError("capture generation must be a nonnegative integer")
    clear()
    session_id = str(uuid.uuid4())
    with _STATE:
        _generation = generation
        _session_id = session_id
        _active = False
        _sequence = 0
    return session_id


def session_id(generation):
    """Return the session registered by this generation's household handshake."""
    with _STATE:
        if _generation != generation or _session_id is None:
            raise CaptureUnavailableError("capture session is not owned by this generation")
        return _session_id


def activate(generation, registered_session_id):
    """Open capture only after the server echoes this generation's exact session."""
    global _active
    if not _canonical_uuid(registered_session_id):
        raise ValueError("registered capture session is not a canonical UUID")
    with _STATE:
        if _generation != generation or _session_id != registered_session_id:
            raise CaptureUnavailableError("household response belongs to another capture session")
        _active = True


def publish(sim_id, generation, request_id, admit, rejected=None):
    """Admit one request in FIFO order, deferring re-entrant publication past mutations."""
    if not _positive_sim_id(sim_id):
        raise ValueError("capture has no positive Sim identity")
    if not _canonical_uuid(request_id):
        raise ValueError("capture has no canonical request id")
    if not callable(admit):
        raise TypeError("capture admission is not callable")
    if rejected is not None and not callable(rejected):
        raise TypeError("capture rejection callback is not callable")

    owner = threading.get_ident()
    with _STATE:
        if _generation != generation or _session_id is None or not _active:
            raise CaptureUnavailableError("capture session is not active")
        if request_id in _identity_by_request or request_id in _reserved_requests:
            raise ValueError("capture request id was reused")
        publication = _Publication(
            sim_id,
            generation,
            _session_id,
            request_id,
            admit,
            rejected,
        )
        publication.detached = owner in (_mutation_owner, _publication_owner)
        _reserved_requests.add(request_id)
        _publications.append(publication)
        drive = _start_drain_locked(owner)
        detached = publication.detached

    if drive:
        _drain_publications(owner)
    elif detached:
        return _DEFERRED
    else:
        publication.done.wait()
    return publication.identity if publication.admitted else None


def is_current_session(generation, capture_session_id):
    with _STATE:
        return (
            _generation == generation
            and _active
            and _session_id == capture_session_id
        )


def is_current_request(
        sim_id, generation, capture_session_id, capture_sequence, request_id):
    """Return whether this is the exact latest admitted request for one Sim."""
    if not _positive_sequence(capture_sequence):
        return False
    with _STATE:
        return _current_locked(
            sim_id,
            generation,
            capture_session_id,
            capture_sequence,
            request_id,
        )


def execute_current(
        sim_id, generation, capture_session_id, capture_sequence, request_id,
        operation):
    """Run one current mutation, then publish every synchronous consequence FIFO."""
    global _mutation_owner, _mutation_depth
    if not callable(operation):
        raise TypeError("capture mutation operation is not callable")
    if not _positive_sequence(capture_sequence) or not _canonical_uuid(request_id):
        raise ValueError("capture mutation has no exact request position")

    owner = threading.get_ident()
    with _STATE:
        while (
                (_mutation_owner is not None and _mutation_owner != owner)
                or (_publication_owner is not None and _publication_owner != owner)):
            _STATE.wait()
        if _publication_owner == owner:
            raise CaptureUnavailableError(
                "capture mutation cannot start during request admission"
            )
        if not _current_locked(
                sim_id,
                generation,
                capture_session_id,
                capture_sequence,
                request_id):
            raise CaptureUnavailableError(
                "capture mutation belongs to a superseded request"
            )
        if _mutation_owner is None:
            _mutation_owner = owner
        _mutation_depth += 1

    try:
        return operation()
    finally:
        with _STATE:
            _mutation_depth -= 1
            if _mutation_depth == 0:
                _mutation_owner = None
                drive = _start_drain_locked(owner)
                _STATE.notify_all()
            else:
                drive = False
        if drive:
            _drain_publications(owner)


def clear(generation=None):
    """Invalidate capture and reject publications that have not reached admission."""
    global _generation, _session_id, _active, _sequence
    owner = threading.get_ident()
    with _STATE:
        while _mutation_owner is not None and _mutation_owner != owner:
            _STATE.wait()
        if generation is not None and generation != _generation:
            return False
        pending = list(_publications)
        _publications[:] = []
        for publication in pending:
            publication.canceled = True
            _reserved_requests.discard(publication.request_id)
        active_publication = _active_publication
        if active_publication is not None:
            active_publication.canceled = True
        _generation = None
        _session_id = None
        _active = False
        _sequence = 0
        _published_by_sim.clear()
        _identity_by_request.clear()
        _STATE.notify_all()

    if active_publication is not None:
        active_publication.committed.set()
    for publication in pending:
        _finish_without_admission(publication)
    return True


def reset_for_test():
    clear()
