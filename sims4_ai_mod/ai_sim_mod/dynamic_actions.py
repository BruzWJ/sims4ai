# Python 3.7 stdlib only.
#
"""Dynamic game-authored actions, from exact tested AOPs through execution."""

import hashlib
import json
import math
import re

from . import dispatch_coordinator, queued_actions
from . import sim_context as _sc
from .queued_actions import result as _result  # the one owner-result envelope

OWNER = "dynamic"
# There is no cap on what the agent may reach. There used to be — 60 objects, 40 actions — and it
# fired on 26 of 26 recorded snapshots, so every menu the Sim ever saw had been silently cut by
# raw proximity. That was forced by FLATTENING: printing every leaf of every object made a list
# so long it had to be chopped. A screen is now one line per thing, and everything under it is one
# hop away, so there is nothing left to bound.

_MAX_PICKER_ROWS = 100
_DIALOG_RESPONSE_OK = 10001
_DIALOG_RESPONSE_CANCEL = 10002

_CATEGORY_PREFIX = "piemenucategory_"
# EA's own deepest category chain is three; the cap is what stops a modded one unrolling into
# the prompt, and what makes even a chain that points at itself finish.
_MAX_CATEGORY_DEPTH = 4
_continuations = {}


def after_receipt(dispatch_id, has_idle_state):
    """A result receipt belongs only to this owner's registered native dispatch."""
    dispatch_coordinator.acknowledge(
        dispatch_id, has_idle_state=has_idle_state,
    )


def abandon_receipt(dispatch_id):
    """Discard a native dispatch whose tool result can no longer be acknowledged."""
    dispatch_coordinator.abandon(dispatch_id)


def tracks_receipt(result):
    """Only a dispatched interaction owns a receipt; "opened" ran nothing."""
    return isinstance(result, dict) and result.get("status") == "acted"


def _stable_id(kind, ident):
    return hashlib.sha256(
        ("dynamic|%s|%s" % (kind, ident)).encode("utf-8")
    ).hexdigest()


def _persistent_ident(value):
    """A live-game identity, or None when the choice cannot be represented exactly."""
    if value is None:
        return ["none"]
    if hasattr(value, "sim_info"):
        try:
            return ["sim", int(_sc.wire_sim_id(value.sim_info))]
        except (TypeError, ValueError):
            return None
    if hasattr(value, "sim_id"):
        try:
            return ["sim", int(_sc.wire_sim_id(value))]
        except (TypeError, ValueError):
            return None
    try:
        ident = value.id
        if ident is not None:
            return ["object", int(ident)]
    except Exception:
        pass
    return None


def _canonical(value, seen=None):
    """Losslessly encode stable parameters; reject process-local fallback identities."""
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("non-finite interaction parameter")
        return ["float", value.hex()]
    if isinstance(value, bytes):
        return ["bytes", value.hex()]

    if seen is None:
        seen = set()
    marker = id(value)
    if marker in seen:
        raise ValueError("cyclic interaction parameter")
    seen.add(marker)
    try:
        guid = _sc.tuning_guid(value)
        if guid is not None:
            return ["tuning", guid]
        persistent = _persistent_ident(value)
        if persistent is not None:
            return persistent
        if all(hasattr(value, attr) for attr in ("type", "group", "instance")):
            return ["resource", int(value.type), int(value.group), int(value.instance)]
        if isinstance(value, dict):
            pairs = [[_canonical(key, seen), _canonical(item, seen)]
                     for key, item in value.items()]
            pairs.sort(key=lambda pair: json.dumps(
                pair[0], sort_keys=True, separators=(",", ":")
            ))
            return ["dict", pairs]
        if isinstance(value, (list, tuple)):
            kind = "tuple" if isinstance(value, tuple) else "list"
            return [kind, [_canonical(item, seen) for item in value]]
        if isinstance(value, (set, frozenset)):
            items = [_canonical(item, seen) for item in value]
            items.sort(key=lambda item: json.dumps(
                item, sort_keys=True, separators=(",", ":")
            ))
            return ["set", items]
    finally:
        seen.remove(marker)
    raise ValueError("unencodable interaction parameter")


def _canonical_json(value):
    return json.dumps(
        _canonical(value), ensure_ascii=True, sort_keys=True, separators=(",", ":")
    )


def _aop_parameters(aop):
    """A lossless kwargs snapshot, or None when the AOP cannot be retained exactly."""
    try:
        parameters = dict(aop.interaction_parameters)
    except Exception:
        return None
    if any(not isinstance(key, str) for key in parameters):
        return None
    try:
        _canonical(parameters)
    except Exception:
        return None
    return parameters


def _aop_identity(aop):
    """Mirror the engine AOP equivalence contract with stable live identities."""
    try:
        cls = type(aop)
        module = cls.__module__
        name = getattr(cls, "__qualname__", None) or cls.__name__
        affordance_guid = _sc.tuning_guid(aop.affordance)
        target_ident = _persistent_ident(aop.target)
        parameters = _aop_parameters(aop)
        if (not isinstance(module, str) or not module
                or not isinstance(name, str) or not name
                or affordance_guid is None or target_ident is None
                or parameters is None):
            return None
        return [
            [module, name],
            affordance_guid,
            target_ident,
            _canonical(parameters),
            _canonical(aop.super_affordance),
            _canonical(aop.super_interaction),
        ]
    except Exception:
        return None


def _render_menu_text(value):
    try:
        rendered = str(value)
        if rendered and "0x" not in rendered and len(rendered) < 60:
            return rendered
    except Exception:
        pass
    return None


