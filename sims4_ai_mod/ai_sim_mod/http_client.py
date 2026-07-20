# Python 3.7 compatible — stdlib only.
# Talks to the control plane over HTTP. No requests, no httpx.

import json
import os

try:
    # Python 3.8+
    from urllib.error import HTTPError, URLError
    from urllib.request import Request, urlopen
except ImportError:  # pragma: no cover — defensive for very old runtimes
    raise

from . import config


class SimAIClientError(Exception):
    code = "SIMS4AI_CLIENT_ERROR"

    def __init__(self, message, code=None, hint=None):
        Exception.__init__(self, message)
        if code is not None:
            self.code = code
        self.hint = hint


class SidecarUnreachable(SimAIClientError):
    code = "SIDECAR_UNREACHABLE"


class AuthMismatch(SimAIClientError):
    code = "AUTH_TOKEN_MISMATCH"


class SidecarError(SimAIClientError):
    code = "SIDECAR_ERROR"


# The one place the server can be reached by default. Matches `next dev -p 8765`, and WSL2
# forwards it from Windows with no configuration.
_DEFAULT_URL = "http://127.0.0.1:8765"


def _read_token():
    """The API key this installation authenticates with: `<SIMS4AI_HOME>/api_key`. One source.

    There used to be three — a `SIMS4AI_API_KEY` environment variable, this file, and a legacy
    `token` file — tried in order. That is not flexibility, it is three places to look when the
    wrong key is being sent, and the precedence made the failure silent: a stale environment
    variable from an old install beat the file a player had just pasted their new key into, and
    nothing said so.
    """
    # ensure_home() rather than sims4ai_home(): if the file is missing we CREATE it (empty) before
    # complaining, so the error names a path the player can actually open right now. Telling
    # somebody a file "should" exist somewhere they then have to create — on the correct OS, with
    # the correct dot-directory — is the step this setup kept failing at.
    p = config.ensure_home()
    if p.exists():
        val = p.read_text().strip()
        if val:
            return val
    raise AuthMismatch(
        "no Sims4AI API key yet — the file has been created for you, empty, at %s" % p,
        hint="mint a key in the control plane (Settings), paste it into that file, save, and reload the lot",
    )


def _base_url():
    """Where the server lives: `SIMS4AI_SERVER_URL`, else localhost:8765. One override, one default.

    A `server_url` file and a `port` file used to be consulted in between. The `port` file was
    written by the Python sidecar that no longer exists, so a leftover copy silently pointed the
    mod at a dead port — and the error it produced named a server that was running fine.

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
        headers["X-API-Key"] = _read_token()
    req = Request(url, data=data, headers=headers, method=method)
    try:
        resp = urlopen(req, timeout=timeout if timeout is not None else config.TIMEOUT_S)
    except HTTPError as e:
        # Sidecar replied with an error envelope
        try:
            payload = json.loads(e.read().decode("utf-8"))
            err = payload.get("error", {}) or {}
            code = err.get("code", "SIDECAR_ERROR")
            msg = err.get("message", "server error")
            hint = err.get("hint")
        except Exception:
            code, msg, hint = "SIDECAR_ERROR", "HTTP %d" % e.code, None
        if code == "AUTH_TOKEN_MISMATCH" or e.code == 401:
            raise AuthMismatch(msg, hint=hint) from None
        raise SidecarError(msg, code=code, hint=hint) from None
    except URLError as e:
        raise SidecarUnreachable(
            "cannot reach the Sims4AI server at %s: %s" % (url, e),
            # The message a player actually sees in the cheat console when nothing is happening,
            # so it must name a command that exists. It used to say `simai-sidecar run`, which was
            # the Python app this server replaced — following it got you "command not found" while
            # the real problem was a server that was simply not started.
            hint="run `bun run dev` from the repo root, then check the URL with `ai.status`",
        ) from None
    raw = resp.read().decode("utf-8") if resp.length != 0 else ""
    return json.loads(raw) if raw else {}




def _scope_query(scope):
    if not scope:
        return ""
    from urllib.parse import quote
    return "?player_id=%s&sim_id=%s" % (
        quote(str(scope.get("player_id", ""))),
        quote(str(scope.get("sim_id", ""))),
    )


def get_status_scoped(scope):
    return _request("GET", "/v1/status" + _scope_query(scope))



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



