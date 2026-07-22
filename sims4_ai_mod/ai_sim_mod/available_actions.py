# Python 3.7 stdlib only.
#
# The dynamic action space. Instead of a hard-coded verb list, we enumerate what the active Sim
# can ACTUALLY do right now: the FULL pie menu of every nearby object via `obj.potential_interactions`
# (the exact call EA's own pie menu makes — component, provided, inventory and forwarded affordances,
# without substituting private affordance lists), plus the ALWAYS-AVAILABLE phone the Sim carries everywhere
# (`sim.potential_phone_interactions` — call, text, order, travel, browse), each tested by its exact
# `AffordanceObjectPair`. Objects are scanned NEAREST-FIRST so the cap spends
# its budget on what is reachable. Whatever passes is offered to the AI as a live menu. New content
# (DLC / other mods) appears automatically — nothing is hard-coded.
#
# Panel-owned choices that are not represented as an object AOP (reward-store purchases and club
# gatherings) are enumerated from the game's live stores and represented by the same opaque ids.
#
# Enumeration + execution touch EA's interaction structures, which are not thread-safe, so both
# run ON THE SIM THREAD via game_thread. Results are cached briefly so rapid events don't re-scan.
#
# In-game verification points (cannot be exercised outside a live game) are marked ``# VERIFY``.

import hashlib
import json
import math
import re
import time

from . import calendar_actions, dispatch_coordinator, game_thread
from . import sim_context as _sc

_MAX_OBJECTS = 60          # cap objects scanned per snapshot (perf)
_DEFAULT_LIMIT = 40        # cap nearby actions returned; carried surfaces are never crowded out
_SNAPSHOT_TTL_S = 2.0      # reuse a snapshot for rapid successive events
_CACHE_CAP = 512           # bound the resolver cache

# Cache: action_id -> the exact executable choice. An AOP id covers every field EA itself uses for
# equivalence: tuning, persistent target, super-affordance relationship, and interaction parameters.
# Equivalent choices remain stable while visually identical parameterized choices cannot collide.
_cache = {}
# PER-SIM snapshot cache. It MUST be keyed by Sim — in a
# household `snapshot()` is called once per driven Sim, often inside the same TTL window, and a
# time-only cache would hand Sim B the menu (and phone) enumerated for Sim A.
_last_snapshot = {}


def _sim_key(sim_info):
    return _sc.wire_sim_id(sim_info)


def _stable_id(kind, ident):
    return "a" + hashlib.sha256(("%s|%s" % (kind, ident)).encode("utf-8")).hexdigest()


def _guid(value):
    try:
        return int(value.guid64)
    except Exception:
        return None


def _persistent_ident(value):
    """A live-game identity, or None when the choice cannot be represented exactly."""
    if value is None:
        return ["none"]
    if hasattr(value, "sim_info"):
        try:
            ident = value.sim_info.sim_id
            return ["sim", int(ident)] if ident is not None else None
        except Exception:
            return None
    try:
        ident = value.sim_id
        if ident is not None:
            return ["sim", int(ident)]
    except Exception:
        pass
    try:
        ident = value.id
        if ident is not None:
            return ["object", int(ident)]
    except Exception:
        pass
    return None


def _canonical(value, seen=None):
    """Lossless JSON-safe encoding of interaction parameters.

    There is deliberately no ``repr`` or class-name escape hatch: those values are process-local or
    collide across instances. An AOP with a parameter we cannot encode is omitted from the menu.
    """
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
        guid = _guid(value)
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
    """A lossless kwargs snapshot, or None when the AOP cannot be pushed exactly."""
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
    """Canonical identity for exactly the fields ``AffordanceObjectPair.is_equivalent_to`` uses."""
    aop_type = type(aop)
    aop_type_module = getattr(aop_type, "__module__", None)
    aop_type_name = getattr(aop_type, "__qualname__", None)
    affordance_guid = _guid(getattr(aop, "affordance", None))
    target_ident = _persistent_ident(getattr(aop, "target", None))
    super_affordance = getattr(aop, "super_affordance", None)
    super_guid = _guid(super_affordance)
    super_interaction = getattr(aop, "super_interaction", None)
    super_interaction_ident = _persistent_ident(super_interaction)
    if (not isinstance(aop_type_module, str) or not aop_type_module
            or not isinstance(aop_type_name, str) or not aop_type_name
            or affordance_guid is None or target_ident is None or super_guid is None
            or (super_interaction is not None and super_interaction_ident is None)):
        return None
    parameters = _aop_parameters(aop)
    if parameters is None:
        return None
    try:
        canonical_parameters = _canonical(parameters)
    except Exception:
        return None
    return [
        "aop",
        [aop_type_module, aop_type_name],
        affordance_guid,
        target_ident,
        super_guid,
        super_interaction_ident,
        canonical_parameters,
    ]