def _label_for(affordance, target, parameters, context):
    """Render the native parameter-aware name, then display name, then tuning name."""
    try:
        get_name = getattr(affordance, "get_name", None)
        if callable(get_name):
            # Native parameters distinguish recipes, recipients, styles, and other leaves.
            rendered = _render_menu_text(get_name(
                target, context, **parameters
            ))
            if rendered is not None:
                return rendered
    except Exception:
        pass
    try:
        dn = getattr(affordance, "display_name", None)
        if dn is not None:
            try:
                s = _render_menu_text(dn(target) if callable(dn) else dn)
            except Exception:
                s = None
            if s is not None:
                return s
    except Exception:
        pass
    name = getattr(affordance, "__name__", None) or affordance.__class__.__name__
    name = name.replace("SuperInteraction", "").replace("MixerInteraction", "").replace("Interaction", "")
    name = re.sub(r"(?<!^)(?=[A-Z])", " ", name)          # CamelCase -> spaced
    name = name.replace("_", " ").strip()
    return name.title() if name else "Do something"


def describe(aop, context, source="here"):
    """Derive one descriptor from the exact offered or witnessed engine AOP.

    `source` is the surface the Sim reached this through — which `_gather` branch the game handed
    it over from — because that is what a player's own hand does: the phone, its pockets, the map,
    or the room in front of it. A witnessed act came through no branch at all: it is something
    happening in the room, which is "here".
    """
    if context is None:
        raise ValueError("affordance description requires an exact context")
    identity = _aop_identity(aop)
    if identity is None:
        raise ValueError("affordance description has no canonical identity")
    affordance = aop.affordance
    target = aop.target
    parameters = _aop_parameters(aop)
    if parameters is None:
        raise ValueError("affordance description has no canonical parameters")
    return {
        "id": _stable_id(
            "affordance",
            json.dumps(identity, sort_keys=True, separators=(",", ":")),
        ),
        "label": _label_for(affordance, target, parameters, context),
        "target": _friendly_target(target),
        "source": source,
        "category": _category_for(affordance, parameters),
        "commodities": _commodities_for(affordance),
    }


def describe_executed(interaction):
    """Validate and describe the exact AOP that produced one running interaction."""
    try:
        aop = interaction.aop
        affordance = interaction.affordance
        target = interaction.target
        context = interaction.context
        if (affordance is not aop.affordance or target is not aop.target
                or context is None):
            return None
        aop_parameters = _aop_parameters(aop)
        interaction_parameters = dict(interaction.interaction_parameters)
        if (aop_parameters is None
                or any(not isinstance(key, str) for key in interaction_parameters)
                or _canonical_json(aop_parameters)
                != _canonical_json(interaction_parameters)):
            return None
        return describe(aop, context)
    except Exception:
        return None


def _category_name(category):
    """One category's own words, without the engine's own tuning prefix."""
    name = str(getattr(category, "__name__", None) or category)
    if name.lower().startswith(_CATEGORY_PREFIX):
        name = name[len(_CATEGORY_PREFIX):]
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", name)   # ChatEmail -> Chat Email
    return name.replace("_", " ").strip().lower()


def _category_chain(affordance, parameters):
    """The pie-menu categories this affordance sits under, root first, as a LIST.

    The tree is the point. `pieMenuCategory_Instrument_PlaySong_Jazz` is a child of "Play Song",
    which is a child of "Instrument" — three levels a player walks one at a time. Joining them
    into one breadcrumb and emitting every leaf at once is what buried a piano's whole menu in a
    flat list and then let the cap chop it; the chain is kept so the levels stay levels.
    """
    names = []
    try:
        category = affordance.get_pie_menu_category(**parameters)
        seen = set()
        for _depth in range(_MAX_CATEGORY_DEPTH):
            if category is None or id(category) in seen:
                break                     # tuning is data, and data can point back at itself
            seen.add(id(category))
            name = _category_name(category)
            if name:
                names.append(name)
            category = getattr(category, "_parent", None)
    except Exception:
        return []
    # Root first, and a child that only extends its parent's name says the new part only.
    chain = []
    parent = ""
    for name in reversed(names):
        chain.append(name[len(parent) + 1:] if name.startswith(parent + " ") else name)
        parent = name
    return [step for step in chain if step]


def _category_for(affordance, parameters):
    """Where a LEAF came from, as one readable path. Navigation uses `_category_chain`."""
    return " / ".join(_category_chain(affordance, parameters))


def _commodities_for(affordance):
    """Map advertised commodity flags into the shared motive-key space."""
    out = set()
    try:
        flags = getattr(affordance, "commodity_flags", None) or ()
        for c in flags:
            name = _sc.motive_key(c)
            if name:
                out.add(name)
    except Exception:
        pass
    return sorted(out)


def _mark_incomplete(scan_state, reason="scan_incomplete"):
    if scan_state is not None:
        scan_state["complete"] = False
        if reason not in scan_state["reasons"]:
            scan_state["reasons"].append(reason)


def _health(scan_state):
    """One scan's wire health: partial the moment any reason was recorded."""
    return {
        "status": "ready" if scan_state["complete"] else "partial",
        "reasons": list(scan_state["reasons"]),
    }


def _iter_interaction_pairs(obj, context, scan_state=None):
    """Extract only the top-level AOPs from one engine-authored interaction menu."""
    gen = getattr(obj, "potential_interactions", None)
    if gen is not None:
        try:
            for aop in gen(context):
                yield aop.affordance, aop.target, aop
            return
        except Exception:
            _mark_incomplete(scan_state, "potential_interactions_failed")
    else:
        _mark_incomplete(scan_state, "potential_interactions_unavailable")


