# Python 3.7 stdlib only.
#
"""Dynamic game-authored actions, from exact tested AOPs through execution."""

import hashlib
import json
import math
import re

from . import dispatch_coordinator, queued_actions
from . import sim_context as _sc

OWNER = "dynamic"
_MAX_OBJECTS = 60
_DEFAULT_LIMIT = 40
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


def describe(aop, context):
    """Derive one descriptor from the exact offered or witnessed engine AOP."""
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


def _category_for(affordance, parameters):
    try:
        category = affordance.get_pie_menu_category(**parameters)
        if category is not None:
            name = getattr(category, "__name__", None) or str(category)
            return str(name).replace(
                "PieMenuCategory_", ""
            ).replace("_", " ").strip().lower()
    except Exception:
        pass
    return ""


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


def _phone_pairs(sim, context, scan_state=None):
    """Yield the native carried phone menu, independently of nearby objects."""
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


def _gather(sources, limit):
    """Build this owner's ordered descriptors and resolvers on the Sim thread."""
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

    def _record(affordance, target, aop):
        if (aop is None
                or affordance is not getattr(aop, "affordance", None)
                or target is not getattr(aop, "target", None)):
            _mark_incomplete(state, "affordance_binding_changed")
            return
        pair = _prepare_choice(context, aop, state)
        if pair is None:
            return
        entry, resolver = pair
        if entry["id"] in seen:
            return
        entries.append((entry, resolver))
        seen.add(entry["id"])

    if context is None:
        _mark_incomplete(state, "interaction_context_unavailable")
    else:
        try:
            for affordance, target, aop in _phone_pairs(sim, context, state):
                _record(affordance, target, aop)
            for item in inventory_items:
                for affordance, target, aop in _iter_interaction_pairs(
                        item, context, state):
                    _record(affordance, target, aop)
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
            nearby_count = 0
            for affordance, target, aop in _iter_interaction_pairs(
                    sim, context, state):
                if nearby_count >= limit:
                    _mark_incomplete(state, "nearby_action_cap")
                    break
                before = len(entries)
                _record(affordance, target, aop)
                if len(entries) > before:
                    nearby_count += 1
            if not sources["objects_complete"]:
                _mark_incomplete(state, "nearby_object_scan_failed")
            nearest = _proximity_sorted(
                [obj for obj in sources["objects"] if obj is not sim],
                sim,
            )
            if len(nearest) > _MAX_OBJECTS:
                _mark_incomplete(state, "nearby_object_cap")
            for obj in nearest[:_MAX_OBJECTS]:
                if nearby_count >= limit:
                    _mark_incomplete(state, "nearby_action_cap")
                    break
                for affordance, target, aop in _iter_interaction_pairs(
                        obj, context, state):
                    if nearby_count >= limit:
                        _mark_incomplete(state, "nearby_action_cap")
                        break
                    before = len(entries)
                    _record(affordance, target, aop)
                    if len(entries) > before:
                        nearby_count += 1
        except Exception:
            _mark_incomplete(state, "aop_scan_failed")
    health = {
        "status": "ready" if state["complete"] else "partial",
        "reasons": list(state["reasons"]),
    }
    return entries, health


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
        entries, health = _gather(sources, _DEFAULT_LIMIT)
        return {"entries": entries, "health": health}
    except Exception:
        return {
            "entries": [],
            "health": {"status": "unavailable", "reasons": ["dynamic_action_scan_failed"]},
        }


def _result(status, error=None):
    result = {"status": status}
    if error is not None:
        result["error"] = str(error)[:200]
    return result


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
            pair = _prepare_choice(context, leaf, state)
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
    return {
        "entries": entries,
        "health": {
            "status": "ready" if state["complete"] else "partial",
            "reasons": list(state["reasons"]),
        },
    }


def _prepare_choice(context, aop, scan_state):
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
        entry = describe(aop, context)
    except ValueError:
        _mark_incomplete(scan_state, "affordance_identity_unencodable")
        return None
    return entry, {
        "kind": "affordance",
        "aop": aop,
        "label": entry["label"],
    }


def _register_continuation(sim_info, dispatch_id, continuation):
    _continuations[(_sc.wire_sim_id(sim_info), dispatch_id)] = continuation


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
    if kind == "navigate":
        pick = prepared.get("pick")
        group_id = prepared.get("group_id")
        if (pick is None or group_id is None
                or aop is None
                or getattr(pick, "target", None) is not getattr(aop, "target", None)):
            return _result("gone")
    elif kind != "affordance":
        return _result("failed", "unknown dynamic action kind")
    if kind == "affordance":
        context = queued_actions.interaction_context(sim, args["preempt"])
        if context is None:
            return _result("unavailable")
        try:
            if not aop.test(context):
                return _result("gone")
            continuation = _submenu(prepared, context)
        except Exception as error:
            return _result("failed", error)
        if continuation is not None:
            # Nothing was dispatched: the drill-down is a choice, not an act.
            _register_continuation(sim_info, dispatch_id, continuation)
            return _result("opened")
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