def _aop_id(aop):
    identity = _aop_identity(aop)
    if identity is None:
        return None
    return _stable_id("aop", json.dumps(identity, sort_keys=True, separators=(",", ":")))


def _autonomy_context(sim, preempt, pick=None, group_id=None):
    """The sole InteractionContext used to test and execute model-selected AOPs.

    ─── SOURCE AND PRIORITY ARE A RESEARCH DECISION, NOT A STYLE ONE ───────────
    This used to build an engine-autonomy context at `Priority.Low`, queued LAST, which is the worst of the
    available choices for a platform whose entire output is "what did this model decide":

      - The game's own autonomy uses that same source. An action our model chose was therefore
        SOURCE-INDISTINGUISHABLE from one the game chose, in the queue and in any log. Autonomy
        re-pings a Sim with an empty queue after 1.5-2.5 sim-minutes
        (`FULL_AUTONOMY_DELAY_WITH_NO_PRIMARY_SIS`), so the gaps between our decisions were being
        filled by the engine and the record could not tell the two apart.
      - `can_priority_displace` requires strictly greater, so at `Priority.Low` our action
        displaced nothing and was displaced by everything.
      - Landing in the interaction queue's `_autonomy` bucket meant `_on_user_driven_action()`
        cancelled it whenever anything user-directed arrived.

    `SOURCE_SCRIPT_WITH_USER_INTENT` is what `is_user_directed` tests for, alongside
    `SOURCE_PIE_MENU`. Executing with it means the Sim is doing this because something DECIDED it,
    which is true — and it arms `AUTONOMY_DELAY_AFTER_USER_INTERACTION` (25 sim-minutes), so the
    engine stops choosing for a Sim our model is actively living. That is the same context and
    priority WickedWhims uses to drive non-selected Sims.

    A build missing any of these exact constants cannot safely run a menu action. It reports an
    unavailable menu instead of substituting script, autonomy, or numeric source semantics.
    """
    try:
        from interactions.context import InteractionContext, QueueInsertStrategy
        from interactions.priority import Priority
        kwargs = {
            "insert_strategy": QueueInsertStrategy.NEXT,
            # Critical is the push pressure for a busy-event reaction; running at High keeps the
            # new interaction interruptible by a later reaction under the same exact contract.
            "run_priority": Priority.High,
        }
        if pick is not None:
            kwargs["pick"] = pick
        if group_id is not None:
            kwargs["group_id"] = group_id
        return InteractionContext(
            sim,
            InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT,
            Priority.Critical if preempt else Priority.High,
            **kwargs
        )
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