def _phone_reachable(sim):
    """Whether this Sim may use a phone at all — the engine's own question, asked its own way.

    Every OTHER surface gates itself: you cannot interact with a fridge that is not there, and
    `aop.test(context)` decides the rest. The phone has no such implicit gate, because in the game
    it is a UI button rather than a thing the Sim owns — so EA gates it separately, and
    `generate_phone_choices` (server_commands/interaction_commands.py) runs exactly this loop
    BEFORE it will enumerate anything:

        resolver = SingleSimResolver(sim.sim_info)
        for phone_test in PhoneTuning.DISABLE_PHONE_TESTS:
            if phone_test.test(resolver):      # any test passing DISABLES the phone
                <return the disabled tooltip, and never enumerate>

    Skipping it is why an infant was offered "Phone Open Dialog Bills": the per-affordance test
    passes — paying bills has no age requirement of its own — and the thing an infant actually
    lacks is a phone. `ui_commands.test_phone_notifications` runs the same loop, so the engine
    asks this twice and we asked it never.

    FAILS CLOSED. A build without PhoneTuning, without the test list, or a test that raises, all
    mean "no phone surface" — offering an action the Sim cannot take is worse than offering none.
    """
    try:
        from event_testing.resolver import SingleSimResolver
        from sims.phone_tuning import PhoneTuning

        resolver = SingleSimResolver(sim.sim_info)
        for phone_test in PhoneTuning.DISABLE_PHONE_TESTS:
            if phone_test.test(resolver):
                return False
        return True
    except Exception:
        return False


def _phone_pairs(sim, context, scan_state=None):
    """Yield the native carried phone menu, independently of nearby objects."""
    if not _phone_reachable(sim):
        # Not a degraded scan: this Sim genuinely has no phone, exactly as the game decides it.
        return
    gen = getattr(sim, "potential_phone_interactions", None)
    if gen is None:
        _mark_incomplete(scan_state, "phone_menu_unavailable")
        return
    try:
        for aop in gen(context):
            yield aop.affordance, aop.target, aop
    except Exception:
        _mark_incomplete(scan_state, "phone_menu_failed")


def _terrain_navigation_choice(sim, destination, scan_state=None):
    """Discover and retain one exact engine-authored terrain AOP."""
    try:
        import services
        from objects.terrain import TerrainPoint
        from routing import SurfaceIdentifier, SurfaceType
        from server.pick_info import PickType
        from server_commands.sim_commands import (
            CommandTuning,
            _build_terrain_interaction_target_and_context,
        )
        from sims4.math import Vector3

        semantic_id = str(destination["semantic_id"])
        position = destination["position"]
        if isinstance(position, (list, tuple)):
            position = Vector3(*position)
        level = int(destination["level"])
        surface = SurfaceIdentifier(
            services.current_zone_id(), level, SurfaceType.SURFACETYPE_WORLD
        )
        target, terrain_context = _build_terrain_interaction_target_and_context(
            sim, position, surface, PickType.PICK_TERRAIN, TerrainPoint
        )
        pick = getattr(terrain_context, "pick", None)
        group_id = getattr(terrain_context, "group_id", None)
        if (target is None or pick is None or group_id is None
                or getattr(pick, "target", None) is not target):
            _mark_incomplete(scan_state, "navigation_aop_unavailable")
            return None
        aop = CommandTuning.TERRAIN_GOHERE_AFFORDANCE.generate_aop(
            target, terrain_context
        )
        exact_target = getattr(aop, "target", None)
        identity = _aop_identity(aop)
        context = queued_actions.interaction_context(
            sim, False, pick=pick, group_id=group_id,
        )
        if exact_target is not target or identity is None or context is None:
            _mark_incomplete(scan_state, "navigation_aop_unavailable")
            return None
        try:
            if not aop.test(context):
                return None
        except Exception:
            _mark_incomplete(scan_state, "navigation_affordance_test_failed")
            return None
        action_id = _stable_id(
            "navigate", _canonical_json([semantic_id, identity]),
        )
        label = str(destination["label"])
        entry = {
            "id": action_id,
            "label": label,
            "target": str(destination["target_label"]),
            "source": "go",
            "category": "navigation",
            "commodities": [],
        }
        resolver = {
            "kind": "navigate",
            "aop": aop,
            "pick": pick,
            "group_id": group_id,
            "label": label,
        }
        return entry, resolver
    except Exception:
        _mark_incomplete(scan_state, "navigation_aop_unavailable")
        return None


def _proximity_sorted(objs, sim):
    """Sort known positions nearest-first; unknown positions sink to the end."""
    sim_pos = getattr(sim, "position", None)
    try:
        sx, sz = float(sim_pos.x), float(sim_pos.z)
    except Exception:
        return objs

    def _d2(o):
        p = getattr(o, "position", None)
        try:
            dx = float(p.x) - sx
            dz = float(p.z) - sz
            return dx * dx + dz * dz
        except Exception:
            return float("inf")

    try:
        return sorted(objs, key=_d2)
    except Exception:
        return objs


