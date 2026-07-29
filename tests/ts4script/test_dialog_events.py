"""Choice windows the game opens on its own, captured at the one funnel they all pass through.

The doubles copy the shapes decompiled from the shipped bytecode: `UiDialogBase.responses` is the
property every dialog kind exposes, each response carries a `dialog_response_id`, and
`UiDialogService.dialog_show` is the single method that registers a window and can pause the game
clock behind it. Nothing here — and nothing in the module under test — names a dialog family.
"""
import sys
import types

import pytest
from ai_sim_mod import dialog_events, event_hooks


class _Response:
    """ui.ui_dialog.UiDialogResponse: an id the engine answers by, and words for a person."""

    def __init__(self, response_id, text):
        self.dialog_response_id = response_id
        self.text = text


class _Dialog:
    """A window with responses. `dialog_options` is the flags field DISABLE_CLOSE_BUTTON lives in."""

    def __init__(self, owner, responses=(), dialog_options=0):
        self._owner = owner
        self.dialog_id = 4242
        self.responses = tuple(responses)
        self.dialog_options = dialog_options


class _Service:
    def __init__(self):
        self.answered = []

    def dialog_respond(self, dialog_id, response):
        self.answered.append((dialog_id, response))
        return True


class _Info:
    def __init__(self, sim_id):
        self.sim_id = sim_id


@pytest.fixture
def dialogs(monkeypatch):
    dialog_events.clear()
    service = _Service()
    services = types.ModuleType("services")
    services.ui_dialog_service = lambda: service
    monkeypatch.setitem(sys.modules, "services", services)

    # UiDialogOption is the real enum's home; only the one flag we read matters here.
    ui_dialog = types.ModuleType("ui.ui_dialog")
    ui_dialog.UiDialogOption = types.SimpleNamespace(DISABLE_CLOSE_BUTTON=2)
    monkeypatch.setitem(sys.modules, "ui.ui_dialog", ui_dialog)

    monkeypatch.setattr(dialog_events.game_thread, "generation", lambda: 7, raising=False)
    monkeypatch.setattr(dialog_events._sc, "wire_sim_id", lambda info: str(info.sim_id))
    monkeypatch.setattr(dialog_events._sc, "humanize_tuning_name", lambda text: text)
    monkeypatch.setattr(dialog_events.driven, "contains", lambda _info: True)

    emitted = []
    monkeypatch.setattr(
        event_hooks, "emit",
        lambda etype, payload=None, sim_info=None, urgent=False, **_k: (
            emitted.append({"type": etype, "payload": payload, "urgent": urgent}) or True
        ),
    )
    return types.SimpleNamespace(service=service, emitted=emitted)


def test_a_window_the_game_opened_becomes_something_the_sim_is_asked(dialogs):
    info = _Info(9)
    dialog_events._capture(_Dialog(info, [
        _Response(1, "Keep it"), _Response(2, "Hand it in"),
    ]))

    assert dialogs.emitted == [{
        "type": "dialog_opened",
        "payload": {"choices": ["Keep it", "Hand it in"]},
        # A modal pauses the clock, so nothing else will happen until this is answered: it cannot
        # sit behind the routine-emission hold.
        "urgent": True,
    }]
    held = dialog_events.standing(info)
    assert [words for _id, words in held["responses"]] == ["Keep it", "Hand it in"]


def test_the_engine_says_whether_walking_away_is_possible(dialogs):
    info = _Info(9)
    # A picker (cooking, shopping) leaves the flag clear: the Sim may simply not answer.
    dialog_events._capture(_Dialog(info, [_Response(1, "Grilled Cheese")]))
    assert dialog_events.standing(info)["escapable"] is True

    dialog_events.clear()
    # A story beat that demands a decision sets DISABLE_CLOSE_BUTTON. Nothing here decides that
    # per family — the window itself is asked.
    dialog_events._capture(_Dialog(info, [_Response(1, "Keep it")], dialog_options=2))
    assert dialog_events.standing(info)["escapable"] is False


def test_answering_goes_through_the_engines_own_call(dialogs):
    info = _Info(9)
    dialog_events._capture(_Dialog(info, [_Response(1, "Keep it"), _Response(2, "Hand it in")]))

    assert dialog_events.answer(info, 2) is True
    assert dialogs.service.answered == [(4242, 2)]
    # Answered once and forgotten: a window cannot be answered twice.
    assert dialog_events.standing(info) is None
    assert dialog_events.answer(info, 1) is False


