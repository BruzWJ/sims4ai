"""Dialog pickers become chained options, through ONE mechanism with no family in it.

"Cook…" does not open a pie sub-menu — it RUNS and reaches for a picker window that expects a row
choice. With no player there is nobody to answer it, so before this the agent could not see a
recipe at all, and a dispatched picker parked a modal nobody could close.

There is exactly one path, and it is the pie menu's own shape. OFFER: hold the interaction without
queueing it, let it build the dialog it answers with, read the rows off that dialog, throw it away.
ACT: push the picker itself with the reach for a window replaced, so the interaction's own run
builds the dialog with its own arguments, and answer that dialog the way a click does — store the
pick, respond OK, and let whichever handler the family registered do the family's work. Nothing
here knows what a recipe is, or an outfit, or a purchase.

Every double copies the shape decompiled from EA's shipped bytecode, so the suite cannot pass while
lying about the engine: the `flexmethod` descriptor whose branchless `__get__` makes both the class
and instance calls legal; `add_row`, which drops rows a dialog refuses and numbers the rest, which
is why rows are read off the dialog and never off the generator; the crafting run that prepares
state its own handler later reads and passes arguments only it knows; the container that holds
child pickers instead of rows and mints them in a builder that is not idempotent; the purchase
family that answers with definition ids; the auto-pick family whose run never reaches for a window
at all; and a dialog service that records what was left standing. Every test ends by asserting no
dialog leaked.
"""
import functools
import inspect
import itertools
import re
import sys
import types
from typing import ClassVar

import pytest
from ai_sim_mod import dispatch_coordinator, dynamic_actions, event_hooks

from .test_tool_executor import (
    _AOP,
    _enqueue_result,
    _EnqueueResult,
    _entries,
    _execute_batch,
    _ExecuteResult,
    _live_capture,
    _runtime,
    _sim_info,
    _SimInstance,
    _snapshot,
)

_OK = dynamic_actions._DIALOG_RESPONSE_OK
_CANCEL = dynamic_actions._DIALOG_RESPONSE_CANCEL

# sims4.utils.DEFAULT: the singleton a picker's own arguments default to.
_DEFAULT = object()

# ui.ui_dialog.UiDialogBase is decorated `@unique_id('dialog_id', 1)`, so a dialog carries its id
# from construction — long before anything would show it.
_DIALOG_IDS = itertools.count(1)


class _FlexMethod:
    """sims4.utils.flexmethod, copied instruction for instruction.

    Its `__get__` is branchless — there is no `if instance is None` guard, unlike the guard its
    sibling `blueprintmethod` does carry — so class access binds (owner, None) and instance access
    binds (type(obj), obj). Either way the caller's own positionals follow that pair.
    """

    __slots__ = ("__wrapped_method__",)

    def __init__(self, method):
        self.__wrapped_method__ = method

    def __get__(self, instance, owner):
        return functools.partial(self.__wrapped_method__, owner, instance)


class _BasePickerRow:
    """ui.ui_dialog_picker.BasePickerRow: option_id is None until a dialog assigns it."""

    def __init__(self, tag=None, is_enable=True, name=None, row_tooltip=None,
                 is_selected=False, option_id=None):
        self.option_id = option_id
        self.is_enable = is_enable
        self.name = name              # a localized-string hash in the real engine
        self.row_tooltip = row_tooltip
        self.tag = tag
        self.is_selected = is_selected

    def __repr__(self):
        return str(self.tag)


class _PurchasePickerRow(_BasePickerRow):
    """ui.ui_dialog_picker.PurchasePickerRow: a catalog definition, not a tag."""

    def __init__(self, def_id, **kwargs):
        super().__init__(**kwargs)
        self.def_id = def_id
        self.objects = ()


class _SimPickerRow(_BasePickerRow):
    """ui.ui_dialog_picker.SimPickerRow: its own domain id is the Sim's."""

    def __init__(self, sim_id, **kwargs):
        super().__init__(**kwargs)
        self.sim_id = sim_id


class _Dialog:
    """ui.ui_dialog_picker.UiDialogObjectPicker: rows in, exactly one accepted answer out."""

    def __init__(self, owner, **_kwargs):
        self.owner = owner
        self.dialog_id = next(_DIALOG_IDS)
        self.response = None
        self.picker_rows = []
        self.picked_results = []
        self.picked_def_ids = []
        self.picked_def_counts = []
        self._created_object_ids = []
        self.max_selectable_num = 1
        self.min_selectable = 1
        self.target_sim = None
        self.target = None
        self._listeners = []

    @property
    def accepted(self):
        # UiDialogOk.accepted is exact equality with OK, so a cancel is never accepted.
        return self.response == _OK

    @property
    def multi_select(self):
        return (self.min_selectable < 1 or self.max_selectable_num > 1
                or self.max_selectable_num == 0)

    def _validate_row(self, row):
        return isinstance(row, _BasePickerRow)

    def set_target_sim(self, target_sim):
        self.target_sim = target_sim

    def set_target(self, target):
        self.target = target

    def add_listener(self, listener):
        self._listeners.append(listener)

    def add_row(self, row):
        # The one filler in the game, and the only thing that ever numbers a row.
        if row is None or not self._validate_row(row):
            return
        if row.option_id is None:
            row.option_id = len(self.picker_rows)
        self.picker_rows.append(row)

    def pick_results(self, picked_results, control_ids=(), **_kwargs):
        offered = [row.option_id for row in self.picker_rows]
        if any(picked not in offered for picked in picked_results):
            return False
        self.picked_results = list(picked_results)
        self.control_ids = list(control_ids)
        return True

    def pick_definitions_ids_and_counts(
            self, picked_definitions=(), object_ids=(), picked_counts=(),
            ingredient_check=None):
        self.picked_def_ids = list(picked_definitions)
        self._created_object_ids = list(object_ids)
        self.picked_def_counts = list(picked_counts)
        self.ingredient_check = ingredient_check
        return True

    def get_result_rows(self):
        return [row for row in self.picker_rows if row.option_id in self.picked_results]

    def get_result_tags(self):
        return [row.tag for row in self.get_result_rows()]

    def get_single_result_tag(self):
        # The real one raises on a multi-select; the answer only ever picks one row.
        tags = self.get_result_tags()
        return tags[0] if tags else None

    def get_result_definitions_and_counts(self):
        return self.picked_def_ids, self.picked_def_counts

    def get_created_objects_ids(self):
        return self._created_object_ids

    def respond(self, response):
        self.response = response
        for listener in tuple(self._listeners):
            listener(self)
        return True

    def show_dialog(self, **kwargs):
        return sys.modules["services"].ui_dialog_service().dialog_show(self, **kwargs)