def _label_for(affordance, target, aop=None, context=None):
    """Best-effort human-readable label. display_name is a localized-string factory needing tokens;
    if it won't render cleanly we fall back to the affordance's cleaned class name.  # VERIFY"""
    if aop is not None and context is not None:
        try:
            get_name = getattr(affordance, "get_name", None)
            if callable(get_name):
                # This is the exact call the native pie-menu serializer makes. Parameters can turn
                # one tuning into several visibly distinct choices (recipe, recipient, style, ...).
                rendered = _render_menu_text(get_name(
                    target, context, **aop.interaction_parameters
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


def describe(affordance, target, action_id=None, aop=None, context=None):
    """THE canonical description of one in-game affordance.

    Used for BOTH halves of the loop, deliberately:
      - `snapshot()` calls it for every affordance the Sim could invoke, producing the action list
        the agent chooses from;
      - `event_hooks` calls it for every affordance ANY Sim actually invokes nearby, producing the
        events the agent reacts to.

    So "what the agent can do" and "what the agent notices happening" are the same vocabulary
    derived by the same code. Two derivations would drift, and the drift would be silent: the Sim
    would witness an event described one way and be offered an action described another, with no
    way to tell they were the same thing in the world.

    Nothing here is enumerated by hand. The label, category and advertised needs all come off the
    affordance itself, so an interaction added by a pack the mod has never heard of describes
    itself correctly the first time it is seen.
    """
    # Menu callers supply the exact AOP id. Event callers have no AOP and receive a descriptor id
    # used only for perception; it is never entered in the resolver cache accepted by `act`.
    if action_id is None:
        guid = _guid(affordance)
        target_ident = _persistent_ident(target)
        if guid is None or target_ident is None:
            raise ValueError("affordance description has no canonical identity")
        action_id = _stable_id("event_affordance", _canonical_json([guid, target_ident]))
    return {
        "id": action_id,
        "label": _label_for(affordance, target, aop=aop, context=context),
        "target": _friendly_target(target),
        "category": _category_for(affordance, aop=aop),
        "commodities": _commodities_for(affordance),
        "social": _is_sim(target),
    }


def _category_for(affordance, aop=None):
    try:
        parameters = aop.interaction_parameters if aop is not None else {}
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
    """Best-effort: which needs this interaction advertises (for the drive layer's need scoring).
    Reads the affordance's advertised commodity flags and maps motive stat names to our need
    labels by normalising the tuning names themselves. Falls back to [].  # VERIFY"""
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


def _expanded_aop_pairs(aop, context, scan_state=None):
    """Retain one top-level AOP and enumerate its native pie-menu leaf AOPs."""
    try:
        yield aop.affordance, aop.target, aop
        potentials = aop.affordance.potential_pie_menu_sub_interactions_gen(
            aop.target, context, None, **aop.interaction_parameters
        ) or ()
        for leaf, _score in potentials:
            yield leaf.affordance, leaf.target, leaf
    except Exception:
        _mark_incomplete(scan_state, "pie_menu_sub_interactions_failed")


def _iter_interaction_pairs(obj, context, scan_state=None):
    """(affordance, target, AOP) from ``potential_interactions``, the engine's full pie menu.

    This exact call includes component, provided, inventory, and forwarded affordances, so an interaction that
    lives ONLY in a component — a stereo's "Listen", a crafting station's "Resume" — stops being
    invisible. The actual AOP is retained because it owns mixer parameters and the super-interaction
    relationship; reducing it to `(affordance, target)` changes what the menu offered. A target-build
    missing this public contract contributes no guessed choices and is reported as partial."""
    gen = getattr(obj, "potential_interactions", None)
    if gen is not None:
        try:
            for aop in gen(context):
                yield from _expanded_aop_pairs(aop, context, scan_state)
            return
        except Exception:
            _mark_incomplete(scan_state, "potential_interactions_failed")
    else:
        _mark_incomplete(scan_state, "potential_interactions_unavailable")


def _phone_pairs(sim, context, scan_state=None):
    """The ALWAYS-AVAILABLE menu the Sim carries no matter what is nearby: the phone — call, text,
    order food/services, travel, browse, selfie. `sim.potential_phone_interactions(context)` is the
    game's own phone menu. Every yielded option is still re-tested by `_record`, just like object,
    inventory and panel options. Degrades to nothing. Never raises."""
    gen = getattr(sim, "potential_phone_interactions", None)
    if gen is None:
        _mark_incomplete(scan_state, "phone_menu_unavailable")
        return
    try:
        for aop in gen(context):
            yield from _expanded_aop_pairs(aop, context, scan_state)
    except Exception:
        _mark_incomplete(scan_state, "phone_menu_failed")


def _inventory_objects(sim, scan_state=None):
    inv = getattr(sim, "inventory_component", None)
    if inv is None:
        return []
    try:
        return list(inv)
    except Exception:
        _mark_incomplete(scan_state, "inventory_scan_failed")
        return []


def _panel_sources(sim_info):
    """Objects that may publish panel/phone-style AOPs on this game build.

    Optional services are discovered independently. A missing calendar pack must not suppress club
    actions, and a missing club pack must not suppress a career tracker's interactions.
    """
    sources = []
    for attr in ("aspiration_tracker", "satisfaction_tracker", "career_tracker"):
        source = getattr(sim_info, attr, None)
        if source is not None and getattr(source, "potential_interactions", None) is not None:
            sources.append(source)
    return sources


def _panel_pairs(sim_info, context, scan_state=None):
    """Dynamic panel-owned interactions; no action-name catalogue."""
    for source in _panel_sources(sim_info):
        for affordance, target, aop in _iter_interaction_pairs(source, context, scan_state):
            yield affordance, target, aop


def _reward_actions(sim_info, scan_state=None):
    """Affordable, valid entries from the game's live satisfaction-reward store."""
    tracker = getattr(sim_info, "satisfaction_tracker", None)
    if tracker is None:
        return []
    try:
        points = int(tracker.get_satisfaction_points())
    except Exception:
        _mark_incomplete(scan_state)
        points = 0
    store = getattr(tracker, "SATISFACTION_STORE_ITEMS", None) or {}
    try:
        items = list(store.items())
    except Exception:
        _mark_incomplete(scan_state)
        return []
    out = []
    for reward, data in items:
        try:
            cost = int(getattr(data, "cost", 0) or 0)
            guid = int(getattr(reward, "guid64"))
            valid = getattr(reward, "is_valid", None)
            if cost > points or (valid is not None and not valid(sim_info)):
                continue
            raw = getattr(reward, "__name__", None) or reward.__class__.__name__
            label = _sc._prettify(str(raw))
            aid = _stable_id("satisfaction_reward", guid)
            out.append((
                {"id": aid, "label": "Claim %s (%s points)" % (label, cost),
                 "target": "aspiration rewards", "category": "aspiration rewards",
                 "commodities": [], "social": False},
                {"kind": "reward", "reward": reward, "reward_id": guid, "cost": cost,
                 "label": "Claim %s" % label},
            ))
        except Exception:
            _mark_incomplete(scan_state)
            continue
    return out


def _localized(value, fallback):
    try:
        rendered = value() if callable(value) else value
        text = str(rendered)
        if text and "0x" not in text:
            return text
    except Exception:
        pass
    return fallback


def _club_perk_available(tracker, perk, owner, scan_state=None):
    try:
        if tracker.is_perk_unlocked(perk):
            return False
        if tracker.get_bucks_amount_for_type(perk.associated_bucks_type) < int(perk.unlock_cost):
            return False
        for required in (getattr(perk, "required_unlocks", None) or ()):
            if not tracker.is_perk_unlocked(required):
                return False
        for conflict in (getattr(perk, "conflicting_perks", None) or ()):
            if tracker.is_perk_unlocked(conflict):
                return False
        tests = getattr(perk, "available_for_puchase_tests", None)
        if tests is not None:
            from event_testing.resolver import SingleSimResolver
            if not tests.run_tests(resolver=SingleSimResolver(owner)):
                return False
        return True
    except Exception:
        _mark_incomplete(scan_state)
        return False


def _club_actions(sim_info, scan_state=None):
    """Gathering and affordable perk choices derived from live club state."""
    try:
        import services
        service = services.get_club_service()
        if service is None:
            return []
        clubs = service.get_clubs_for_sim_info(sim_info) or ()
    except Exception:
        _mark_incomplete(scan_state)
        return []
    out = []
    for club in clubs:
        try:
            cid = int(getattr(club, "club_id"))
            name = str(getattr(club, "name", None) or _sc._prettify(club.__class__.__name__))
            gathering = getattr(service, "clubs_to_gatherings_map", {}).get(club)
            if gathering is None:
                valid = getattr(club, "is_zone_valid_for_gathering", None)
                if valid is not None and not valid(services.current_zone_id()):
                    continue
                aid = _stable_id("club_start", cid)
                out.append((
                    {"id": aid, "label": "Start %s gathering" % name, "target": name,
                     "category": "club", "commodities": [], "social": True},
                    {"kind": "club_start", "club": club,
                     "label": "Start %s gathering" % name},
                ))
            elif getattr(club, "leader", None) is sim_info:
                aid = _stable_id("club_end", cid)
                out.append((
                    {"id": aid, "label": "End %s gathering" % name, "target": name,
                     "category": "club", "commodities": [], "social": True},
                    {"kind": "club_end", "gathering": gathering,
                     "label": "End %s gathering" % name},
                ))
            tracker = getattr(club, "bucks_tracker", None)
            if tracker is not None:
                from clubs.club_tuning import ClubTunables
                for perk in tracker.all_perks_of_type_gen(ClubTunables.CLUB_BUCKS_TYPE):
                    if not _club_perk_available(tracker, perk, club, scan_state):
                        continue
                    perk_id = int(getattr(perk, "guid64"))
                    fallback = _sc._prettify(getattr(perk, "__name__", "club perk"))
                    perk_name = _localized(getattr(perk, "display_name", None), fallback)
                    cost = int(getattr(perk, "unlock_cost", 0) or 0)
                    aid = _stable_id("club_perk", "%s|%s" % (cid, perk_id))
                    out.append((
                        {"id": aid, "label": "Unlock %s (%s club points)" % (perk_name, cost),
                         "target": name, "category": "club", "commodities": [], "social": True},
                        {"kind": "club_perk", "tracker": tracker, "perk": perk, "owner": club,
                         "label": "Unlock %s" % perk_name},
                    ))
        except Exception:
            _mark_incomplete(scan_state)
            continue
    return out


def _calendar_actions(sim_info, scan_state=None):
    """Fully bound plans that execute through the native non-UI situation scheduler."""
    plans, reasons = calendar_actions.enumerate_plans(sim_info)
    for reason in reasons:
        _mark_incomplete(scan_state, reason)
    out = []
    for plan in plans:
        try:
            aid = _stable_id("calendar_schedule", _canonical_json(plan["identity"]))
            plan["action_id"] = aid
            out.append((
                {"id": aid, "label": plan["label"], "target": "calendar",
                 "category": "calendar", "commodities": [], "social": True},
                plan,
            ))
        except Exception:
            _mark_incomplete(scan_state, "calendar_plan_identity_unencodable")
    return out


def _stack_count(item):
    value = getattr(item, "stack_count", 1)
    try:
        value = value() if callable(value) else value
        return max(1, int(value or 1))
    except Exception:
        return 1


def _sell_action(item, scan_state=None):
    """One inventory sale derived from live value; None when the UI forbids deletion."""
    try:
        if bool(getattr(item, "non_deletable_by_user", False)):
            return None
        item_id = int(getattr(item, "id"))
        unit_value = int(getattr(item, "current_value", 0) or 0)
        count = _stack_count(item)
        value = unit_value * count
        if value <= 0:
            return None
        raw = getattr(item, "catalog_name", None) or item.__class__.__name__
        name = _sc._prettify(str(raw))
        aid = _stable_id("inventory_sell", item_id)
        return (
            {"id": aid, "label": "Sell %s for §%s" % (name, value), "target": name,
             "category": "inventory", "commodities": [], "social": False},
            {"kind": "inventory_sell", "item_id": item_id,
             "label": "Sell %s" % name},
        )
    except Exception:
        _mark_incomplete(scan_state)
        return None


def _map_navigation_targets(sim_info, scan_state=None):
    try:
        mapped = _sc.location_map(sim_info, include_complete=True)
        if not mapped.get("_complete", False):
            _mark_incomplete(scan_state, "location_map_incomplete")
        targets = mapped.get("_targets")
        if not isinstance(targets, list):
            _mark_incomplete(scan_state, "location_map_targets_unavailable")
            return []
        return targets
    except Exception:
        _mark_incomplete(scan_state, "location_map_unavailable")
        return []


def _terrain_navigation_choice(sim, destination, scan_state=None):
    """Construct and test the exact terrain AOP cached for one semantic map destination."""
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
        if exact_target is not target or identity is None:
            _mark_incomplete(scan_state, "navigation_aop_unavailable")
            return None
        if not aop.test(terrain_context):
            return None
        if _aop_identity(aop) != identity:
            _mark_incomplete(scan_state, "navigation_aop_changed_during_test")
            return None
        action_id = _stable_id("navigate", semantic_id)
        label = str(destination["label"])
        entry = {
            "id": action_id,
            "label": label,
            "target": str(destination["target_label"]),
            "category": "navigation",
            "commodities": [],
            "social": False,
        }
        resolver = {
            "kind": "navigate",
            "semantic_id": semantic_id,
            "target": exact_target,
            "aop": aop,
            "identity": identity,
            "pick": pick,
            "group_id": group_id,
            "label": label,
        }
        return entry, resolver
    except Exception:
        _mark_incomplete(scan_state, "navigation_aop_unavailable")
        return None


def _valid_objects(mgr, scan_state=None):
    if mgr is None:
        _mark_incomplete(scan_state)
        return []
    try:
        return list(mgr.get_valid_objects_gen())
    except Exception:
        _mark_incomplete(scan_state)
        return []


def _proximity_sorted(objs, sim):
    """Nearest first, so a 60-object cap spends its budget on what is actually around the Sim rather
    than an arbitrary slice of the object manager. Reuses the exact position reads event_hooks._nearby
    already ships. Unknown positions sink to the end; on any failure the order is left untouched."""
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


def _is_sim(obj):
    try:
        return obj.sim_info.sim_id is not None
    except Exception:
        return False


def _gather(sim_info, limit):
    """Runs on the Sim thread. Only the nearby slice is capped."""
    actions = []
    cache = {}
    scan_state = {"complete": True, "reasons": []}
    try:
        import services
        sim = sim_info.get_sim_instance()
        if sim is None:
            return actions, cache, {"status": "unavailable", "reasons": ["sim_unavailable"]}
        context = _autonomy_context(sim, False)
        if context is None:
            return actions, cache, {
                "status": "unavailable",
                "reasons": ["interaction_context_unavailable"],
            }

        def _record(affordance, target, aop):
            if aop is None:
                _mark_incomplete(scan_state, "exact_aop_contract_unavailable")
                return
            identity = _aop_identity(aop)
            if identity is None:
                _mark_incomplete(scan_state, "aop_identity_unencodable")
                return
            action_id = _stable_id(
                "aop", json.dumps(identity, sort_keys=True, separators=(",", ":"))
            )
            try:
                if not aop.test(context):
                    return
            except Exception:
                _mark_incomplete(scan_state, "aop_test_failed")
                return
            if _aop_identity(aop) != identity:
                _mark_incomplete(scan_state, "aop_changed_during_test")
                return
            entry = describe(
                affordance, target, action_id=action_id, aop=aop, context=context
            )
            if entry["id"] in cache:
                return
            actions.append(entry)
            cache[entry["id"]] = {"kind": "aop",
                                  # AOP.target is a weak reference. Keeping target beside the AOP
                                  # makes the exact menu choice executable after an HTTP round-trip.
                                  "target": target, "aop": aop,
                                  "identity": identity, "label": entry["label"]}

        # Carried surfaces are complete and cannot be crowded out by a cluttered room.
        for affordance, target, aop in _phone_pairs(sim, context, scan_state):
            _record(affordance, target, aop)
        for item in _inventory_objects(sim, scan_state):
            for affordance, target, aop in _iter_interaction_pairs(item, context, scan_state):
                _record(affordance, target, aop)
            sell = _sell_action(item, scan_state)
            if sell is not None and sell[0]["id"] not in cache:
                actions.append(sell[0])
                cache[sell[0]["id"]] = sell[1]
        for affordance, target, aop in _panel_pairs(sim_info, context, scan_state):
            _record(affordance, target, aop)
        for entry, resolver in (_reward_actions(sim_info, scan_state)
                                + _club_actions(sim_info, scan_state)
                                + _calendar_actions(sim_info, scan_state)):
            if entry["id"] not in cache:
                actions.append(entry)
                cache[entry["id"]] = resolver
        for destination in _map_navigation_targets(sim_info, scan_state):
            choice = _terrain_navigation_choice(sim, destination, scan_state)
            if choice is None:
                continue
            entry, resolver = choice
            if entry["id"] not in cache:
                actions.append(entry)
                cache[entry["id"]] = resolver

        nearby_count = 0
        mgr = services.object_manager()
        nearest = _proximity_sorted(
            [o for o in _valid_objects(mgr, scan_state) if o is not sim], sim
        )
        if len(nearest) > _MAX_OBJECTS:
            _mark_incomplete(scan_state, "nearby_object_cap")
        for obj in nearest[:_MAX_OBJECTS]:
            if nearby_count >= limit:
                _mark_incomplete(scan_state, "nearby_action_cap")
                break
            for affordance, target, aop in _iter_interaction_pairs(obj, context, scan_state):
                if nearby_count >= limit:
                    _mark_incomplete(scan_state, "nearby_action_cap")
                    break
                before = len(actions)
                _record(affordance, target, aop)
                if len(actions) > before:
                    nearby_count += 1
    except Exception:
        # A scan that aborted mid-way built a PARTIAL menu — never let the caller report it complete,
        # or the agent reads a cut-short list as 'all there is'.
        if actions:
            _mark_incomplete(scan_state, "action_scan_failed")
        else:
            return actions, cache, {"status": "unavailable", "reasons": ["action_scan_failed"]}
    status = "ready" if scan_state["complete"] else "partial"
    return actions, cache, {"status": status, "reasons": list(scan_state["reasons"])}


def _friendly_target(obj):
    try:
        if _is_sim(obj):
            si = getattr(obj, "sim_info", None)
            if si is not None:
                return ("%s %s" % (getattr(si, "first_name", ""), getattr(si, "last_name", ""))).strip()
        return obj.__class__.__name__
    except Exception:
        return ""


def _health_payload(health):
    return {"status": health["status"], "reasons": list(health["reasons"])}


def snapshot(sim_info, limit=_DEFAULT_LIMIT, fresh=False):
    """Enumerate available actions for ONE Sim. Cached PER SIM for a short TTL so rapid successive
    events don't re-scan — a household drives every Sim, and one Sim's menu must NEVER be served for
    another. Menu health distinguishes a valid empty menu from partial and unavailable scans."""
    now = time.time()
    key = _sim_key(sim_info)
    cached = _last_snapshot.get(key)
    if not fresh and cached is not None and now - cached["ts"] < _SNAPSHOT_TTL_S:
        return {"available_actions": list(cached["actions"]),
                "available_actions_health": _health_payload(cached["health"])}
    ok, result = game_thread.run_on_sim_thread_sync(lambda: _gather(sim_info, limit), timeout=6.0)
    if not ok or not result:
        health = {"status": "unavailable", "reasons": ["sim_thread_unavailable"]}
        return {"available_actions": [], "available_actions_health": health}
    actions, cache, health = result
    # Merge into the accumulating cache (ids are stable, so present affordances just refresh). This
    # keeps an in-flight id resolvable even if newer snapshots ran during a slow round-trip. Bound it.
    existing = _cache.setdefault(key, {})
    if len(existing) > _CACHE_CAP:
        _cache[key] = dict(cache)
    else:
        existing.update(cache)
    _last_snapshot[key] = {"ts": now, "actions": actions, "health": health}
    return {"available_actions": list(actions),
            "available_actions_health": _health_payload(health)}


def _resolve(sim_info, action_id):
    return _cache.get(_sim_key(sim_info), {}).get(action_id)


def _is_idle(sim):
    q = getattr(sim, "queue", None)
    if q is None:
        return True
    try:
        return getattr(q, "running", None) is None and len(q) == 0
    except Exception:
        return getattr(q, "running", None) is None


def _wire_finish_callback(res, sim_info, dispatch_id, label):
    """Report natural completion after the queue settles; the coordinator owns delivery."""
    try:
        if not dispatch_id:
            return
        zone_generation = game_thread.generation()
        if zone_generation is None:
            return
        from interactions.interaction_finisher import FinishingType

        interaction = getattr(res, "interaction", None)
        register = getattr(interaction, "register_on_finishing_callback", None)
        unregister = getattr(interaction, "unregister_on_finishing_callback", None)
        if (interaction is None or not callable(register)
                or not callable(unregister)):
            return
        if not dispatch_coordinator.register(
                dispatch_id, sim_info, label, zone_generation):
            return

        invoked = [False]

        def _on_finish(
                _finished, _dispatch_id=dispatch_id, _si=sim_info):
            if invoked[0]:
                return
            invoked[0] = True
            try:
                unregister(_on_finish)
            except Exception:
                pass
            natural = getattr(interaction, "finishing_type", None) == FinishingType.NATURAL

            def _report_terminal_outcome():
                if natural:
                    _last_snapshot.pop(_sim_key(_si), None)
                    dispatch_coordinator.finished(_dispatch_id)
                else:
                    dispatch_coordinator.interrupted(_dispatch_id)

            game_thread.submit(_report_terminal_outcome, generation=zone_generation)

        try:
            register(_on_finish)
        except Exception:
            dispatch_coordinator.abandon(dispatch_id)
            raise
    except Exception:
        pass


def execute_on_thread(sim_info, action_id, dispatch_id, preempt):
    """Run one current-menu action. Caller owns Sim-thread marshalling."""
    entry = _resolve(sim_info, action_id)
    if entry is None:
        return {"status": "unavailable", "action_id": action_id, "warning": "action no longer in menu"}
    sim = sim_info.get_sim_instance()
    if sim is None:
        return {"status": "unavailable", "action_id": action_id}
    res = None
    if entry["kind"] == "reward":
        tracker = getattr(sim_info, "satisfaction_tracker", None)
        try:
            reward = entry["reward"]
            store = getattr(tracker, "SATISFACTION_STORE_ITEMS", None) or {}
            data = store.get(reward)
            if data is None:
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
            cost = int(getattr(data, "cost", 0) or 0)
            before = int(tracker.get_satisfaction_points())
            if before < cost or not reward.is_valid(sim_info):
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
            tracker.purchase_satisfaction_reward(entry["reward_id"])
            after = int(tracker.get_satisfaction_points())
            tracker.send_satisfaction_reward_list()
            ok = after == before - cost
        except Exception as e:
            return {"status": "failed", "action_id": action_id, "error": str(e)[:120]}
    elif entry["kind"] == "club_start":
        try:
            import services
            service = services.get_club_service()
            service.start_gathering(entry["club"], invited_sims=(sim_info,))
            ok = entry["club"] in getattr(service, "clubs_to_gatherings_map", {})
        except Exception as e:
            return {"status": "failed", "action_id": action_id, "error": str(e)[:120]}
    elif entry["kind"] == "club_end":
        try:
            entry["gathering"]._self_destruct()
            ok = True
        except Exception as e:
            return {"status": "failed", "action_id": action_id, "error": str(e)[:120]}
    elif entry["kind"] == "club_perk":
        try:
            if not _club_perk_available(entry["tracker"], entry["perk"], entry["owner"]):
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
            ok = bool(entry["tracker"].pay_for_and_unlock_perk(entry["perk"]))
        except Exception as e:
            return {"status": "failed", "action_id": action_id, "error": str(e)[:120]}
    elif entry["kind"] == "calendar_schedule":
        result = calendar_actions.execute_plan(entry, sim_info)
        _last_snapshot.pop(_sim_key(sim_info), None)
        return result
    elif entry["kind"] == "inventory_sell":
        try:
            from bucks.bucks_enums import BucksType
            from protocolbuffers import Consts_pb2
            inv = getattr(sim, "inventory_component", None)
            item = next((x for x in _inventory_objects(sim)
                         if int(getattr(x, "id", -1)) == entry["item_id"]), None)
            if item is None or bool(getattr(item, "non_deletable_by_user", False)):
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
            count = _stack_count(item)
            value = int(getattr(item, "current_value", 0) or 0) * count
            tags = frozenset(item.get_tags())
            removed = inv.try_remove_object_by_id(entry["item_id"], count=count, sold=True)
            if not removed:
                return {"status": "failed", "action_id": action_id, "label": entry["label"]}
            sim_info.household.add_currency_amount(
                BucksType.INVALID,
                value,
                Consts_pb2.TELEMETRY_OBJECT_SELL,
                sim_info,
                tags=tags,
            )
            import services
            services.get_reset_and_delete_service().trigger_batch_destroy([item])
            ok = True
        except Exception as e:
            return {"status": "failed", "action_id": action_id, "error": str(e)[:120]}
    elif entry["kind"] == "navigate":
        pick = entry.get("pick")
        group_id = entry.get("group_id")
        if (pick is None or group_id is None
                or getattr(pick, "target", None) is not entry.get("target")):
            return {"status": "gone", "action_id": action_id, "label": entry["label"]}
        context = _autonomy_context(sim, preempt, pick=pick, group_id=group_id)
        if context is None:
            return {"status": "unavailable", "action_id": action_id}
        aop = entry["aop"]
        try:
            if (_aop_identity(aop) != entry["identity"]
                    or getattr(aop, "target", None) is not entry["target"]):
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
            res = aop.test_and_execute(context)
            if not getattr(res, "test_result", False):
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
        except Exception:
            return {"status": "gone", "action_id": action_id, "label": entry["label"]}
        ok = bool(getattr(res, "execute_result", False))
    elif entry["kind"] == "aop":
        context = _autonomy_context(sim, preempt)
        if context is None:
            return {"status": "unavailable", "action_id": action_id}
        aop = entry["aop"]
        try:
            if (_aop_identity(aop) != entry["identity"]
                    or getattr(aop, "target", None) is not entry["target"]):
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
            res = aop.test_and_execute(context)
            if not getattr(res, "test_result", False):
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
        except Exception:
            return {"status": "gone", "action_id": action_id, "label": entry["label"]}
        ok = bool(getattr(res, "execute_result", False))
    else:
        return {"status": "failed", "action_id": action_id, "error": "unknown action kind"}
    if ok and res is not None:
        _wire_finish_callback(res, sim_info, dispatch_id, entry["label"])
    _last_snapshot.pop(_sim_key(sim_info), None)
    return {"status": "acted" if ok else "failed", "action_id": action_id,
            "label": entry["label"]}


def fresh_state_on_thread(sim_info, limit=_DEFAULT_LIMIT):
    actions, cache, health = _gather(sim_info, limit)
    key = _sim_key(sim_info)
    _cache[key] = cache
    _last_snapshot[key] = {"ts": time.time(), "actions": actions, "health": health}
    return {"available_actions": actions,
            "available_actions_health": _health_payload(health)}


def clear():
    _cache.clear()
    _last_snapshot.clear()
