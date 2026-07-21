"""Phase 7: event emission — debounce, suppress, event body, and the post+execute round-trip."""
import ai_sim_mod.event_hooks as eh
import pytest


@pytest.fixture(autouse=True)
def _reset(monkeypatch):
    eh.reset_for_test()
    eh.configure(
        active_sim=lambda: object(),
        scope_of=lambda si: {"player_id": "p", "sim_id": "1"},
        context_of=lambda si: {
            "needs": {"Energy": 50},
            "world": {"day": "3", "sim_time": "14:30", "game_speed": 1, "abs_ticks": 123},
            "on_lot": True,
        },
    )
    # Never touch the network from the background emit worker during these tests.
    monkeypatch.setattr(eh.http_client, "post_event", lambda body: {})
    yield


def test_global_floor_debounces_across_types():
    assert eh.emit("queue_idle", now=100.0) is True
    assert eh.emit("social_incoming", now=103.0) is False  # within the 8s global floor


def test_per_type_min_interval_applies_to_a_type_never_seen_before():
    """Debouncing is keyed dynamically, so nothing has to be registered to behave correctly.

    This replaced a test asserting a hard-coded 120s interval for `need_critical` — an event type
    that no code ever emitted. Event types come from the game's own vocabulary (an affordance's
    name, a buff's name), exactly as the action space is whatever affordances the game currently
    offers. A table of known types here would be a second place to enumerate the world, and it
    would silently throttle an unlisted event differently from a listed one.
    """
    # A type invented on the spot — it has never appeared in the mod's source.
    novel = "some_affordance_the_game_invented"
    assert eh.emit(novel, now=100.0) is True
    assert eh.emit(novel, now=120.0) is False   # inside the default 30s per-type interval
    assert eh.emit(novel, now=135.0) is True    # past it

    # And it is genuinely PER type: a different novel type is not blocked by the first one's
    # interval, only by the global floor.
    assert eh.emit("a_completely_different_one", now=200.0) is True


def test_suppress_blocks_all_emission():
    eh.set_suppressed(True)
    assert eh.emit("queue_idle", now=100.0) is False
    eh.set_suppressed(False)
    assert eh.emit("queue_idle", now=100.0) is True


def test_emit_returns_false_without_active_sim():
    eh.configure(active_sim=lambda: None)
    assert eh.emit("queue_idle", now=100.0) is False


def test_build_event_shape():
    scope = {"player_id": "p", "sim_id": "1"}
    ctx = {"world": {"day": "3", "sim_time": "14:30", "game_speed": 2, "abs_ticks": 999}, "on_lot": False}
    ev = eh._build_event("need_critical", {"need": "Energy"}, scope, ctx)
    assert ev["type"] == "need_critical"
    assert ev["game_time"]["sim_hour"] == 14
    assert ev["game_time"]["abs_ticks"] == 999
    assert ev["scope"] == {"player_id": "p", "sim_id": "1"}
    assert ev["on_lot"] is False
    assert ev["game_speed"] == 2
    assert ev["payload"]["need"] == "Energy"


def test_emit_worker_posts_then_executes_tool_calls(monkeypatch):
    captured = {}

    def fake_post_event(body):
        captured["body"] = body
        return {"tool_calls": [{"id": "t1", "name": "socialize", "args": {"target_sim": "X"}}]}

    def fake_tools_result(b):
        captured["result"] = b
        return {}  # empty tool_calls -> round-trip done

    monkeypatch.setattr(eh.http_client, "post_event", fake_post_event)
    monkeypatch.setattr(eh.http_client, "post_tools_result", fake_tools_result)
    monkeypatch.setattr(eh.tool_executor, "execute", lambda name, args, sim_info=None: {"status": "ok", "name": name})

    eh._emit_worker("social_incoming", {"from": "Neighbor"}, sim_info=object())
    assert captured["body"]["type"] == "social_incoming"
    assert captured["body"]["scope"]["sim_id"] == "1"
    assert captured["result"]["results"]["t1"]["status"] == "ok"


# ── selection is a camera, not a life-support switch ─────────────────────────


class _Info:
    def __init__(self, sim_id):
        self.sim_id = sim_id


def test_two_sims_do_not_debounce_each_other():
    """The debounce used to be GLOBAL and keyed by event type alone.

    With a household of four that made the Sims take turns: one emitting blocked every other for
    the global floor, and an identical event on a DIFFERENT Sim was suppressed as a duplicate of
    something that had never happened to it. Driving the whole household is pointless if the
    household shares one throttle.
    """
    a, b = _Info("1001"), _Info("1002")

    assert eh.emit("chat", sim_info=a, now=100.0) is True
    # Same event type, different Sim, same instant — must not be seen as a repeat.
    assert eh.emit("chat", sim_info=b, now=100.5) is True
    # The same Sim repeating it, though, is still throttled.
    assert eh.emit("chat", sim_info=a, now=101.0) is False


def test_driven_falls_back_to_the_selected_sim_when_the_household_is_unreadable():
    # An install whose household cannot be read keeps working on one Sim rather than going dark.
    eh.configure(driven_sims=lambda: [])
    assert len(eh.driven()) == 1


def test_driven_returns_the_whole_household_regardless_of_selection():
    household = [_Info("1"), _Info("2"), _Info("3")]
    eh.configure(driven_sims=lambda: household)

    # The selected Sim is not consulted at all: every Sim the server started lives at the same
    # rate whether or not the researcher is looking at it.
    assert eh.driven() == household