def _gather(sources):
    """Build this owner's ordered descriptors and resolvers on the Sim thread.

    Each branch below names the surface it enumerates — phone, carrying, go, here — and every
    entry carries that name, so the menu groups the way a hand does instead of arriving as one
    flat hundred-row list. It is not a catalogue of actions: a new pack's additions come back
    through the very branch that already asked the game for them.
    """
    entries = []
    seen = set()
    state = {"complete": True, "reasons": []}
    sim = sources["sim"]
    if sim is None:
        return entries, {
            "status": "unavailable", "reasons": ["sim_unavailable"],
        }

    inventory_items = sources["inventory_items"]
    if not sources["inventory_complete"]:
        _mark_incomplete(state, "inventory_scan_failed")
    context = queued_actions.interaction_context(sim, False)

    # One openable line per (surface, target, top category) — the level a player would click —
    # holding everything beneath it. Insertion order is preserved, so proximity still leads.
    levels = {}

    def _record(affordance, target, aop, source):
        if (aop is None
                or affordance is not getattr(aop, "affordance", None)
                or target is not getattr(aop, "target", None)):
            _mark_incomplete(state, "affordance_binding_changed")
            return
        pair = _prepare_choice(context, aop, state, source)
        if pair is None:
            return
        entry, resolver = pair
        # NOTHING is flattened onto this screen. What a player clicks is a THING — an object, a
        # person, the phone in their pocket — and its menu opens from there; the categories inside
        # it open again. So every offered action sits under the thing it belongs to, and the agent
        # walks in exactly as many steps as a hand would.
        key = (source, entry["target"])
        bucket = levels.get(key)
        if bucket is None:
            bucket = {
                "kind": "level", "source": source, "target": entry["target"],
                "label": entry["target"] or source, "depth": 0, "members": [],
            }
            levels[key] = bucket
        bucket["members"].append((resolver.get("chain") or (), entry, resolver))

    if context is None:
        _mark_incomplete(state, "interaction_context_unavailable")
    else:
        try:
            for affordance, target, aop in _phone_pairs(sim, context, state):
                _record(affordance, target, aop, "phone")
            for item in inventory_items:
                for affordance, target, aop in _iter_interaction_pairs(
                        item, context, state):
                    _record(affordance, target, aop, "carrying")
            location = sources["location"]
            if not location["complete"]:
                _mark_incomplete(state, "location_map_incomplete")
            for destination in location["targets"]:
                choice = _terrain_navigation_choice(sim, destination, state)
                if choice is None:
                    continue
                entry, resolver = choice
                if entry["id"] not in seen:
                    entries.append((entry, resolver))
                    seen.add(entry["id"])
        except Exception:
            _mark_incomplete(state, "aop_scan_failed")

    if context is not None:
        try:
            # The Sim is simply the first thing in the room. Nothing is counted and nothing is cut:
            # each thing costs ONE line, so the whole room fits, and what a thing offers is one hop
            # below it.
            if not sources["objects_complete"]:
                _mark_incomplete(state, "nearby_object_scan_failed")
            nearest = _proximity_sorted(
                [obj for obj in sources["objects"] if obj is not sim],
                sim,
            )
            for obj in (sim, *nearest):
                for affordance, target, aop in _iter_interaction_pairs(
                        obj, context, state):
                    _record(affordance, target, aop, "here")
        except Exception:
            _mark_incomplete(state, "aop_scan_failed")

    # A level that offers ONE choice is not a level. The phone is the case that proves it: every
    # phone action targets the Sim carrying it, so "the thing" is the same for all of them and
    # naming it would cost a hop that a player never spends — they take the phone out and see its
    # categories. Where a source has many things (a room full of objects), the thing IS the level.
    # This is a property of the tree, not a fact about any surface.
    by_source = {}
    for (source, _target), bucket in levels.items():
        by_source.setdefault(source, []).append(bucket)
    for buckets in by_source.values():
        if len(buckets) == 1:
            promoted = _level_menu(buckets[0])
            if promoted is not None:
                for entry, resolver in promoted["entries"]:
                    if entry["id"] in seen:
                        continue
                    seen.add(entry["id"])
                    entries.append((entry, resolver))
                continue
        for bucket in buckets:
            action_id = _stable_id("level", _canonical_json(
                [bucket["source"], bucket["target"], bucket["label"], bucket["depth"]],
            ))
            if action_id in seen:
                continue
            seen.add(action_id)
            entries.append((
                {
                    "id": action_id,
                    "label": bucket["label"],
                    # EMPTY on purpose: a level IS the thing, it does not point at one. Naming a
                    # target here made the renderer print the object as a section heading and then
                    # again as the only line under it.
                    "target": "",
                    "source": bucket["source"],
                    # A level is not filed under anything else; it IS the filing.
                    "category": "",
                    "commodities": [],
                },
                bucket,
            ))
    return entries, _health(state)


def _friendly_target(obj):
    try:
        si = getattr(obj, "sim_info", None)
        if si is not None:
            _sc.wire_sim_id(si)
            return ("%s %s" % (
                getattr(si, "first_name", ""),
                getattr(si, "last_name", ""),
            )).strip()
        return obj.__class__.__name__
    except Exception:
        return ""


def snapshot(sim_info, sources):
    """Return this owner's descriptors and opaque resolvers."""
    try:
        entries, health = _gather(sources)
        return {"entries": entries, "health": health}
    except Exception:
        return {
            "entries": [],
            "health": {"status": "unavailable", "reasons": ["dynamic_action_scan_failed"]},
        }


def _submenu(prepared, context):
    """Expand one revalidated parent into its exact immediate native children."""
    aop = prepared["aop"]
    affordance = aop.affordance
    parameters = _aop_parameters(aop)
    if parameters is None:
        raise ValueError("pie menu parent parameters are unavailable")
    generator = getattr(
        affordance, "potential_pie_menu_sub_interactions_gen", None,
    )
    if generator is None:
        return None
    try:
        potentials = tuple(generator(
            aop.target,
            context,
            None,
            **parameters
        ) or ())
    except Exception as error:
        raise ValueError("pie menu expansion failed: %s" % error) from None
    if not potentials:
        return None

    state = {"complete": True, "reasons": []}
    entries = []
    seen = set()
    for potential in potentials:
        try:
            leaf, _score = potential
            pair = _prepare_choice(context, leaf, state, prepared["source"])
        except Exception:
            _mark_incomplete(state, "pie_menu_entry_unavailable")
            continue
        if pair is None:
            continue
        entry, resolver = pair
        if entry["id"] in seen:
            continue
        entries.append((entry, resolver))
        seen.add(entry["id"])
    if not entries:
        raise ValueError("pie menu has no available actions")
    return {"entries": entries, "health": _health(state)}