def test_a_window_it_cannot_read_is_left_for_the_human(dialogs):
    info = _Info(9)
    # A notification has no responses. Guessing at it would dismiss something nobody chose.
    dialog_events._capture(_Dialog(info, []))
    assert dialog_events.standing(info) is None
    assert dialogs.emitted == []


def test_a_window_about_a_sim_we_do_not_drive_is_not_ours(dialogs, monkeypatch):
    monkeypatch.setattr(dialog_events.driven, "contains", lambda _info: False)
    dialog_events._capture(_Dialog(_Info(9), [_Response(1, "Keep it")]))
    assert dialogs.emitted == []


def test_capture_never_raises_into_the_engine(dialogs):
    class _Hostile:
        dialog_id = 1

        @property
        def responses(self):
            raise RuntimeError("this build does not answer that")

    # The sim thread must survive anything: showing the window is the engine's business, and our
    # reading of it must never be able to interrupt that.
    dialog_events._capture(_Hostile())
    assert dialogs.emitted == []


class _DramaDialog:
    """A window built the way a DialogDramaNode builds one.

    `UiDialog._get_responses_gen` yields from the TUNED responses, then from whatever
    `set_responses()` wrote (`_additional_responses`), then from the ok/cancel buttons
    (`ui_responses`) — and `UiDialogBase.responses` is `tuple(...)` of that generator. The
    multi-response drama path only ever calls `set_responses`, so a reader that looked at just one
    of the three would see an empty window and hand it back to the human.
    """

    def __init__(self, owner, tuned=(), additional=(), ui=()):
        self._owner = owner
        self.dialog_id = 77
        self.dialog_options = 0
        self._tuned = tuple(tuned)
        self._additional_responses = tuple(additional)
        self.ui_responses = tuple(ui)

    def set_responses(self, responses):
        self._additional_responses = tuple(responses)

    @property
    def responses(self):
        return self._tuned + self._additional_responses + self.ui_responses


def test_a_window_that_only_called_set_responses_is_still_answerable(dialogs):
    info = _Info(9)
    dialog = _DramaDialog(info)
    # Exactly what the multi-response drama path does.
    dialog.set_responses([_Response(10004, "Keep it"), _Response(10005, "Hand it in")])

    dialog_events._capture(dialog)

    held = dialog_events.standing(info)
    assert held is not None, "a set_responses window must be answerable"
    assert [words for _id, words in held["responses"]] == ["Keep it", "Hand it in"]


def test_the_engines_no_response_marker_is_never_offered_as_a_choice(dialogs):
    info = _Info(9)
    # ButtonType.DIALOG_RESPONSE_NO_RESPONSE == 10000. The engine's own `has_responses` excludes
    # it, because it is the marker for a button that answers nothing — offering it would put a
    # do-nothing option on the menu that reads like a decision.
    dialog_events._capture(_DramaDialog(
        info,
        additional=[_Response(10004, "Keep it")],
        ui=[_Response(10000, "No Response")],
    ))

    held = dialog_events.standing(info)
    assert [rid for rid, _w in held["responses"]] == [10004]


def test_a_window_with_only_a_no_response_button_is_left_for_the_human(dialogs):
    dialog_events._capture(_DramaDialog(_Info(9), ui=[_Response(10000, "No Response")]))
    assert dialog_events.standing(_Info(9)) is None
    assert dialogs.emitted == []


def test_the_choices_reach_the_act_menu_as_things_the_sim_can_do(dialogs):
    info = _Info(9)
    dialog_events._capture(_DramaDialog(
        info, additional=[_Response(10004, "Keep it"), _Response(10005, "Hand it in")],
    ))

    state = dialog_events.snapshot(info, {})
    labels = [entry["label"] for entry, _resolver in state["entries"]]
    # Exactly the window's own choices. Walking away is NOT one of them: doing nothing is already
    # how a Sim declines anything, and a menu entry for it would be a second way to say one thing.
    assert labels == ["Keep it", "Hand it in"]
    for entry, _resolver in state["entries"]:
        assert len(entry["id"]) == 64 and set(entry["id"]) <= set("0123456789abcdef")
        assert entry["source"] == "dialog"


