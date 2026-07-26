"""Every offered action says WHERE it came from, and WHICH group it sits in.

The menu reaches the agent as one flat layer — "use phone to check calendar" next to "grill a
burger" — with nothing saying they are reached by different hands. Both halves of the fix are
decided at the only place that can know: enumeration.

WHERE — each entry carries the surface it came from, which is the `_gather` branch the game handed
it over from: phone, carrying, go, here, life. Not a catalogue of actions; a new pack's additions
arrive through a branch that already exists and group themselves on day one. A menu a parent opens
belongs to the parent's surface, because that is the hand that reached it.

WHICH — an affordance that tunes a pie-menu category carries that category the way the menu names
it: root first, up the chain EA actually tuned, past the leaf no player ever sees named alone.
"""
import types

from ai_sim_mod import dynamic_actions

from .test_tool_executor import (
    _AOP,
    _all_entries,
    _execute_owned_action,
    _owner_snapshot,
    _runtime,
    _sim_info,
    _SimInstance,
    _snapshot,
)


def _category(name, parent=None):
    """One pie-menu category tuning, named and chained the way the shipped tuning is."""
    return type(name, (), {} if parent is None else {"_parent": parent})


def _affordance(category):
    """A tuned affordance that answers the one question the engine asks for its menu heading."""
    return type("Affordance", (), {
        "get_pie_menu_category": staticmethod(lambda **_parameters: category),
    })


def test_every_branch_names_the_surface_its_action_came_from(monkeypatch):
    class CheckCalendar:
        guid64 = 6101

    class ReadBook:
        guid64 = 6102

    class Grill:
        guid64 = 6103

    class Sim(_SimInstance):
        def potential_phone_interactions(self, _context):
            return iter((_AOP(CheckCalendar, self),))

    book = types.SimpleNamespace(
        id=7, catalog_name="Book", current_value=30, non_deletable_by_user=False,
        stack_count=lambda: 1,
    )
    book.potential_interactions = lambda _context: iter((_AOP(ReadBook, book),))
    grill = type("Grill", (), {"id": 8})()
    grill.potential_interactions = lambda _context: iter((_AOP(Grill, grill),))
    sim = Sim([])
    sim.inventory_component = (book,)
    aa, _te, _gt = _runtime(monkeypatch, objects=[grill])

    surfaces = {
        action["label"]: action["source"]
        for action in _all_entries(_snapshot(aa, _sim_info(sim), fresh=True))
    }

    # The same book is two different reaches: an affordance in the Sim's pockets, and a thing the
    # life panels can turn into money.
    assert surfaces == {
        "Check Calendar": "phone",
        "Read Book": "carrying",
        "Grill": "here",
        "Sell Book for §30": "life",
    }


def test_a_sub_menu_belongs_to_the_surface_its_parent_came_from(monkeypatch):
    class Dish:
        guid64 = 6202
        get_name = staticmethod(lambda _target, _context, dish=None: f"Order {dish}")

    class Order:
        guid64 = 6201

        @classmethod
        def potential_pie_menu_sub_interactions_gen(
                cls, target, _context, _scoring=None, **_parameters):
            return tuple(
                (_AOP(Dish, target, parameters={"dish": dish}), object())
                for dish in ("pizza", "sushi")
            )

    class Sim(_SimInstance):
        def potential_phone_interactions(self, _context):
            return iter((_AOP(Order, self),))

    sim = Sim([])
    _aa, _te, _gt = _runtime(monkeypatch)
    info = _sim_info(sim)
    actions, resolvers, _health = _owner_snapshot(dynamic_actions, info)
    parent = next(action for action in actions if action["label"] == "Order")
    dispatch_id = "00000000-0000-4000-8000-000000000401"

    assert parent["source"] == "phone"
    assert _execute_owned_action(
        dynamic_actions, info, resolvers[parent["id"]], dispatch_id,
    ) == {"status": "opened"}

    opened = dynamic_actions.consume_continuation(info, dispatch_id)

    # Ordering takeout is not suddenly something in the room because it took two hops.
    assert [
        (entry["label"], entry["source"]) for entry, _resolver in opened["entries"]
    ] == [("Order pizza", "phone"), ("Order sushi", "phone")]


def test_a_category_is_named_root_first_up_the_chain_the_engine_tuned():
    instrument = _category("pieMenuCategory_Instrument")
    play_song = _category("pieMenuCategory_Instrument_PlaySong", instrument)
    jazz = _category("pieMenuCategory_Instrument_PlaySong_Jazz", play_song)

    # The leaf alone would file one piano under a heading of its own, away from every other thing
    # that piano does. Every word here is load-bearing: none of the game's own category names
    # start with a capital P — they are all `pieMenuCategory_` — so a case-sensitive strip left
    # the agent reading "piemenucategory instrument", and `PlaySong` only becomes two words
    # because the CamelCase split runs before the underscores go.
    assert dynamic_actions._category_for(
        _affordance(jazz), {},
    ) == "instrument / play song / jazz"


def test_an_affordance_that_tunes_no_category_says_nothing():
    class Untuned:
        pass

    assert dynamic_actions._category_for(_affordance(None), {}) == ""
    assert dynamic_actions._category_for(Untuned, {}) == ""


def test_a_chain_that_never_ends_is_bounded_and_never_names_one_group_twice():
    alpha = _category("pieMenuCategory_Alpha")
    beta = _category("pieMenuCategory_Beta", alpha)
    alpha._parent = beta
    deep = _category("pieMenuCategory_Root")
    for step in range(6):
        deep = _category(f"pieMenuCategory_Step{step}", deep)

    assert dynamic_actions._category_for(_affordance(beta), {}) == "alpha / beta"
    assert dynamic_actions._category_for(
        _affordance(deep), {},
    ) == "step2 / step3 / step4 / step5"