def test_driven_survives_a_provider_that_raises():
    eh.configure(driven_sims=lambda: (_ for _ in ()).throw(RuntimeError('game moved on')))
    # Falls back rather than taking the event layer down with it.
    assert len(eh.driven()) == 1


def test_the_heartbeat_reaches_every_sim_not_just_the_selected_one():
    """The heartbeat is the liveness backstop — the thing that makes a Sim act when nothing else
    has happened. It used to `emit()` with no sim_info, which falls back to the SELECTED Sim, so
    an unselected Sim alone in a room received nothing and simply stood still. In the record that
    is indistinguishable from a model choosing to do nothing, for hours.
    """
    household = [_Info("1"), _Info("2"), _Info("3")]
    eh.configure(driven_sims=lambda: household)

    sent = eh.emit_all("heartbeat", now=500.0)

    assert sent == 3, 'every driven Sim gets its own heartbeat'


def test_emit_all_keeps_going_when_one_sim_fails(monkeypatch):
    household = [_Info("1"), _Info("2"), _Info("3")]
    eh.configure(driven_sims=lambda: household)

    real = eh.emit

    def _explode(etype, payload=None, sim_info=None, now=None):
        if getattr(sim_info, 'sim_id', None) == '2':
            raise RuntimeError('this Sim despawned mid-loop')
        return real(etype, payload=payload, sim_info=sim_info, now=now)

    monkeypatch.setattr(eh, 'emit', _explode)

    # One Sim failing must not cost the rest of the household its heartbeat.
    assert eh.emit_all("heartbeat", now=600.0) == 2


# ── Perception must exclude the researcher ──────────────────────────────────
# The AI's life has to be uncontaminated by human play: it never learns that a person clicked.
# It also must not re-perceive its own dispatched action, which it already learns through the
# tool-result round trip — otherwise every action is remembered twice.

class _Interaction:
    def __init__(self, autonomous):
        self.sim = object()
        self.affordance = object()
        self.target = None
        self.is_autonomous = autonomous


def _capture(monkeypatch):
    seen = []
    monkeypatch.setattr(eh, "_notice", lambda *a, **kw: seen.append(kw.get("autonomous")))
    return seen


def test_engine_chosen_interactions_are_perceived(monkeypatch):
    seen = _capture(monkeypatch)
    eh._notice_interaction(_Interaction(autonomous=True))
    assert seen == [True]


def test_a_human_click_is_never_perceived(monkeypatch):
    """A player-directed interaction arrives non-autonomous. The Sim must not see it."""
    seen = _capture(monkeypatch)
    eh._notice_interaction(_Interaction(autonomous=False))
    assert seen == []


def test_our_own_dispatch_is_not_double_counted(monkeypatch):
    """We push with SOURCE_SCRIPT_WITH_USER_INTENT, so our acts are non-autonomous too."""
    seen = _capture(monkeypatch)
    eh._notice_interaction(_Interaction(autonomous=False))
    assert seen == []


def test_an_unattributable_interaction_is_dropped_not_guessed(monkeypatch):
    """No `is_autonomous` means we cannot tell the researcher from the world. Dropping is
    recoverable (the heartbeat still runs); guessing wrong invalidates the run."""
    seen = _capture(monkeypatch)

    class _NoSource:
        sim = object()
        affordance = object()
        target = None

    eh._notice_interaction(_NoSource())
    assert seen == []


# ─── living-loop: actions chain into their consequence ───

def test_emit_queue_idle_tags_the_causing_action(monkeypatch):
    calls = []
    monkeypatch.setattr(eh, "emit",
                        lambda etype, payload=None, sim_info=None, now=None: calls.append((etype, payload)) or True)
    eh.emit_queue_idle(sim_info=_Info("1"), caused_by="a-shower")
    assert calls == [("queue_idle", {"caused_by": "a-shower"})]
    # No cause -> a plain idle, no payload.
    calls[:] = []
    eh.emit_queue_idle(sim_info=_Info("1"))
    assert calls == [("queue_idle", None)]


def test_wire_finish_callback_emits_caused_by_once_on_natural_finish(monkeypatch):
    import ai_sim_mod.available_actions as aa
    emitted = []
    monkeypatch.setattr(eh, "emit_queue_idle",
                        lambda sim_info=None, caused_by=None: emitted.append(caused_by))

    registered = {}

    class _Interaction:
        def register_on_finishing_callback(self, cb):
            registered["cb"] = cb

    class _Res:
        interaction = _Interaction()

    aa._wire_finish_callback(_Res(), object(), "a-shower")
    assert "cb" in registered

    class _FinishedNaturally:
        is_finishing_naturally = True

    registered["cb"](_FinishedNaturally())
    assert emitted == ["a-shower"]
    # The callback can fire more than once; the fire-once guard means only one consequence event.
    registered["cb"](_FinishedNaturally())
    assert emitted == ["a-shower"]


def test_wire_finish_callback_degrades_when_no_interaction_handle():
    import ai_sim_mod.available_actions as aa

    class _RejectedRes:
        interaction = None

    # A rejected push has no live interaction — must not raise, must register nothing.
    aa._wire_finish_callback(_RejectedRes(), object(), "a-shower")
    aa._wire_finish_callback(object(), object(), "a-shower")