def test_declining_releases_a_window_that_can_be_walked_away_from(dialogs):
    """Doing nothing IS the exit, so this is where a declined window actually closes."""
    info = _Info(9)
    dialog_events._capture(_DramaDialog(info, additional=[_Response(10004, "Keep it")]))

    assert dialog_events.release_unanswered(info) is True
    # ButtonType.DIALOG_RESPONSE_CANCEL — what the close button sends, so the family's own handler
    # sees exactly what a person walking away would give it.
    assert dialogs.service.answered == [(77, 10002)]
    assert dialog_events.standing(info) is None


def test_declining_a_window_that_must_be_answered_leaves_it_standing(dialogs):
    """The game means this one to be answered; cancelling it would decide for the Sim."""
    info = _Info(9)
    dialog_events._capture(_DramaDialog(info, additional=[_Response(10004, "Keep it")]))
    dialog_events.standing(info)["escapable"] = False

    assert dialog_events.release_unanswered(info) is False
    assert dialogs.service.answered == []
    assert dialog_events.standing(info) is not None, "it must still be there to be asked again"


def test_declining_when_nothing_is_standing_is_simply_nothing(dialogs):
    assert dialog_events.release_unanswered(_Info(9)) is False
    assert dialogs.service.answered == []


def test_offering_nothing_when_no_window_is_standing(dialogs):
    state = dialog_events.snapshot(_Info(9), {})
    assert state == {"entries": [], "health": {"status": "ready", "reasons": []}}


def test_answering_from_the_menu_goes_through_the_engines_own_call(dialogs):
    info = _Info(9)
    dialog_events._capture(_DramaDialog(info, additional=[_Response(10004, "Keep it")]))
    entry, resolver = dialog_events.snapshot(info, {})["entries"][0]
    assert entry["label"] == "Keep it"

    result = dialog_events.execute(info, resolver, "d1", {}, 7, 0, lambda: None)

    assert result == {"status": "acted"}
    assert dialogs.service.answered == [(77, 10004)]
    assert dialog_events.standing(info) is None


def test_a_window_that_closed_underneath_us_is_reported_gone(dialogs):
    info = _Info(9)
    dialog_events._capture(_DramaDialog(info, additional=[_Response(10004, "Keep it")]))
    _entry, resolver = dialog_events.snapshot(info, {})["entries"][0]
    dialog_events.clear()          # a human clicked it, or the zone turned over

    assert dialog_events.execute(info, resolver, "d1", {}, 7, 0, lambda: None) == {"status": "gone"}
    assert dialogs.service.answered == []


def test_a_standing_window_is_the_whole_menu(dialogs, monkeypatch):
    """The modal rule, through the real facade rather than by inspection.

    A window is modal: the phone, the inventory and the fridge across the room are unreachable
    until it is answered. This is the same law the picker continuation obeys — see
    available_actions.snapshot — and it must hold for a window the GAME opened too, or the agent is
    invited to wander off and strand it.
    """
    import ai_sim_mod.available_actions as aa
    import ai_sim_mod.dynamic_actions as dynamic_actions

    info = _Info(9)
    reachable = ({"id": "f" * 64, "label": "Read Book", "source": "here", "category": "object"},
                 {"kind": "affordance"})
    monkeypatch.setattr(dynamic_actions, "snapshot", lambda *_a, **_k: {
        "entries": [reachable], "health": {"status": "ready", "reasons": []}})
    monkeypatch.setattr(aa, "_sim_key", lambda _info: "9")

    # Nothing standing: what is in the room is offered.
    idle = aa.snapshot(info, {}, fresh=True)
    assert [e["label"] for e in idle["available_actions"]["dynamic"]["entries"]] == ["Read Book"]

    dialog_events._capture(_DramaDialog(info, additional=[_Response(10004, "Keep it")]))
    during = aa.snapshot(info, {}, fresh=True)

    assert [e["label"] for e in during["available_actions"]["dialog"]["entries"]] == ["Keep it"]
    assert during["available_actions"]["dynamic"]["entries"] == [], \
        "an open window is the whole menu"