def _is_dialog_picker(affordance):
    """Does invoking this affordance answer with a picker dialog somebody has to fill in?

    Capability probes only, never a name: `_create_dialog` is the one build every picker performs
    and `picker_dialog` is the tunable it builds from, so a pack's brand-new picker matches the
    first time it appears. An affordance already bound to one row is a leaf rather than a menu,
    and a pie-tuned picker's rows already reach the menu as ordinary sub-interactions.
    """
    if not isinstance(affordance, type):
        return False
    try:
        if not callable(getattr(affordance, "_create_dialog", None)):
            return False
        if getattr(affordance, "picker_dialog", None) is None:
            return False
        if getattr(affordance, "picker_row_data", None) is not None:
            return False
        use_pie_menu = getattr(affordance, "use_pie_menu", None)
        if callable(use_pie_menu) and use_pie_menu():
            return False
        return True
    except Exception:
        return False


def _capability(target, name, *args, **kwargs):
    """Drive one named capability if this object exposes it; only an explicit False refuses."""
    method = getattr(target, name, None)
    if not callable(method):
        return False
    try:
        return method(*args, **kwargs) is not False
    except Exception:
        return False


def _picker_interaction(aop, context):
    """Hold one interaction of this exact AOP without queueing it.

    The engine's own factory, and the very call a multi-picker makes for each child picker it
    builds and never runs: it constructs the interaction and does nothing else with it.
    """
    try:
        result = aop.interaction_factory(context)
        return getattr(result, "interaction", None) if result else None
    except Exception:
        return None


def _build_picker(interaction, owner, kwargs):
    """Build the dialog this interaction answers with, and never show it.

    `_create_dialog` fills the rows exactly as a player's own click does and ends by registering
    the interaction's own handler as the dialog's listener. Showing is a separate statement
    nothing here reaches, so the dialog is never registered with the game and no window exists to
    close, whatever happens next.
    """
    dialog = interaction._create_dialog(owner, **kwargs)
    if dialog is not None:
        try:
            dialog.show_dialog = lambda *_args, **_kwargs: None
        except Exception:
            pass
    return dialog


def _picker_choices(dialog):
    """Every row a built dialog offers, paired with the dialog that owns it.

    One container holds its rows itself; another holds child dialogs that do and fills them from
    its own message builder — which builds without distributing, and would double the children if
    it ran twice. Which container this is, is read off the object rather than assumed.
    """
    rows = getattr(dialog, "picker_rows", None)
    if rows is not None:
        return (), [(dialog, row) for row in tuple(rows)]
    children = getattr(dialog, "_picker_dialogs", None)
    if children is None:
        return (), []
    if not children:
        build = getattr(dialog, "build_msg", None)
        if callable(build):
            build()
    children = tuple(children.values())
    choices = []
    for child in children:
        for row in tuple(getattr(child, "picker_rows", None) or ()):
            choices.append((child, row))
    return children, choices


def _picker_row_ident(row, index):
    """A row identity that survives re-opening the same picker.

    A row that carries a live identity — a Sim, an object, a piece of tuning, a catalog
    definition — keeps it across both hops. Anything else is named by where it sits in the picker
    its own generator just rebuilt, which is also how the engine numbers an unnamed row.
    """
    for name in ("tag", "def_id", "sim_id", "object_id", "zone_id"):
        # Read inside the try: any of these can be a property that raises on this build.
        try:
            value = getattr(row, name, None)
            if value is not None:
                return ["row", _canonical(value)]
        except Exception:
            continue
    return ["ordinal", index]


def _picker_row_label(row, index, target, parameters, context):
    """A readable label. `row.name` is a localized-string hash, so the TAG carries the words."""
    tag = getattr(row, "tag", None)
    if tag is None:
        # A row whose choice is a catalog definition carries no words at all: it is named by
        # where it sits, which is the same handle the answer uses.
        return "Choice %d" % (index + 1)
    try:
        affordance = getattr(tag, "affordance", None)
        if affordance is None:
            continuation = getattr(tag, "continuation", None)
            if continuation:
                affordance = getattr(next(iter(continuation)), "affordance", None)
        if affordance is not None:
            return _label_for(affordance, target, parameters, context)
    except Exception:
        pass
    for read in (
        # A tag that is a piece of tuning is named by that tuning; one that carries real text
        # says so itself; then the tag, because a composite tag renders its own parts, which the
        # name of its class would hide; and only then what kind of thing it is at all.
        lambda: getattr(tag, "__name__", None),
        lambda: getattr(tag, "name", None),
        lambda: tag,
        lambda: getattr(type(tag), "__name__", None),
    ):
        try:
            value = read()
        except Exception:
            continue
        if value is None or callable(value):
            continue
        rendered = _render_menu_text(value)
        if rendered:
            cleaned = str(rendered).strip()
            # SHOUTED enum names are not CamelCase, and neither is anything already spaced.
            if not cleaned.isupper() and " " not in cleaned:
                cleaned = re.sub(r"(?<!^)(?=[A-Z])", " ", cleaned)
            cleaned = cleaned.replace("_", " ").strip()
            if cleaned:
                return cleaned.title() if cleaned.islower() else cleaned
    return "Choice %d" % (index + 1)


def _store_pick(dialog, row):
    """Store one row on its own dialog, through every channel that dialog exposes.

    The channels write disjoint fields — option ids here, definition ids and counts there — and
    every handler reads back only the fields it knows about, so feeding all of them is what
    replaces knowing which protocol this particular dialog speaks.
    """
    stored = False
    option_id = getattr(row, "option_id", None)
    if option_id is not None:
        stored = _capability(dialog, "pick_results", picked_results=[option_id]) or stored
    definition = getattr(row, "def_id", None)
    if definition is not None:
        stored = _capability(
            dialog, "pick_definitions_ids_and_counts",
            picked_definitions=[definition], picked_counts=[1],
        ) or stored
    return stored


