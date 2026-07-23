"""Player-facing rendering of exact control-plane error codes."""

import pytest
from ai_sim_mod import main


@pytest.mark.parametrize(("code", "message", "expected"), [
    ("CONTROL_PLANE_UNREACHABLE", "x", "isn't reachable"),
    ("AUTH_KEY_MISMATCH", "x", "key rejected"),
    ("NOT_YOUR_SIM", "x", "another account"),
    ("WHATEVER", "raw thing", "raw thing"),
])
def test_client_error_output_uses_friendly_known_codes_and_raw_unknowns(
        monkeypatch, code, message, expected):
    shown = []
    monkeypatch.setattr(
        main, "show_cheat_output", lambda text, connection: shown.append((text, connection)),
    )

    main._handle_client_error(
        main.http_client.ControlPlaneError(message, code=code),
        "connection",
    )

    assert len(shown) == 1
    assert shown[0][1] == "connection"
    assert expected in shown[0][0]
