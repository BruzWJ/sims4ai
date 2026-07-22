"""Console output actually reaching the player.

`sims4.commands.output()` looks like the console writer and is not: in EA's
`core/sims4/commands.py` it is `def output(s, context): pass`. Every line this mod printed —
`ai.help`, `ai.status`, every error explanation — went nowhere, so the mod appeared to be absent
from the game while it was in fact running and registering Sims. `CheatOutput` is the real writer.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


def test_cheat_output_uses_the_real_writer_not_the_noop(monkeypatch):
    written = []

    class _CheatOutput:
        def __init__(self, conn):
            self.conn = conn

        def __call__(self, s):
            written.append((self.conn, s))

    def _noop_output(*_a, **_kw):
        # The stub raises rather than passing, so reintroducing `output` fails loudly here
        # instead of silently muting the mod again.
        raise AssertionError("sims4.commands.output is a no-op in EA's engine; use CheatOutput")

    monkeypatch.setattr(sys.modules["sims4.commands"], "CheatOutput", _CheatOutput, raising=False)
    monkeypatch.setattr(sys.modules["sims4.commands"], "output", _noop_output, raising=False)

    import ai_sim_mod.chat_ui as chat_ui

    chat_ui.show_cheat_output("hello", 42)
    assert written == [(42, "hello")]


def test_a_broken_console_is_logged_not_swallowed(monkeypatch, caplog):
    """The old implementation caught everything and passed, so a mute console left no trace."""
    class _Boom:
        def __init__(self, conn):
            raise RuntimeError("no console")

    monkeypatch.setattr(sys.modules["sims4.commands"], "CheatOutput", _Boom, raising=False)

    import ai_sim_mod.chat_ui as chat_ui

    chat_ui.show_cheat_output("important", 1)
    assert "important" in caplog.text


def test_notification_failure_logs_and_uses_console_without_an_alternate_dialog(
        monkeypatch, caplog):
    import ai_sim_mod.chat_ui as chat_ui

    console = []
    monkeypatch.setattr(chat_ui, "UiDialogNotification", object)
    monkeypatch.setattr(
        chat_ui,
        "_console",
        lambda text, connection: console.append((text, connection)),
    )
    sim_info = type("SimInfo", (), {"first_name": "Bella", "last_name": "Goth"})()

    chat_ui.show_sim_message(sim_info, "Hello")

    assert "notification failed" in caplog.text
    assert console == [("[Sims4AI] Bella: Hello", None)]
    assert not hasattr(chat_ui, "_show_fallback_notification")