def _child_picks(children, host, row):
    """One choice list per child dialog: ours on the child that owns the row, theirs elsewhere.

    A container's answer is one pick per child, and the pick a child already carries is whatever
    its own rows were built selected — the very thing a container compares against to decide that
    anything changed at all.
    """
    picks = []
    for child in children:
        if child is host:
            option_id = getattr(row, "option_id", None)
            picks.append([] if option_id is None else [option_id])
            continue
        picks.append([
            candidate.option_id
            for candidate in tuple(getattr(child, "picker_rows", None) or ())
            if getattr(candidate, "is_selected", False)
            and candidate.option_id is not None
        ])
    return picks


def _slot_pick(child, pick, host, row):
    """The one value a slot-answering container expects from one child: a domain id, or none."""
    if child is host:
        definition = getattr(row, "def_id", None)
        if definition is not None:
            return definition
    return pick[0] if pick else 0


class _ChildAnswer:
    """One child picker's answer, in the shape a container reads back: ids in, nothing else."""

    def __init__(self, picker_id, choices):
        self.picker_id = picker_id
        self.choices = choices
        self.control_ids = []


class _ContainerAnswer:
    """Every child's answer at once, which is the only answer a container accepts."""

    def __init__(self, picker_responses, text_input):
        self.picker_responses = picker_responses
        self.text_input = text_input


def _answer_dialog(root, children, host, row):
    """Answer the built dialog with one row, exactly as a player's own click does.

    A container answers its own children — the same two calls per child the engine makes for a
    real answer — while a container that answers by slot takes one value per child instead; which
    of those this is, is read off the object. Whatever is still unanswered is answered here, and
    responding is what fires the listener the build registered. That listener is the family's own
    handler: everything family-shaped happens inside it, and none of it is known here.
    """
    stored = _store_pick(host, row)
    if children:
        picks = _child_picks(children, host, row)
        # Hand back the text the container already holds, so answering its rows can never read
        # as an edit to a field no row could have filled in.
        existing = getattr(root, "existing_text", None) or ("", "")
        stored = _capability(root, "multi_picker_result", _ContainerAnswer(
            [
                _ChildAnswer(getattr(child, "dialog_id", None), pick)
                for child, pick in zip(children, picks)
            ],
            existing[1] if len(existing) > 1 else "",
        )) or stored
        stored = _capability(root, "pick_results", picked_results=[
            _slot_pick(child, pick, host, row)
            for child, pick in zip(children, picks)
        ]) or stored
    if not stored:
        return False
    answered = False
    for dialog in (host, root):
        # A container that answered its own children already responded for them; responding twice
        # would run one family's handler twice.
        if getattr(dialog, "response", None) is None:
            answered = _capability(dialog, "respond", _DIALOG_RESPONSE_OK) or answered
    return answered


def _release(interaction, dialogs):
    """Destroy whatever building this picker created; an unanswered build must cost nothing.

    One thing is ever created while rows are built: an interaction can mint a preview object per
    row and hold it on itself. The engine's own handler releases them exactly this way when it
    answers, so probing for them covers the answered build and the abandoned one alike — and a
    container's children are reached through the handlers its own build registered.
    """
    owners = [interaction]
    for dialog in dialogs:
        for listener in tuple(getattr(dialog, "_listeners", None) or ()):
            owner = getattr(listener, "__self__", None)
            if owner is not None and not any(owner is known for known in owners):
                owners.append(owner)
    for owner in owners:
        created = getattr(owner, "_populated_objects", None)
        if not created:
            continue
        for obj in tuple(created):
            try:
                obj.destroy(cause="sims4ai discarded a picker it never showed")
            except Exception:
                continue
        try:
            del created[:]
        except Exception:
            pass


def _answer_picker(interaction, owner, kwargs, ident):
    """Build the picker this interaction asked for, answer it with one row, and discard it.

    Empty when the row was answered; otherwise why it was not. The dialog is built with the very
    arguments the interaction's own run passed, because only that run knows them.
    """
    dialogs = []
    try:
        root = _build_picker(interaction, owner, kwargs)
        if root is None:
            return "gone"
        dialogs.append(root)
        children, choices = _picker_choices(root)
        dialogs.extend(children)
        for index, (host, row) in enumerate(choices):
            if _picker_row_ident(row, index) != ident:
                continue
            if not getattr(row, "is_enable", False):
                break
            if _answer_dialog(root, children, host, row):
                return ""
            return "picker exposes no way to answer this choice"
        return "gone"
    except Exception as error:
        return "picker answer failed: %s" % error
    finally:
        _release(interaction, dialogs)


