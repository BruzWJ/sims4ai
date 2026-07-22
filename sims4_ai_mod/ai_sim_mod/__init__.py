"""Sims4AI's provider-neutral in-game client.

Every enabled household Sim is observed and driven independently, whether selected or off camera.
The server presents each Sim's world as ordinary lived experience; the agent is never told that it
is in a game or that a player exists.

Cheat-console commands are read-only/suggestive: ``ai.chat``, ``ai.status``, and ``ai.help``.
Configuration and enable/disable state live in the control plane.
"""

# Import main to register all cheat commands on load
from . import main as main
