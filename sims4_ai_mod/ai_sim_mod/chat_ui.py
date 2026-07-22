"""
chat_ui.py — Display AI responses as in-game notifications.

Uses The Sims 4's built-in notification dialog system to show
the Sim's AI-generated messages as popup notifications.
"""

import logging

from sims4.localization import LocalizationHelperTuning
from ui.ui_dialog_notification import UiDialogNotification

_log = logging.getLogger("sims4ai.chat_ui")


def _console(text, connection):
    """Write one line to the cheat console.

    `sims4.commands.output()` is NOT the console writer. In EA's `core/sims4/commands.py` it is
    literally `def output(s, context): pass` — a no-op. Every message this mod has ever printed
    went nowhere, which is why the mod appeared absent in game even while it was running fine and
    registering Sims. `CheatOutput` is the real writer.
    """
    try:
        import sims4.commands
        sims4.commands.CheatOutput(connection)(text)
    except Exception as e:
        # Never fail silently — that is the failure mode this function was itself an instance of.
        _log.warning("[Sims4AI] console write failed (%s): %s", e, text)


def _create_localized_string(text):
    """Create a localized string token from raw text for the notification."""
    return lambda *_, **__: LocalizationHelperTuning.get_raw_text(text)


def show_sim_message(sim_info, message_text):
    """
    Show a notification popup in-game with the Sim's AI response.

    Args:
        sim_info: The SimInfo of the talking Sim
        message_text: The AI-generated response text
    """
    try:
        sim_name = f"{sim_info.first_name} {sim_info.last_name}"
        title_text = f"💬 {sim_name} says:"

        # Create the notification dialog
        notification = UiDialogNotification.TunableFactory().default(
            sim_info,
            text=_create_localized_string(message_text),
            title=_create_localized_string(title_text),
            urgency=UiDialogNotification.UiDialogNotificationUrgency.DEFAULT,
            information_level=UiDialogNotification.UiDialogNotificationLevel.SIM,
            expand_behavior=UiDialogNotification.UiDialogNotificationExpandBehavior.FORCE_EXPAND,
        )
        notification.show_dialog()
    except Exception as e:
        _log.warning("[Sims4AI] notification failed: %s", e)
        _console("[Sims4AI] %s: %s" % (sim_info.first_name, message_text), None)


def show_cheat_output(text, connection):
    """Print a message to the cheat console."""
    _console(text, connection)