def _picker_menu(prepared, context):
    """Expand one revalidated picker into its rows, without ever showing the dialog they live in.

    The pie menu's own shape: ask the parent what it offers, hand every child back as an ordinary
    entry, dispatch nothing. The rows come off the dialog the picker itself builds, because that
    build is the only thing in the game that numbers a row — and the number is the answer.
    """
    aop = prepared["aop"]
    affordance = aop.affordance
    if not _is_dialog_picker(affordance):
        return None
    parameters = _aop_parameters(aop)
    if parameters is None:
        raise ValueError("picker parameters are unavailable")
    parent = _aop_identity(aop)
    if parent is None:
        raise ValueError("picker parent has no canonical identity")
    interaction = _picker_interaction(aop, context)
    if interaction is None:
        # Nothing to build a picker on, so this affordance is an ordinary act after all.
        return None
    state = {"complete": True, "reasons": []}
    entries = []
    seen = set()
    dialogs = []
    try:
        owner = getattr(interaction, "sim", None)
        dialog = _build_picker(interaction, owner, {
            "target_sim": owner, "target": getattr(interaction, "target", None),
        })
        if dialog is None:
            # It answers with no dialog, so there is nothing to choose from and nothing to
            # answer: the parent stays the ordinary action it already was.
            return None
        dialogs.append(dialog)
        children, choices = _picker_choices(dialog)
        dialogs.extend(children)
        if len(choices) > _MAX_PICKER_ROWS:
            _mark_incomplete(state, "picker_row_cap")
        for index, (_host, row) in enumerate(choices[:_MAX_PICKER_ROWS]):
            # The engine folds every test it ran for this row into this one flag.
            if not getattr(row, "is_enable", False):
                continue
            ident = _picker_row_ident(row, index)
            action_id = _stable_id("picker", _canonical_json([parent, ident]))
            if action_id in seen:
                continue
            label = _picker_row_label(row, index, aop.target, parameters, context)
            entries.append((
                {
                    "id": action_id,
                    "label": label,
                    "target": _friendly_target(aop.target),
                    "source": prepared["source"],
                    "category": _category_for(affordance, parameters),
                    "commodities": _commodities_for(affordance),
                },
                # The row rides back as its identity, not as itself: the dialog it came from is
                # discarded here, and the one the act builds is the one that gets answered.
                {"kind": "picker", "aop": aop, "row": ident, "label": label},
            ))
            seen.add(action_id)
    except Exception as error:
        raise ValueError("picker expansion failed: %s" % error) from None
    finally:
        _release(interaction, dialogs)
    if not entries:
        raise ValueError("picker has no available choices")
    return {"entries": entries, "health": _health(state)}


def _answer_stray_dialogs():
    """Cancel any picker dialog left standing.

    A cancel is the engine's own empty answer: the result tags come back empty, every handler
    guards on that and no-ops, and the service closes and forgets the dialog. Belt and braces —
    nothing this owner builds is ever shown — but a picker whose own handler opens a further
    window would otherwise park one nobody can answer.
    """
    try:
        import services
        service = services.ui_dialog_service()
    except Exception:
        return
    # A copy, because responding deletes from the live registry. A build with no service reads as
    # an empty one and sweeps nothing.
    for dialog_id, dialog in dict(getattr(service, "_active_dialogs", None) or {}).items():
        # Every standing dialog that answers with rows — probed for, never named.
        if not (hasattr(dialog, "picker_rows") or hasattr(dialog, "_picker_dialogs")):
            continue
        # Deliberately NOT filtered by owner. A picker's owner is whatever the interaction chose
        # — the acting Sim for some, the targeted object or Sim for others (a gig board, a drama
        # node) — so matching on the actor silently skips exactly the windows that would strand.
        # Nothing else in this install shows a picker dialog, so anything standing here is a
        # stray, and a cancel is the engine's own empty answer.
        try:
            service.dialog_respond(dialog_id, _DIALOG_RESPONSE_CANCEL)
        except Exception:
            continue


def _level_menu(bucket):
    """One step down a pie-menu category, the way clicking it steps down.

    Members are (chain, entry, resolver). Anything whose chain ends here is a leaf and is offered
    as itself; anything with more chain becomes the NEXT level, offered as its own openable line.
    Nothing is dropped and nothing is flattened — the tree is walked one level per turn, which is
    the same number of clicks a player spends.
    """
    depth = bucket["depth"]
    entries = []
    seen = set()
    deeper = {}
    for chain, entry, resolver in bucket["members"]:
        if len(chain) <= depth:
            if entry["id"] in seen:
                continue
            seen.add(entry["id"])
            entries.append((entry, resolver))
            continue
        name = chain[depth]
        child = deeper.get(name)
        if child is None:
            child = {
                "kind": "level", "source": bucket["source"], "target": bucket["target"],
                "label": name, "depth": depth + 1, "members": [],
            }
            deeper[name] = child
        child["members"].append((chain, entry, resolver))

    for name, child in deeper.items():
        action_id = _stable_id("level", _canonical_json(
            [child["source"], child["target"], name, child["depth"]],
        ))
        if action_id in seen:
            continue
        seen.add(action_id)
        entries.append(({
            "id": action_id, "label": name, "target": "",
            "source": child["source"], "category": "", "commodities": [],
        }, child))
    if not entries:
        return None
    return {"entries": entries, "health": {"status": "ready", "reasons": []}}


def _prepare_choice(context, aop, scan_state, source):
    """Bind and re-test one exact AOP for a snapshot or submenu continuation."""
    if aop is None:
        _mark_incomplete(scan_state, "exact_aop_contract_unavailable")
        return None
    try:
        affordance = aop.affordance
        if not affordance.allow_user_directed:
            return None
    except Exception:
        _mark_incomplete(scan_state, "allow_user_directed_unavailable")
        return None
    try:
        if not aop.test(context):
            return None
    except Exception:
        _mark_incomplete(scan_state, "affordance_test_failed")
        return None
    try:
        entry = describe(aop, context, source)
    except ValueError:
        _mark_incomplete(scan_state, "affordance_identity_unencodable")
        return None
    return entry, {
        "kind": "affordance",
        "aop": aop,
        "label": entry["label"],
        # The categories the game filed this under, root first — how the levels stay levels.
        "chain": _category_chain(aop.affordance, _aop_parameters(aop) or {}),
        # Carried so whatever this parent opens is offered under the surface it was reached
        # through: a recipe under a fridge is still the room, a phone sub-menu still the phone.
        "source": source,
    }