class _MultiDialog:
    """ui.ui_dialog_multi_picker.UiMultiPicker: it owns CHILD pickers and never owns rows.

    Its children exist only after `build_msg`, which is a pure builder and is not idempotent —
    running it twice mints a second set of children.
    """

    multi_select = False

    def __init__(self, owner, **_kwargs):
        self.owner = owner
        self.dialog_id = next(_DIALOG_IDS)
        self.response = None
        self._picker_dialogs = {}
        self._changes_made = False
        self.existing_text = None
        self.text_inputs = []
        self._listeners = []
        self.pickers = ()
        self.builds = 0

    @property
    def accepted(self):
        return self.response == _OK

    def set_target_sim(self, target_sim):
        self.target_sim = target_sim

    def set_target(self, target):
        self.target = target

    def add_listener(self, listener):
        self._listeners.append(listener)

    def add_row(self, row):
        raise AssertionError("a container holds child pickers, never rows")

    def build_msg(self, **_kwargs):
        self.builds += 1
        for build_child in self.pickers:
            interaction = build_child()
            dialog = _Dialog(self.owner)
            interaction._setup_dialog(dialog)
            dialog.add_listener(interaction._on_picker_selected)
            self._picker_dialogs[dialog.dialog_id] = dialog
        return self

    def _check_for_changes(self, dialog, choices):
        return any(
            row.is_selected is not (index in choices)
            for index, row in enumerate(dialog.picker_rows)
        )

    def multi_picker_result(self, response_proto):
        for picker_result in response_proto.picker_responses:
            dialog = self._picker_dialogs.get(picker_result.picker_id)
            if dialog is None:
                continue
            if not self._changes_made and self._check_for_changes(
                    dialog, picker_result.choices):
                self._changes_made = True
            dialog.pick_results(
                picked_results=picker_result.choices,
                control_ids=picker_result.control_ids,
            )
            dialog.respond(_OK)
        if self.existing_text and self.existing_text[1] != response_proto.text_input:
            self._changes_made = True
        self.on_text_input(text_input=response_proto.text_input)

    def on_text_input(self, text_input=""):
        self.text_inputs.append(text_input)

    def get_single_result_tag(self):
        return self.response == _OK and self._changes_made

    def get_result_tags(self):
        return self.get_single_result_tag()

    def respond(self, response):
        self.response = response
        for listener in tuple(self._listeners):
            listener(self)
        return True

    def show_dialog(self, **kwargs):
        return sys.modules["services"].ui_dialog_service().dialog_show(self, **kwargs)


class _DialogService:
    """The leak detector. `dialog_show` registers; any response closes and forgets."""

    def __init__(self):
        self._active_dialogs = {}

    def dialog_show(self, dialog, **_kwargs):
        self._active_dialogs[dialog.dialog_id] = dialog
        return dialog.dialog_id

    def dialog_respond(self, dialog_id, response):
        dialog = self._active_dialogs.get(dialog_id)
        if dialog is None:
            return False
        if dialog.respond(response):
            del self._active_dialogs[dialog_id]
        return True


def _base_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    raise NotImplementedError


class _PickerMixin:
    """interactions.base.picker_interaction.PickerSuperInteractionMixin."""

    picker_dialog = None
    pie_menu_option = None
    picker_rows_gen = _FlexMethod(_base_rows_gen)

    @classmethod
    def use_pie_menu(cls):
        return cls.pie_menu_option is not None

    @classmethod
    def potential_interactions(cls, target, _context, **parameters):
        # SuperInteraction.potential_interactions for a dialog-tuned picker: one ordinary AOP.
        yield _ImmediateAOP(cls, target, parameters=dict(parameters))

    def _show_picker_dialog(self, owner, **kwargs):
        # The shipped behaviour: suppressed only for pie-tuned pickers. Anything that lets a run
        # reach here unintercepted leaves a modal standing, and the tests will see it.
        if self.use_pie_menu():
            return None
        return self._create_dialog(owner, **kwargs).show_dialog()

    def _create_dialog(self, owner, target_sim=None, target=None, **kwargs):
        dialog = self.picker_dialog(owner)
        self._setup_dialog(dialog, **kwargs)
        dialog.set_target_sim(target_sim)
        dialog.set_target(target)
        dialog.add_listener(self._on_picker_selected)
        return dialog

    def _setup_dialog(self, dialog, **kwargs):
        for row in self.picker_rows_gen(self.target, self.context, **kwargs):
            dialog.add_row(row)

    def _on_picker_selected(self, dialog):
        if dialog.multi_select:
            self.on_multi_choice_selected(dialog.get_result_tags())
        else:
            self.on_choice_selected(dialog.get_single_result_tag())

    def on_choice_selected(self, _choice_tag, **_kwargs):
        raise NotImplementedError

    def on_multi_choice_selected(self, _choice_tags, **_kwargs):
        raise NotImplementedError


class _ImmediatePickerSI(_PickerMixin):
    """A picker super interaction: `immediate`, so its whole run happens inside the push."""

    guid64 = 7100
    allow_user_directed = True
    immediate = True
    picker_dialog = staticmethod(_Dialog)

    def __init__(self, aop=None, context=None, **kwargs):
        self.aop = aop
        self.target = getattr(aop, "target", None)
        self.context = context
        self.sim = getattr(context, "sim", None)
        self._kwargs = kwargs
        self._finishing_callbacks = []

    def register_on_finishing_callback(self, callback):
        self._finishing_callbacks.append(callback)

    def unregister_on_finishing_callback(self, callback):
        self._finishing_callbacks.remove(callback)

    def _run_interaction_gen(self, _timeline):
        # The whole run body of a plain dialog picker: reach for the picker, and nothing else.
        self._show_picker_dialog(self.sim, target_sim=self.sim, target=self.target)
        return True
        # NOT dead code: the unreachable yield is what makes this the generator EA iterates on
        # the timeline.
        if False:
            yield None


def _drive(interaction):
    """Run one interaction the way the engine's timeline does: iterate it to its return."""
    running = interaction._run_interaction_gen(None)
    if not hasattr(running, "send"):
        return running
    try:
        while True:
            next(running)
    except StopIteration as stopped:
        return stopped.value


class _ImmediateAOP(_AOP):
    """AffordanceObjectPair for an `immediate` affordance.

    `interaction_factory` constructs the interaction and does nothing else with it — no queue, no
    run — which is the same call a container makes for every child picker it builds.
    `test_and_execute` schedules `_run_gen` on a sub-timeline, simulates it to `now` and then
    drives `_exit`, so the interaction has already run AND exited by the time the enqueue result
    exists. Neither step records a finishing move.
    """

    def interaction_factory(self, context):
        return _ExecuteResult(
            True, self.affordance(self, context, **self.interaction_parameters),
        )

    def test_and_execute(self, context):
        if not self.test(context):
            return _enqueue_result(False)
        context.sim._execute_aop(self, context)
        interaction = self.affordance(self, context, **self.interaction_parameters)
        return _EnqueueResult(True, _ExecuteResult(_drive(interaction), interaction))


class _Recipe:
    """A crafting recipe: the row's tag, and where its name and identity come from."""

    def __init__(self, guid, name):
        self.guid64 = guid
        self.__name__ = name


class _OutfitCategory:
    """A sims4 enum member: a process-stable singleton whose repr is what a tuple shows."""

    def __init__(self, name):
        self._name = name

    def __repr__(self):
        return self._name


_GRILLED_CHEESE = _Recipe(9001, "recipe_grilled_cheese")
_GARDEN_SALAD = _Recipe(9002, "recipe_garden_salad")
_LOBSTER = _Recipe(9003, "recipe_lobster_thermidor")
_EVERYDAY = _OutfitCategory("EVERYDAY")
_FORMAL = _OutfitCategory("FORMAL")


class _CraftingPhase:
    """The real interaction the crafting handler pushes; only ITS drain leaves the Sim idle."""

    def __init__(self, recipe):
        self.recipe = recipe


