# Python 3.7 compatible — stdlib only.
# Talks to the control plane over HTTP. No requests, no httpx.

import json
import os
import re
import time

from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from . import config


class ControlPlaneClientError(Exception):
    code = "CONTROL_PLANE_CLIENT_ERROR"

    def __init__(self, message, code=None, hint=None):
        Exception.__init__(self, message)
        if code is not None:
            self.code = code
        self.hint = hint


class ControlPlaneUnreachable(ControlPlaneClientError):
    code = "CONTROL_PLANE_UNREACHABLE"


class AuthKeyMismatch(ControlPlaneClientError):
    code = "AUTH_KEY_MISMATCH"


class ControlPlaneError(ControlPlaneClientError):
    code = "CONTROL_PLANE_ERROR"


# The one place the server can be reached by default. Matches `next dev -p 8765`, and WSL2
# forwards it from Windows with no configuration.
_DEFAULT_URL = "http://127.0.0.1:8765"
_RETRY_PATHS = frozenset(("/v1/events", "/v1/chat", "/v1/tools/result"))
_UNTIL_SETTLED_PATHS = frozenset(("/v1/tools/result",))
# Event/chat retries span the server's 20-second generation budget. Tool-result delivery has no
# finite attempt cap: execution already happened, so abandoning that captured envelope would strand
# the parked turn and make the game/server disagree about whether the action was acknowledged.
_RETRY_DELAYS_S = (0.1, 0.25, 0.5, 1.0, 2.0, 4.0, 5.0, 5.0, 5.0)


def _can_retry(path, attempt):
    return path in _UNTIL_SETTLED_PATHS or attempt < len(_RETRY_DELAYS_S)


def _retry_sleep(attempt):
    time.sleep(_RETRY_DELAYS_S[min(attempt, len(_RETRY_DELAYS_S) - 1)])


def _read_api_key():
    """Read this installation's API key from `<SIMS4AI_HOME>/api_key`."""
    # ensure_home() rather than sims4ai_home(): if the file is missing we CREATE it (empty) before
    # complaining, so the error names a path the player can actually open right now. Telling
    # somebody a file "should" exist somewhere they then have to create — on the correct OS, with
    # the correct dot-directory — is the step this setup kept failing at.
    p = config.ensure_home()
    if p.exists():
        val = p.read_text().strip()
        if val:
            return val
    raise AuthKeyMismatch(
        "no Sims4AI API key yet — the file has been created for you, empty, at %s" % p,
        hint="mint a key in the control plane (Settings), paste it into that file, save, and reload the lot",
    )


def _base_url():
    """Where the control plane lives: `SIMS4AI_SERVER_URL`, else localhost:8765.

    NOTE on https: The Sims 4 bundles its own Python 3.7 and its certificate handling inside the
    game sandbox is unverified. If a remote https:// URL fails to connect, run a small local
    bridge that forwards to the cloud and point this at the bridge over plain http — which is how
    mature Sims mods that talk to internet services do it.
    """
    override = os.environ.get("SIMS4AI_SERVER_URL")
    return override.rstrip("/") if override else _DEFAULT_URL


def _request(method, path, body=None, timeout=None):
    url = _base_url() + path
    headers = {
        "User-Agent": config.USER_AGENT,
        "X-Sims4AI-Client": "ts4script/1.0",
    }
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if path != "/v1/health":
        headers["X-API-Key"] = _read_api_key()
    retryable_path = path in _RETRY_PATHS
    last_transport = None
    attempt = 0
    while True:
        req = Request(url, data=data, headers=headers, method=method)
        payload = None
        try:
            resp = urlopen(req, timeout=timeout if timeout is not None else config.TIMEOUT_S)
            raw = resp.read().decode("utf-8")
            payload = json.loads(raw) if raw else {}
        except HTTPError as error:
            try:
                raw = error.read().decode("utf-8")
                payload = json.loads(raw) if raw else {}
            except Exception:
                payload = {}
            err = payload.get("error", {}) if isinstance(payload, dict) else {}
            code = (
                err.get("code", "CONTROL_PLANE_ERROR")
                if isinstance(err, dict) else "CONTROL_PLANE_ERROR"
            )
            message = (err.get("message") if isinstance(err, dict) else None) or "HTTP %d" % error.code
            hint = err.get("hint") if isinstance(err, dict) else None
            if code == "AUTH_KEY_MISMATCH" or error.code == 401:
                raise AuthKeyMismatch(message, hint=hint) from None
            if retryable_path and error.code >= 500 and _can_retry(path, attempt):
                _retry_sleep(attempt)
                attempt += 1
                continue
            raise ControlPlaneError(message, code=code, hint=hint) from None
        except (URLError, TimeoutError, OSError) as error:
            last_transport = error
            if retryable_path and _can_retry(path, attempt):
                _retry_sleep(attempt)
                attempt += 1
                continue
            break

        if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
            err = payload["error"]
            code = err.get("code", "CONTROL_PLANE_ERROR")
            message = err.get("message", "server error")
            hint = err.get("hint")
            if code == "AUTH_KEY_MISMATCH":
                raise AuthKeyMismatch(message, hint=hint)
            if err.get("retryable") is True and retryable_path and _can_retry(path, attempt):
                _retry_sleep(attempt)
                attempt += 1
                continue
            raise ControlPlaneError(message, code=code, hint=hint)
        return payload

    raise ControlPlaneUnreachable(
        "cannot reach the Sims4AI server at %s: %s" % (url, last_transport),
        hint="run `bun run dev` from the repo root, then check the URL with `ai.status`",
    )




def _status_scope_query(scope):
    if not isinstance(scope, dict) or set(scope) != {"player_id", "sim_id"}:
        raise ValueError("status requires one exact player_id and sim_id scope")
    player_id = scope["player_id"]
    sim_id = scope["sim_id"]
    if not _is_player_id(player_id) or not _is_sim_id(sim_id):
        raise ValueError("status scope does not match the current player and Sim identity contract")
    from urllib.parse import quote
    return "?player_id=%s&sim_id=%s" % (
        quote(player_id, safe=""),
        quote(sim_id, safe=""),
    )


def _is_player_id(value):
    return isinstance(value, str) and re.match(r"^player-[0-9a-f]{32}$", value) is not None


def _is_sim_id(value):
    return isinstance(value, str) and re.match(r"^[1-9][0-9]*$", value) is not None


def get_status_scoped(scope):
    return _request("GET", "/v1/status" + _status_scope_query(scope))



def post_chat(body):
    return _request("POST", "/v1/chat", body=body)


def post_household(body):
    """Register every Sim in the household against this API key's tenant."""
    return _request("POST", "/v1/household", body=body)


def post_event(body):
    """Push a game event (or heartbeat) to the server's event-driven autonomy path."""
    return _request("POST", "/v1/events", body=body)


def post_tools_result(body):
    return _request("POST", "/v1/tools/result", body=body)