def _picker_leaf(prepared, context, outcome):
    """Mint the row runner for one offered row: the picker itself, with its window answered.

    Subclassing the picker is how the engine builds its own row leaves, and it keeps what the
    engine queues exactly what the menu offered — same tuning, same tests, same run. Only the
    reach for a window is replaced, and it is the run that makes that reach, carrying the
    arguments only the run can know.
    """
    aop = prepared["aop"]
    affordance = aop.affordance
    parameters = _aop_parameters(aop)
    if parameters is None:
        return None
    ident = prepared["row"]

    def _show_picker_dialog(self, owner, **kwargs):
        # THE HOOK. Whatever this interaction would have shown, we build with its own arguments,
        # answer with the offered row and discard, and a handler reaching for a second window
        # gets none: one dispatch answers one row.
        if not outcome:
            outcome.append("")
            outcome[0] = _answer_picker(self, owner, kwargs, ident)
        return None

    try:
        generated = type(affordance)("PickerRowInteraction", (affordance,), {
            # The engine's own markers for a runtime subclass that is no tuned instance of its
            # own, and for an interaction already bound to a single row.
            "INSTANCE_SUBCLASSES_ONLY": True,
            "picker_row_data": ident,
            "_show_picker_dialog": _show_picker_dialog,
        })
        leaves = tuple(generated.potential_interactions(
            aop.target, context, **parameters
        ) or ())
    except Exception:
        return None
    return leaves[0] if len(leaves) == 1 else None


def _push_picker_row(
        sim_info, sim, prepared, dispatch_id, args, generation,
        control_epoch, execute_current):
    """Dispatch one picker row; a row is terminal because the engine consumes it inside the run.

    Picker interactions are immediate, so `execute_interaction` simulates the whole run — the
    build, the answer, and the family's own handler — and exits it BEFORE the enqueue result
    exists. There is no later finishing move for a callback to catch: the truthy execute result IS
    the natural finish, which is why the outcome is read here rather than from a callback.
    """
    context = queued_actions.interaction_context(sim, args["preempt"])
    if context is None:
        return _result("unavailable")
    outcome = []
    leaf = _picker_leaf(prepared, context, outcome)
    if leaf is None:
        return _result("gone")
    try:
        result = queued_actions.push_exact_aop(
            sim_info, sim, leaf, dispatch_id, prepared["label"],
            args["preempt"], generation, control_epoch, execute_current,
        )
    finally:
        # The push deliberately re-raises, and a handler that opened a window before raising
        # would otherwise leave it standing with nobody able to answer it. Sweeping in `finally`
        # is what makes "no modal survives this dispatch" true on every exit, not just the happy one.
        _answer_stray_dialogs()
    if result["status"] != "acted":
        return result
    # An empty outcome means the run never reached for a picker at all — the interaction resolved
    # the choice on its own terms, which is an ordinary dispatch and nothing to answer.
    answer = outcome[0] if outcome else ""
    if answer == "gone":
        dispatch_coordinator.abandon(dispatch_id)
        return _result("gone")
    if answer:
        dispatch_coordinator.abandon(dispatch_id)
        return _result("failed", answer)
    if getattr(leaf.affordance, "immediate", False):
        dispatch_coordinator.finished(dispatch_id)
    return result


def _register_continuation(sim_info, dispatch_id, continuation):
    _continuations[(_sc.wire_sim_id(sim_info), dispatch_id)] = continuation


def holds(_sim_info):
    """This owner holds the Sim only through a continuation it opened, which snapshot() handles."""
    return False


def consume_continuation(sim_info, dispatch_id):
    """Consume only the dynamic menu opened by this exact tool dispatch."""
    return _continuations.pop(
        (_sc.wire_sim_id(sim_info), dispatch_id),
        None,
    )


def discard_continuation(sim_info, dispatch_id):
    _continuations.pop((_sc.wire_sim_id(sim_info), dispatch_id), None)


def clear():
    _continuations.clear()


def execute(
        sim_info, prepared, dispatch_id, args, generation, control_epoch,
        execute_current):
    """Revalidate and execute one resolver produced by this owner."""
    sim = sim_info.get_sim_instance()
    if sim is None:
        return _result("unavailable")
    kind = prepared.get("kind")
    aop = prepared.get("aop")
    if kind == "level":
        # Opening a category runs NOTHING, so the Sim stays exactly as free as it was — which is
        # why the one-contract rule hands back the next menu straight away (ARCHITECTURE.md 3).
        continuation = _level_menu(prepared)
        if continuation is None:
            return _result("gone")
        _register_continuation(sim_info, dispatch_id, continuation)
        return _result("opened")
    if kind == "navigate":
        pick = prepared.get("pick")
        group_id = prepared.get("group_id")
        if (pick is None or group_id is None
                or aop is None
                or getattr(pick, "target", None) is not getattr(aop, "target", None)):
            return _result("gone")
    elif kind not in ("affordance", "picker"):
        return _result("failed", "unknown dynamic action kind")
    if kind == "affordance":
        context = queued_actions.interaction_context(sim, args["preempt"])
        if context is None:
            return _result("unavailable")
        try:
            if not aop.test(context):
                return _result("gone")
            continuation = _submenu(prepared, context)
            if continuation is None:
                continuation = _picker_menu(prepared, context)
        except Exception as error:
            return _result("failed", error)
        if continuation is not None:
            # Nothing was dispatched: the drill-down is a choice, not an act.
            _register_continuation(sim_info, dispatch_id, continuation)
            return _result("opened")
    if kind == "picker":
        return _push_picker_row(
            sim_info, sim, prepared, dispatch_id, args, generation,
            control_epoch, execute_current,
        )
    return queued_actions.push_exact_aop(
        sim_info,
        sim,
        aop,
        dispatch_id,
        prepared["label"],
        args["preempt"],
        generation,
        control_epoch,
        execute_current,
        pick=prepared.get("pick"),
        group_id=prepared.get("group_id"),
    )
