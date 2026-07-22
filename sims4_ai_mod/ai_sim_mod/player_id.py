# Python 3.7. Resolves the stable, opaque identity for one game installation.

import os
import re
import tempfile
import threading
import uuid


_PREFIX = "player-"
_PATTERN = re.compile(r"^player-[0-9a-f]{32}$")
_LOCK = threading.Lock()
_cached = None
_source = None
_last_error = None


class PlayerIdentityError(Exception):
    """The installation identity is unavailable and autonomy must remain off."""

    code = "PLAYER_IDENTITY_UNHEALTHY"


def _path():
    # Identity and the API key must resolve through the same cross-OS home directory. Splitting
    # them creates a different (player_id, sim_id) life when the game is launched another way.
    from . import config
    return config.sims4ai_home() / "player_id"


def _validate(value, source):
    if not isinstance(value, str) or value == "" or value != value.strip():
        raise PlayerIdentityError("%s must be one exact nonblank identity" % source)
    if not _PATTERN.match(value):
        raise PlayerIdentityError(
            "%s is not a Sims4AI player identity (%s plus 32 lowercase hex characters)" %
            (source, _PREFIX)
        )
    return value


def _remember_error(error):
    global _last_error
    _last_error = str(error)


def _read_existing(path):
    try:
        with path.open("r", encoding="utf-8") as handle:
            return _validate(handle.read(), "player_id file")
    except FileNotFoundError:
        return None
    except PlayerIdentityError:
        raise
    except Exception as error:
        raise PlayerIdentityError("cannot read player identity at %s: %s" % (path, error))


def _create(path):
    candidate = _PREFIX + uuid.uuid4().hex
    temp_path = None
    fd = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_path = tempfile.mkstemp(prefix=".player_id.", dir=str(path.parent))
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            fd = None
            handle.write(candidate)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chmod(temp_path, 0o600)
        except OSError:
            # Some game-supported filesystems cannot represent POSIX modes. Persistence and
            # verification remain mandatory; an unavailable mode bit is not an identity failure.
            pass
        os.replace(temp_path, str(path))
        temp_path = None
        persisted = _read_existing(path)
        if persisted != candidate:
            raise PlayerIdentityError("player identity verification failed at %s" % path)
        return persisted
    except PlayerIdentityError:
        raise
    except Exception as error:
        raise PlayerIdentityError("cannot persist player identity at %s: %s" % (path, error))
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if temp_path is not None:
            try:
                os.unlink(temp_path)
            except OSError:
                pass


def get_player_id():
    global _cached, _source, _last_error
    with _LOCK:
        if _cached is not None:
            return _cached
        try:
            path = _path()
            _source = "file"
            value = _read_existing(path)
            if value is None:
                _source = "created"
                value = _create(path)
            _cached = value
            _last_error = None
            return value
        except PlayerIdentityError as error:
            _remember_error(error)
            raise


def health():
    """JSON-safe identity health without exposing the identity value."""
    return {
        "healthy": _cached is not None and _last_error is None,
        "source": _source,
        "path": str(_path()),
        "error": _last_error,
    }


def _reset_for_tests():
    global _cached, _source, _last_error
    with _LOCK:
        _cached = None
        _source = None
        _last_error = None