def _crafting_rows_gen(cls, _inst, _target, _context, crafter=_DEFAULT, order_count=1,
                       **_kwargs):
    cls.row_calls.append((crafter, order_count))
    for recipe in (_GRILLED_CHEESE, _GARDEN_SALAD, _LOBSTER):
        yield _BasePickerRow(tag=recipe, is_enable=recipe not in cls.unaffordable)


class _StartCrafting(_ImmediatePickerSI):
    """Cook…: the flagship shape, and the reason the run has to be the thing that builds.

    Its run prepares state its own handler later reads, and passes arguments into the build that
    only the run can know. `crafter` and `order_count` carry defaults, so a build that supplies
    neither still works — which is exactly what the offer hop does.
    """

    guid64 = 7101
    pushed_continuations: ClassVar[list] = []
    unaffordable: ClassVar[set] = set()
    row_calls: ClassVar[list] = []
    crafter: ClassVar[object] = None
    picker_rows_gen = _FlexMethod(_crafting_rows_gen)

    def _set_orderers(self, sim):
        self.orderer_ids = [sim, sim]

    def _setup_dialog(self, dialog, crafter=_DEFAULT, order_count=1, **kwargs):
        for row in self.picker_rows_gen(
                self.target, self.context, crafter=crafter, order_count=order_count, **kwargs):
            dialog.add_row(row)

    def _run_interaction_gen(self, _timeline):
        self._set_orderers(self.sim)
        crafter = type(self).crafter or self.sim
        self._show_picker_dialog(
            crafter, target_sim=crafter, target=self.target,
            order_count=len(self.orderer_ids), crafter=crafter,
        )
        return True
        if False:
            yield None

    def on_choice_selected(self, choice_tag, **_kwargs):
        # The real handler reserves ingredients and pushes phase 1, reading the state the RUN
        # prepared — so a leaf that skipped the run would fail right here.
        type(self).pushed_continuations.append((choice_tag, len(self.orderer_ids)))
        self.context.sim.queue.append(_CraftingPhase(choice_tag))
        return True


def _outfit_rows_gen(cls, _inst, _target, _context, **_kwargs):
    for index, category in enumerate((_EVERYDAY, _FORMAL)):
        # OutfitPickerRow's tag is a plain (category, index) tuple, rebuilt on every
        # enumeration: equal across hops, never the same object.
        yield _BasePickerRow(tag=(category, index), is_enable=category in cls.wearable)


class _OutfitLike(_ImmediatePickerSI):
    """The outfit family: it overrides only the dialog handler, and never on_choice_selected."""

    guid64 = 7102
    chosen: ClassVar[list] = []
    wearable: ClassVar[list] = []
    picker_rows_gen = _FlexMethod(_outfit_rows_gen)

    def _on_picker_selected(self, dialog):
        # OutfitPickerSuperInteraction, entire: `if dialog.accepted: <actions>(get_result_tags())`.
        if dialog.accepted:
            type(self).chosen.append(dialog.get_result_tags())


def _sim_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    for sim_id, name in ((77001, "Bob"), (77002, "Eliza")):
        yield _SimPickerRow(sim_id=sim_id, tag=name)


class _SimPickerLike(_ImmediatePickerSI):
    """The Sim family: its rows carry a live Sim id of their own."""

    guid64 = 7103
    invited: ClassVar[list] = []
    picker_rows_gen = _FlexMethod(_sim_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        type(self).invited.append(choice_tag)
        return True


def _tuning_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    # A composite tag renders its own parts, and tuning spells those parts in CamelCase.
    for tag in ("GrilledCheese", "SPICY", "already spaced"):
        yield _BasePickerRow(tag=tag)


class _TuningTagLike(_ImmediatePickerSI):
    """A family whose rows are named by a tuning tag rather than an affordance."""

    guid64 = 7108
    picked: ClassVar[list] = []
    picker_rows_gen = _FlexMethod(_tuning_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        type(self).picked.append(choice_tag)
        return True


def _no_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    # MultiPickerInteraction.picker_rows_gen is literally `return ()`: the rows are the children's.
    return iter(())


def _guest_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    yield _BasePickerRow(tag="Bob")
    yield _BasePickerRow(tag="Eliza", is_selected=True)


def _duration_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    yield _BasePickerRow(tag="one night", is_selected=True)
    yield _BasePickerRow(tag="a week")


class _GuestPicker(_ImmediatePickerSI):
    """One child of a container: an ordinary picker nobody ever queued."""

    guid64 = 7104
    answered: ClassVar[list] = []
    picker_rows_gen = _FlexMethod(_guest_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        type(self).answered.append(("guest", choice_tag))
        return True


class _DurationPicker(_ImmediatePickerSI):
    guid64 = 7105
    picker_rows_gen = _FlexMethod(_duration_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        _GuestPicker.answered.append(("duration", choice_tag))
        return True


_CONTAINERS = []


def _stayover_dialog(owner, **kwargs):
    dialog = _MultiDialog(owner, **kwargs)
    _CONTAINERS.append(dialog)
    dialog.pickers = (
        lambda: _DurationPicker(None, _Context(owner)),
        lambda: _GuestPicker(None, _Context(owner)),
    )
    return dialog


class _MultiLike(_ImmediatePickerSI):
    """A container picker: its own generator yields nothing, because the rows are its children's."""

    guid64 = 7106
    settled: ClassVar[list] = []
    picker_dialog = staticmethod(_stayover_dialog)
    picker_rows_gen = _FlexMethod(_no_rows_gen)

    def _on_picker_selected(self, dialog):
        # MultiPickerInteraction._on_picker_selected: its single result tag is a BOOL.
        type(self).settled.append(dialog.get_single_result_tag())


def _catalog_dialog(owner, **kwargs):
    dialog = _Dialog(owner, **kwargs)
    # The attribute whose mere presence marks the money protocol, and whose value names it.
    dialog.use_dialog_pick_response = True
    return dialog


class _PurchaseLike(_ImmediatePickerSI):
    """The purchase family: it bypasses the row generator and answers with definition ids."""

    guid64 = 7107
    bought: ClassVar[list] = []
    picker_dialog = staticmethod(_catalog_dialog)

    def _setup_dialog(self, dialog, **_kwargs):
        for def_id in (4401, 4402):
            dialog.add_row(_PurchasePickerRow(def_id=def_id))

    def _on_picker_selected(self, dialog):
        definitions, counts = dialog.get_result_definitions_and_counts()
        type(self).bought.append((definitions, counts, dialog.get_created_objects_ids()))


class _ObjectPickerLike(_ImmediatePickerSI):
    """The auto-pick family: on a script push its own run picks and never reaches for a window."""

    guid64 = 7108
    auto_picked: ClassVar[list] = []
    picker_rows_gen = _FlexMethod(_sim_rows_gen)

    def _get_objects_gen(self, _target, _context):
        return iter(("a chair", "a stool"))

    def _run_interaction_gen(self, _timeline):
        # ObjectPickerInteraction._run_interaction_gen: the branch is taken whenever the source is
        # not the pie menu, and this mod always pushes with script intent.
        if self.context.source is not _Context.SOURCE_PIE_MENU:
            choices = list(self._get_objects_gen(self.target, self.context))
            if not choices:
                return False
            type(self).auto_picked.append(choices[0])
            self.context.sim.queue.append(choices[0])
            return True
        self._show_picker_dialog(self.sim, target_sim=self.sim, target=self.target)
        return True
        if False:
            yield None

    def on_choice_selected(self, _choice_tag, **_kwargs):
        return True


class _PieTunedPicker(_StartCrafting):
    """Pie-tuned: its rows already reach the menu as ordinary sub-interactions."""

    guid64 = 7109
    pie_menu_option = object()


def _broken_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    raise RuntimeError("row enumeration exploded")


class _BrokenPicker(_ImmediatePickerSI):
    guid64 = 7110
    picker_rows_gen = _FlexMethod(_broken_rows_gen)

    def on_choice_selected(self, _choice_tag, **_kwargs):
        return True


class _LeakyPicker(_ImmediatePickerSI):
    """A pack picker that opens a window of its own from inside its handler."""

    guid64 = 7111
    picker_rows_gen = _FlexMethod(_sim_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        # Every real handler guards like this, because a cancelled dialog answers with nothing.
        if choice_tag is None:
            return False
        self._create_dialog(self.sim).show_dialog()
        return True


class _EmptyPicker(_ImmediatePickerSI):
    """A picker whose dialog comes back with no rows at all: an empty menu, and nothing more."""

    guid64 = 7112
    picker_rows_gen = _FlexMethod(_no_rows_gen)

    def on_choice_selected(self, _choice_tag, **_kwargs):
        return True


class _NoDialogPicker(_ImmediatePickerSI):
    """A picker that answers with no dialog at all."""

    guid64 = 7113
    picker_rows_gen = _FlexMethod(_sim_rows_gen)

    def _create_dialog(self, _owner, **_kwargs):
        return None

    def on_choice_selected(self, _choice_tag, **_kwargs):
        return True


class _SpeechlessDialog(_Dialog):
    """A dialog that offers rows and exposes no way to store which one was picked."""

    pick_results = None
    pick_definitions_ids_and_counts = None


class _SpeechlessPicker(_ImmediatePickerSI):
    guid64 = 7114
    reached: ClassVar[list] = []
    picker_dialog = staticmethod(_SpeechlessDialog)
    picker_rows_gen = _FlexMethod(_sim_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        type(self).reached.append(choice_tag)
        return True


class _PreviewObject:
    """A display object a picker mints while building its rows, then owes the world back."""

    def __init__(self):
        self.destroyed_because = None

    def destroy(self, cause=None):
        self.destroyed_because = cause


class _PreviewPicker(_ImmediatePickerSI):
    """A picker that mints one preview object per row, the way the marketplace family does.

    `minted` records every object as the build yields its row, and `holders` records the list each
    interaction holds them on — both read AFTER the discard, which is the point.
    """

    guid64 = 7115
    minted: ClassVar[list] = []
    holders: ClassVar[list] = []

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._populated_objects = []
        _PreviewPicker.holders.append(self._populated_objects)

    def picker_rows_gen(self, _target, _context, **_kwargs):
        for name in ("a bracelet", "a pendant"):
            preview = _PreviewObject()
            self._populated_objects.append(preview)
            _PreviewPicker.minted.append(preview)
            yield _BasePickerRow(tag=name)

    def on_choice_selected(self, _choice_tag, **_kwargs):
        return True


class _FussyDialog(_Dialog):
    """A dialog that keeps only its own kind of row, and drops whatever else it is handed."""

    def _validate_row(self, row):
        return isinstance(row, _SimPickerRow)


def _mixed_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    yield _BasePickerRow(tag="a row this dialog refuses")
    yield _SimPickerRow(sim_id=77001, tag="Bob")
    yield _BasePickerRow(tag="another refused row")
    yield _SimPickerRow(sim_id=77002, tag="Eliza")


class _FussyPicker(_ImmediatePickerSI):
    guid64 = 7116
    picker_dialog = staticmethod(_FussyDialog)
    picker_rows_gen = _FlexMethod(_mixed_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        _SimPickerLike.invited.append(choice_tag)
        return True


# ---------------------------------------------------------------------------------------------
# A family this mod has never been told about: no probe below names it, no list contains it, and
# its handler is one no other double here uses. If the path is dynamic, it just works.
# ---------------------------------------------------------------------------------------------

class _ConstellationRow(_BasePickerRow):
    """A pack's own row class, with a domain id nothing in the mod has ever read."""

    def __init__(self, constellation_id, **kwargs):
        super().__init__(**kwargs)
        self.constellation_id = constellation_id


class _ConstellationDialog(_Dialog):
    """A pack's own dialog: it takes more than one selection, so it answers by tag LIST."""

    def __init__(self, owner, **kwargs):
        super().__init__(owner, **kwargs)
        self.max_selectable_num = 3

    def _validate_row(self, row):
        return isinstance(row, _ConstellationRow)


def _constellation_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    for index, name in enumerate(("Orion", "Cassiopeia", "The Bathtub")):
        yield _ConstellationRow(constellation_id=5500 + index, tag=name)


class _ConstellationPicker(_ImmediatePickerSI):
    """A stargazing picker from a pack that does not exist, answered by the multi handler."""

    guid64 = 7117
    charted: ClassVar[list] = []
    picker_dialog = staticmethod(_ConstellationDialog)
    picker_rows_gen = _FlexMethod(_constellation_rows_gen)

    def on_multi_choice_selected(self, choice_tags, **_kwargs):
        type(self).charted.append(list(choice_tags))
        return True


class _EchoPicker(_ImmediatePickerSI):
    """A handler that reaches for its picker all over again the moment it is answered."""

    guid64 = 7118
    echoes: ClassVar[list] = []
    picker_rows_gen = _FlexMethod(_sim_rows_gen)

    def on_choice_selected(self, choice_tag, **_kwargs):
        type(self).echoes.append(choice_tag)
        self._show_picker_dialog(self.sim, target_sim=self.sim, target=self.target)
        return True


class _ShowyPicker(_ImmediatePickerSI):
    """A handler that shows the very dialog it was just answered on."""

    guid64 = 7119
    handled: ClassVar[list] = []
    picker_rows_gen = _FlexMethod(_sim_rows_gen)

    def _on_picker_selected(self, dialog):
        type(self).handled.append(dialog.response)
        dialog.show_dialog()


class _SlotDialog(_MultiDialog):
    """A container that answers no child, and takes one value per child slot instead."""

    def __init__(self, owner, **kwargs):
        super().__init__(owner, **kwargs)
        self.slots = None

    def multi_picker_result(self, _response_proto):
        return None

    def pick_results(self, picked_results, **_kwargs):
        self.slots = list(picked_results)
        return True


def _shape_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    for def_id in (6601, 6602):
        yield _PurchasePickerRow(def_id=def_id)


def _metal_rows_gen(_cls, _inst, _target, _context, **_kwargs):
    yield _BasePickerRow(tag="gold", is_selected=True)
    yield _BasePickerRow(tag="tin")


class _ShapePicker(_ImmediatePickerSI):
    guid64 = 7120
    picker_rows_gen = _FlexMethod(_shape_rows_gen)

    def on_choice_selected(self, _choice_tag, **_kwargs):
        return True


class _MetalPicker(_ImmediatePickerSI):
    guid64 = 7121
    picker_rows_gen = _FlexMethod(_metal_rows_gen)

    def on_choice_selected(self, _choice_tag, **_kwargs):
        return True


def _slot_container(owner, **kwargs):
    dialog = _SlotDialog(owner, **kwargs)
    dialog.pickers = (
        lambda: _ShapePicker(None, _Context(owner)),
        lambda: _MetalPicker(None, _Context(owner)),
    )
    return dialog


class _SlotContainerPicker(_ImmediatePickerSI):
    """A container whose contract is one domain id per child, not one answer overall."""

    guid64 = 7122
    crafted: ClassVar[list] = []
    picker_dialog = staticmethod(_slot_container)
    picker_rows_gen = _FlexMethod(_no_rows_gen)

    def _on_picker_selected(self, dialog):
        type(self).crafted.append(dialog.slots)


class _RowLeaf(_StartCrafting):
    """The engine's own generated row leaf: a picker already bound to one single choice."""

    guid64 = 7123
    picker_row_data = object()


class _PlainAffordance:
    guid64 = 7150
    allow_user_directed = True


class _Station:
    """The object the picker hangs off; given an affordance it also offers it to the menu."""

    def __init__(self, ident=8800, affordance=None):
        self.id = ident
        self.affordance = affordance

    def potential_interactions(self, _context):
        if self.affordance is None:
            return iter(())
        return iter((_ImmediateAOP(self.affordance, self, parameters={}),))


class _Context:
    """interactions.context.InteractionContext, reduced to what a picker run reads."""

    SOURCE_PIE_MENU = object()

    def __init__(self, sim=None, source=None):
        self.sim = sim
        self.source = source


def _picker_game(monkeypatch, objects=()):
    """The mod under test, with the engine's dialog service stubbed at its real path."""
    _StartCrafting.pushed_continuations = []
    _StartCrafting.unaffordable = {_LOBSTER}
    _StartCrafting.row_calls = []
    _StartCrafting.crafter = None
    _OutfitLike.chosen = []
    _OutfitLike.wearable = [_EVERYDAY, _FORMAL]
    _SimPickerLike.invited = []
    _GuestPicker.answered = []
    _MultiLike.settled = []
    _PurchaseLike.bought = []
    _ObjectPickerLike.auto_picked = []
    _ConstellationPicker.charted = []
    _SpeechlessPicker.reached = []
    _ShowyPicker.handled = []
    _PreviewPicker.minted = []
    _PreviewPicker.holders = []
    del _CONTAINERS[:]
    _EchoPicker.echoes = []
    _SlotContainerPicker.crafted = []
    service = _DialogService()

    aa, te, gt = _runtime(monkeypatch, objects=objects)

    monkeypatch.setattr(
        sys.modules["services"], "ui_dialog_service", lambda: service, raising=False,
    )
    _live_capture(monkeypatch, aa, te)
    return types.SimpleNamespace(aa=aa, te=te, gt=gt, service=service)


@pytest.fixture
def picker_runtime(monkeypatch):
    runtime = _picker_game(monkeypatch)
    yield runtime
    assert runtime.service._active_dialogs == {}


def _expand(affordance, target=None, sim=None, source="here"):
    """Run the offer hop exactly as execute() does, and return its rows."""
    aop = _ImmediateAOP(affordance, target or _Station(), parameters={})
    return dynamic_actions._picker_menu(
        {"aop": aop, "label": "Choose", "source": source},
        _Context(sim or _SimInstance([])),
    )


def _act(dispatch_id, action_id, reason):
    return {
        "id": dispatch_id,
        "name": "act",
        "args": {"action_id": action_id, "reason": reason, "preempt": False},
    }


def _dispatch(index):
    return f"00000000-0000-4000-8000-{300 + index:012d}"


def _request(index):
    return f"00000000-0000-4000-8000-{40 + index:012d}"


def _act_row(runtime, resolver, sim, index=0):
    """Drive the act hop for one offered row, exactly as execute() does."""
    return dynamic_actions._push_picker_row(
        _sim_info(sim), sim, resolver, _dispatch(index), {"preempt": False},
        runtime.gt.generation(), 7, lambda operation: operation(),
    )


def _first_row(affordance, sim, label=None):
    """Offer one picker's rows against a live Sim and return the chosen resolver."""
    menu = _expand(affordance, sim=sim)
    for entry, resolver in menu["entries"]:
        if label is None or entry["label"] == label:
            return entry, resolver
    raise AssertionError(f"no row labelled {label!r}")


# --- the offer hop ---------------------------------------------------------------------------


def test_a_recipe_picker_expands_into_rows_without_ever_showing_a_dialog(picker_runtime):
    menu = _expand(_StartCrafting)

    labels = [entry["label"] for entry, _resolver in menu["entries"]]
    assert labels == ["Recipe Grilled Cheese", "Recipe Garden Salad"]     # the disabled row is not offered
    assert menu["health"]["status"] == "ready"
    # Nothing ran and nothing was shown, so nothing could have opened a window.
    assert picker_runtime.service._active_dialogs == {}
    assert _StartCrafting.pushed_continuations == []
    # The build supplied no arguments of its own, so the picker's own defaults filled them in.
    assert _StartCrafting.row_calls == [(_DEFAULT, 1)]


def test_the_rows_belong_to_the_surface_their_parent_was_reached_through(picker_runtime):
    # A row is a leaf of the thing that offered it, not a place of its own: a recipe under a
    # fridge is still the room, and a picker the phone opened is still the phone.
    menu = _expand(_StartCrafting, source="phone")

    assert [entry["source"] for entry, _resolver in menu["entries"]] == ["phone", "phone"]
    assert picker_runtime.service._active_dialogs == {}


def test_the_rows_are_read_off_the_dialog_the_picker_built_not_off_its_generator(picker_runtime):
    # This dialog keeps only its own kind of row and silently drops the rest, and it is the one
    # that numbers what survives. Reading the generator would have offered rows that do not exist.
    menu = _expand(_FussyPicker)

    assert [entry["label"] for entry, _r in menu["entries"]] == ["Bob", "Eliza"]
    assert picker_runtime.service._active_dialogs == {}


def test_the_row_generator_is_called_on_a_live_interaction_not_on_the_bare_class(picker_runtime):
    bound = []

    def _probe_rows_gen(cls, inst, target, context, **kwargs):
        bound.append((cls, inst, target, context, kwargs))
        yield _BasePickerRow(tag=_GRILLED_CHEESE)

    probe = type("_Probe", (_ImmediatePickerSI,), {
        "guid64": 7201,
        "picker_rows_gen": _FlexMethod(_probe_rows_gen),
        "on_choice_selected": lambda _self, _tag, **_kwargs: True,
    })
    station = _Station()

    _expand(probe, station)

    # The descriptor prepends (owner, instance) with no None-check; the interaction the offer hop
    # holds is what binds, so `inst` is that live interaction and the target is its own.
    (cls, inst, target, _context, kwargs) = bound[0]
    assert cls is probe and isinstance(inst, probe)
    assert target is station and inst.target is station
    assert kwargs == {}


def test_a_containers_children_are_minted_once_however_often_it_is_read(picker_runtime):
    container = _stayover_dialog(_SimInstance([]))

    _children, first = dynamic_actions._picker_choices(container)
    _children, second = dynamic_actions._picker_choices(container)

    # Its builder is not idempotent — running it again mints a second set of children — so the
    # second read finds the children already there and leaves them alone.
    assert container.builds == 1
    assert [row.tag for _host, row in first] == ["one night", "a week", "Bob", "Eliza"]
    assert [row.tag for _host, row in second] == [row.tag for _host, row in first]
    assert len(container._picker_dialogs) == 2


def test_a_purchase_picker_offers_the_definitions_its_own_setup_added(picker_runtime):
    menu = _expand(_PurchaseLike)

    # It never calls the row generator at all: the rows are built straight onto the dialog, and
    # a definition carries no words of its own, so each is named by where it sits.
    assert [entry["label"] for entry, _r in menu["entries"]] == ["Choice 1", "Choice 2"]


def test_a_picker_that_builds_no_dialog_is_left_to_the_engine(picker_runtime):
    # Nothing was built, so there is nothing to choose from and nothing to answer: the parent
    # stays the ordinary action it already was.
    assert _expand(_NoDialogPicker) is None
    assert _expand(_PieTunedPicker) is None
    assert _expand(_PlainAffordance) is None


def test_a_dialog_that_comes_back_empty_is_an_empty_menu(picker_runtime):
    with pytest.raises(ValueError, match="no available choices"):
        _expand(_EmptyPicker)


def test_broken_row_enumeration_fails_the_pick_instead_of_hanging(picker_runtime):
    with pytest.raises(ValueError, match="picker expansion failed"):
        _expand(_BrokenPicker)

    assert picker_runtime.service._active_dialogs == {}


def test_the_offer_destroys_every_preview_object_the_build_created(picker_runtime):
    sim = _SimInstance([])
    menu = _expand(_PreviewPicker, sim=sim)

    assert [entry["label"] for entry, _r in menu["entries"]] == ["A Bracelet", "A Pendant"]
    # The build minted one object per row and the discard released every one of them.
    held = _PreviewPicker.holders
    assert held and all(populated == [] for populated in held)

    assert _act_row(picker_runtime, menu["entries"][0][1], sim) == {"status": "acted"}

    # And the act hop builds the same rows again, so it releases them again.
    assert len(held) == 2 and all(populated == [] for populated in held)


# --- the act hop -----------------------------------------------------------------------------


def test_a_row_runs_the_family_handler_the_family_itself_registered(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_StartCrafting, sim, "Recipe Garden Salad")

    result = _act_row(picker_runtime, resolver, sim)

    assert result == {"status": "acted"}
    # The handler ran off a real answered dialog, and it read the state its own RUN prepared —
    # which is only true because the leaf let that run drive the build.
    assert _StartCrafting.pushed_continuations == [(_GARDEN_SALAD, 2)]
    assert [phase.recipe for phase in sim.queue] == [_GARDEN_SALAD]
    assert picker_runtime.service._active_dialogs == {}


def test_the_act_builds_with_the_arguments_only_the_run_can_know(picker_runtime):
    sim = _SimInstance([])
    _StartCrafting.crafter = "the chef"
    _entry, resolver = _first_row(_StartCrafting, sim, "Recipe Grilled Cheese")
    _StartCrafting.row_calls = []

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # The offer hop built with the picker's own defaults; the act hop built with what the run
    # computed and passed, which no caller outside that run could have supplied.
    assert _StartCrafting.row_calls == [("the chef", 2)]


def test_a_family_that_only_overrides_the_dialog_handler_takes_the_same_path(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_OutfitLike, sim, "(FORMAL, 1)")

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # It never implements on_choice_selected at all; responding fired what it did register.
    assert _OutfitLike.chosen == [[(_FORMAL, 1)]]
    assert picker_runtime.service._active_dialogs == {}


def test_a_sim_row_is_named_by_its_own_live_identity(picker_runtime):
    sim = _SimInstance([])
    entry, resolver = _first_row(_SimPickerLike, sim, "Eliza")

    assert resolver["row"] == ["row", "Eliza"]        # the tag is a stable value of its own
    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}
    assert _SimPickerLike.invited == ["Eliza"]
    assert entry["id"] == _first_row(_SimPickerLike, sim, "Eliza")[0]["id"]


def test_a_tuning_tag_is_spelled_into_words_without_mangling_what_already_reads(picker_runtime):
    """The model picks by reading the label, so a tuning tag has to arrive as words.

    Only the CamelCase case needs splitting. A SHOUTED enum name is not CamelCase, and a tag that
    already contains a space was written for a human — splitting either one corrupts it.
    """
    menu = _expand(_TuningTagLike, sim=_SimInstance([]))

    assert [entry["label"] for entry, _resolver in menu["entries"]] == [
        "Grilled Cheese",       # CamelCase is split into words
        "SPICY",                # a shouted enum name is not CamelCase, so it is left intact
        "Already Spaced",       # a spaced tag is never re-split, only cased up
    ]


def test_a_catalog_row_is_named_by_its_definition_not_by_where_it_sits(picker_runtime):
    """A purchase row carries no tag at all, so its definition is the only stable identity.

    Falling back to the ordinal would still round-trip whenever the catalog happens to rebuild in
    the same order, and would silently buy the wrong object the moment it does not.
    """
    menu = _expand(_PurchaseLike, sim=_SimInstance([]))
    idents = [resolver["row"] for _entry, resolver in menu["entries"]]

    assert idents == [["row", 4401], ["row", 4402]]


def test_a_container_answers_its_own_children_and_then_itself(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_MultiLike, sim, "Bob")

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # The child that owns the row was answered with it; every other child kept the selection it
    # was built with, which is what the container compares against.
    assert _GuestPicker.answered == [("duration", "one night"), ("guest", "Bob")]
    # And the container's own handler saw that something really changed.
    assert _MultiLike.settled == [True]
    # A container that also collects free text is handed back exactly the text it already held,
    # so no row answer is ever mistaken for one an operator typed.
    assert [container.text_inputs for container in _CONTAINERS] == [[], [""]]
    assert picker_runtime.service._active_dialogs == {}


def test_a_purchase_picker_answers_with_definition_ids_and_counts(picker_runtime):
    sim = _SimInstance([])
    menu = _expand(_PurchaseLike, sim=sim)
    _entry, resolver = menu["entries"][1]

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # The definition channel carried the choice, and no object id was invented for it: the
    # engine's own handler is what creates anything.
    assert _PurchaseLike.bought == [([4402], [1], [])]
    assert picker_runtime.service._active_dialogs == {}


def test_a_novel_picker_family_the_mod_was_never_taught_is_answered_the_same_way(picker_runtime):
    sim = _SimInstance([])
    menu = _expand(_ConstellationPicker, sim=sim)

    assert [entry["label"] for entry, _r in menu["entries"]] == [
        "Orion", "Cassiopeia", "The Bathtub",
    ]
    _entry, resolver = menu["entries"][2]

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # Its own dialog class, its own row class, its own domain id, and a handler no other picker
    # here uses — answered without one line about any of them.
    assert _ConstellationPicker.charted == [["The Bathtub"]]
    assert picker_runtime.service._active_dialogs == {}


def test_the_auto_pick_family_falls_through_to_a_plain_dispatch(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_ObjectPickerLike, sim, "Bob")

    result = _act_row(picker_runtime, resolver, sim)

    # Its own run never reaches for a window on a script push, so there is no dialog and nothing
    # to answer — the push is an ordinary dispatch and the engine resolves the choice itself.
    assert result == {"status": "acted"}
    assert _ObjectPickerLike.auto_picked == ["a chair"]
    assert sim.queue == ["a chair"]
    assert picker_runtime.service._active_dialogs == {}


def test_a_row_that_went_away_between_the_two_hops_settles_gone(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_StartCrafting, sim, "Recipe Garden Salad")
    # The live game changed its mind between offering and acting.
    _StartCrafting.unaffordable = {_LOBSTER, _GARDEN_SALAD}

    result = _act_row(picker_runtime, resolver, sim)

    assert result == {"status": "gone"}
    assert _StartCrafting.pushed_continuations == []
    assert sim.queue == []
    assert picker_runtime.service._active_dialogs == {}
    # And the dispatch was forgotten, so it cannot block this Sim's later completions.
    assert dispatch_coordinator.register(
        _dispatch(0), _sim_info(sim), "again", picker_runtime.gt.generation(), 7,
    ) is True


def test_a_dialog_with_no_way_to_store_a_pick_is_refused_honestly(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_SpeechlessPicker, sim, "Bob")

    result = _act_row(picker_runtime, resolver, sim)

    assert result["status"] == "failed"
    assert result["error"] == "picker exposes no way to answer this choice"
    # And nothing was fired blind: a dialog that took no pick is never responded to.
    assert _SpeechlessPicker.reached == []
    assert picker_runtime.service._active_dialogs == {}


def test_a_container_that_answers_by_slot_takes_one_value_per_child(picker_runtime):
    sim = _SimInstance([])
    menu = _expand(_SlotContainerPicker, sim=sim)
    _entry, resolver = menu["entries"][1]        # the second definition of the first child

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # One value per child, in the order the container built them: the chosen child answers with
    # its row's own domain id, and the other keeps the row it was built selected on.
    assert _SlotContainerPicker.crafted == [[6602, 0]]
    assert picker_runtime.service._active_dialogs == {}


def test_a_handler_that_reaches_for_another_window_gets_none(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_EchoPicker, sim, "Bob")

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # One dispatch answers one row: the second reach built nothing, so the handler ran once.
    assert _EchoPicker.echoes == ["Bob"]
    assert picker_runtime.service._active_dialogs == {}


def test_the_dialog_this_owner_builds_can_never_be_shown(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_ShowyPicker, sim, "Bob")

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # Its handler showed the very dialog it was answered on, and no modal reached the game — so
    # no sweep had to cancel one, and the handler ran exactly once.
    assert _ShowyPicker.handled == [_OK]
    assert picker_runtime.service._active_dialogs == {}


def test_a_row_leaf_is_never_expanded_into_a_menu_again(picker_runtime):
    # The engine generates these for a pie-tuned picker and they subclass their parent, so the
    # build alone would loop forever; an affordance bound to one row is a leaf, not a menu.
    assert dynamic_actions._is_dialog_picker(_RowLeaf) is False
    assert _expand(_RowLeaf) is None


def test_a_modal_a_handler_opened_for_itself_is_closed_on_the_way_out(picker_runtime):
    sim = _SimInstance([])
    _entry, resolver = _first_row(_LeakyPicker, sim, "Bob")

    assert _act_row(picker_runtime, resolver, sim) == {"status": "acted"}

    # Nothing this owner builds is ever shown, but a handler reaching past it still gets swept.
    assert picker_runtime.service._active_dialogs == {}


def test_no_modal_survives_a_push_that_raised(picker_runtime, monkeypatch):
    """The push re-raises on purpose; a window opened before it must still be swept."""
    service = picker_runtime.service
    stray = _Dialog(types.SimpleNamespace(sim_id=4242))
    sim = _SimInstance([])
    _entry, resolver = _first_row(_StartCrafting, sim, "Recipe Grilled Cheese")

    def _explode(*_args, **_kwargs):
        service.dialog_show(stray)          # a handler opened its window...
        raise RuntimeError("engine refused mid-push")

    monkeypatch.setattr(dynamic_actions.queued_actions, "push_exact_aop", _explode)
    with pytest.raises(RuntimeError):
        _act_row(picker_runtime, resolver, sim)

    # ...and the sweep still ran, because it is in `finally`.
    assert service._active_dialogs == {}
    assert stray.response == _CANCEL


def test_a_stray_modal_is_swept_whoever_the_engine_named_as_its_owner(picker_runtime):
    """EA opens pickers owned by the target — a board, an object — not only by the actor."""
    service = picker_runtime.service
    sim_info = _SimInstance([])
    sim_info.sim_id = 4242
    owned_by_a_board = _Dialog(types.SimpleNamespace(id=99, definition="GigBoard"))
    a_container = _MultiDialog(types.SimpleNamespace(id=100))
    service.dialog_show(owned_by_a_board)
    service.dialog_show(a_container)

    dynamic_actions._answer_stray_dialogs()

    # Filtering on the acting Sim would have skipped exactly these windows and reported success,
    # and a container holds no rows at all — it is found by what it does hold.
    assert service._active_dialogs == {}
    assert owned_by_a_board.response == _CANCEL
    assert a_container.response == _CANCEL


# --- one path --------------------------------------------------------------------------------


_PICKER_PATH = (
    "_picker_row_label", "_is_dialog_picker", "_capability", "_picker_interaction", "_build_picker",
    "_picker_choices", "_picker_row_ident", "_store_pick", "_child_picks", "_slot_pick",
    "_answer_dialog", "_release", "_answer_picker", "_picker_menu", "_picker_leaf",
    "_push_picker_row",
)


def test_the_picker_path_has_no_engine_class_to_branch_on():
    source = "".join(
        inspect.getsource(getattr(dynamic_actions, name)) for name in _PICKER_PATH
    )

    # Nothing is imported to compare an affordance or a dialog against, nothing is matched by
    # name, and the one type test asks only whether an affordance is a class at all.
    assert "import " not in source
    assert "issubclass" not in source
    assert source.count("isinstance(") == source.count("isinstance(affordance, type)") == 1
    # `__name__` appears only as a quoted key handed to getattr — a way to READ the words a tag
    # shows, never an identity to branch on.
    assert source.count("__name__") == source.count('"__name__"') == 2
    # And no family is named anywhere, in code or in a comment.
    named = [
        family for family in (
            "recipe", "outfit", "purchase", "sell", "career", "aspiration", "skill", "trait",
            "cas", "jewelry", "marketplace", "crafting", "cook", "stereo", "social",
        )
        if re.search(rf"\b{family}\b", source, re.I)
    ]
    assert named == []


# --- the public path -------------------------------------------------------------------------


def _open_picker(runtime, info, label, index=0):
    """Drive the public tool path onto the offered picker parent and return the opened batch."""
    parent = next(
        action for action in _entries(_snapshot(runtime.aa, info), "dynamic")
        if action["label"] == label
    )
    dispatch_id = _dispatch(index)
    opened = _execute_batch(
        runtime.te,
        [_act(dispatch_id, parent["id"], "choose")],
        info,
        request_id=_request(index),
    )
    assert opened["results"] == {dispatch_id: {"status": "opened"}}
    return opened


def test_the_public_path_opens_a_picker_dispatches_a_row_and_wakes_on_the_real_drain(monkeypatch):
    sim = _SimInstance([])
    runtime = _picker_game(monkeypatch, objects=[_Station(affordance=_StartCrafting)])
    info = _sim_info(sim)
    emitted = []
    monkeypatch.setattr(
        event_hooks,
        "emit_queue_idle",
        lambda sim_info=None, caused_by=None, caused_by_label=None, delivered=None:
            emitted.append((caused_by, caused_by_label)) or delivered(True) or True,
    )

    opened = _open_picker(runtime, info, "Start Crafting")
    rows = _entries(opened["idle_state"], "dynamic")

    # The parent is a choice, not an act: it dispatched nothing and left no window behind.
    assert [row["label"] for row in rows] == ["Recipe Grilled Cheese", "Recipe Garden Salad"]
    assert sim._pushed == []
    assert sim.queue == []
    assert runtime.service._active_dialogs == {}
    # The rows rode back on the continuation this dispatch registered, and it is spent.
    assert dynamic_actions._continuations == {}
    assert _dispatch(0) not in runtime.aa._receipt_callbacks

    acted = _execute_batch(
        runtime.te, [_act(_dispatch(1), rows[0]["id"], "cook it")], info,
        request_id=_request(1),
    )

    assert acted["results"] == {_dispatch(1): {"status": "acted"}}
    # The row's answer ran the engine's own handler, which queued the real crafting phase — so
    # the body is busy and no menu comes back with the result.
    assert _StartCrafting.pushed_continuations == [(_GRILLED_CHEESE, 2)]
    assert [phase.recipe for phase in sim.queue] == [_GRILLED_CHEESE]
    assert acted["idle_state"] is None
    assert runtime.service._active_dialogs == {}

    runtime.aa.after_receipt(_dispatch(1), has_idle_state=False)
    dispatch_coordinator.poll_on_sim_thread(runtime.gt.generation())
    assert emitted == []                    # the crafting phase is still running

    sim.queue.clear()
    dispatch_coordinator.poll_on_sim_thread(runtime.gt.generation())

    assert emitted == [(_dispatch(1), "Recipe Grilled Cheese")]


def test_a_row_the_public_path_offered_settles_gone_when_the_game_changes_its_mind(monkeypatch):
    sim = _SimInstance([])
    runtime = _picker_game(monkeypatch, objects=[_Station(affordance=_StartCrafting)])
    info = _sim_info(sim)
    opened = _open_picker(runtime, info, "Start Crafting")
    row = _entries(opened["idle_state"], "dynamic")[0]

    _StartCrafting.unaffordable = {_LOBSTER, _GRILLED_CHEESE}
    stale = _execute_batch(
        runtime.te, [_act(_dispatch(1), row["id"], "cook it")], info,
        request_id=_request(1),
    )

    assert stale["results"] == {_dispatch(1): {"status": "gone"}}
    assert _StartCrafting.pushed_continuations == []
    assert sim.queue == []
    assert runtime.service._active_dialogs == {}
    # Nothing was dispatched, so the choices come straight back.
    assert _entries(stale["idle_state"], "dynamic")[0]["label"] == "Start Crafting"


class _PreviewChildContainer(_ImmediatePickerSI):
    """A container whose CHILD mints the preview objects — the owner is not the interaction."""

    guid64 = 7131
    picker_rows_gen = _FlexMethod(_no_rows_gen)

    def picker_dialog(self, owner, **kwargs):
        dialog = _MultiDialog(owner, **kwargs)
        dialog.pickers = (lambda: _PreviewPicker(None, _Context(owner)),)
        return dialog

    def _on_picker_selected(self, _dialog):
        return True


def test_preview_objects_minted_by_a_child_are_returned_too(picker_runtime):
    """A container's children mint their own; the sweep must reach them, not just the parent.

    An offer hop answers nothing, so without this the objects would pile up in the player's world
    every time the agent looked at a menu.
    """
    _expand(_PreviewChildContainer)

    assert _PreviewPicker.minted, "the child must mint preview objects"
    assert all(obj.destroyed_because is not None for obj in _PreviewPicker.minted), (
        "objects minted by a child dialog's own interaction must be destroyed too"
    )


def test_answering_a_container_returns_its_childrens_preview_objects_too(picker_runtime):
    """The act hop rebuilds the whole container, children and all, so it owes them all back."""
    sim = _SimInstance([])
    _entry, resolver = _first_row(_PreviewChildContainer, sim)
    del _PreviewPicker.minted[:]          # forget the offer hop; judge the act hop alone
    _act_row(picker_runtime, resolver, sim)

    assert _PreviewPicker.minted, "the act hop must rebuild the child that mints them"
    assert all(obj.destroyed_because is not None for obj in _PreviewPicker.minted), (
        "a child's preview objects must be destroyed when the act hop discards its dialog"
    )


def test_an_open_dialog_is_the_whole_menu_and_nothing_else(picker_runtime, monkeypatch):
    """While a window is open, the only thing a Sim can do is answer it.

    In the game a picker is MODAL: the phone, the inventory, the fridge across the room — none of
    it is reachable until the window is answered. Offering those alongside the rows would be a
    menu no player could ever see, and it invites the agent to wander off mid-choice and strand
    the window it opened.

    The rule is per-continuation and owner-agnostic: whichever owner opened the window owns the
    WHOLE menu until it closes, and every other owner contributes nothing. Nothing here knows what
    a picker or a recipe is — an owner that answers a continuation is simply exclusive.
    """
    import ai_sim_mod.available_actions as aa
    import ai_sim_mod.dialog_events as dialog_events

    sim = _SimInstance([])
    info = _sim_info(sim)
    sources = dynamic_actions._sc.capture_decision_sources(info)

    # A stand-in for the OTHER owner, so this pins the merge contract rather than whatever that
    # owner happens to enumerate in a stub world.
    other = (
        {"id": "f" * 64, "label": "Keep it", "source": "dialog", "category": "choice"},
        {"dialog_id": 1, "response_id": 10004, "label": "Keep it"},
    )
    monkeypatch.setattr(dialog_events, "snapshot", lambda *_a, **_k: {
        "entries": [other], "health": {"status": "ready", "reasons": []},
    })

    # It really is offered when nothing of ours is open — otherwise this could pass by the
    # stand-in never being reachable at all.
    idle = aa.snapshot(info, sources, fresh=True)
    assert [e["label"] for e in idle["available_actions"]["dialog"]["entries"]] == ["Keep it"]

    # Now one dynamic window is standing, opened by this exact dispatch.
    dispatch_id = "11111111-1111-4111-8111-111111111111"
    rows = dynamic_actions._picker_menu(
        {"aop": _ImmediateAOP(_StartCrafting, _Station(), parameters={}),
         "label": "Cook", "source": "here"},
        _Context(sim),
    )
    dynamic_actions._register_continuation(info, dispatch_id, rows)

    during = aa.snapshot(info, sources, fresh=True, continuation_id=dispatch_id)

    assert during["available_actions"]["dynamic"]["entries"], "the rows must still be offered"
    assert during["available_actions"]["dialog"]["entries"] == [], (
        "an open window is the whole menu: no other owner may sit beside it"
    )
