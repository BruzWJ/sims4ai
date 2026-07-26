# Python 3.7 stdlib only.
"""Synthetic life-management descriptors, resolvers, health, and execution."""

import hashlib
import json

from . import calendar_actions, queued_actions
from . import sim_context as _sc
from .queued_actions import result as _outcome  # the one owner-result envelope

OWNER = "life"
_LIFE_SURFACES = {
    "reward": ("Rewards", "rewards"),
    "club_start": ("Clubs", "club"),
    "club_perk": ("Clubs", "club"),
    "calendar_schedule": ("Calendar", "calendar"),
    "inventory_sell": ("Inventory", "inventory"),
}
def _stable_id(kind, identity):
    encoded = json.dumps(identity, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(
        ("life|%s|%s" % (kind, encoded)).encode("utf-8")
    ).hexdigest()


def consume_continuation(_sim_info, _dispatch_id):
    return None


def discard_continuation(_sim_info, _dispatch_id):
    return None


def tracks_receipt(_result):
    return False


def after_receipt(_dispatch_id, _has_idle_state):
    return None


def abandon_receipt(_dispatch_id):
    return None


def clear():
    return None


def _action(kind, identity, label, resolver):
    target, category = _LIFE_SURFACES[kind]
    action_id = _stable_id(kind, identity)
    resolver = dict(resolver)
    resolver["kind"] = kind
    resolver["label"] = label
    return ({
        "id": action_id,
        "label": label,
        "target": target,
        # One surface for all of them: the life panels, not the room the Sim happens to be in.
        "source": "life",
        "category": category,
    }, resolver)


def _mark_incomplete(reasons, reason):
    if reason not in reasons:
        reasons.append(reason)


def _stack_count(item):
    value = item.stack_count()
    if type(value) is not int or value <= 0:
        raise ValueError("invalid inventory stack count")
    return value


def _sell_choice(item, reasons):
    """Bind one exact native whole-stack inventory sale."""
    try:
        if bool(getattr(item, "non_deletable_by_user", False)):
            return None
        item_id = int(item.id)
        unit_value = int(getattr(item, "current_value", 0) or 0)
        count = _stack_count(item)
        total_value = unit_value * count
        if total_value <= 0:
            return None
        raw = getattr(item, "catalog_name", None) or item.__class__.__name__
        name = _sc.humanize_tuning_name(str(raw))
        return _action(
            "inventory_sell",
            [item_id, count, unit_value],
            "Sell %s for §%s" % (name, total_value),
            {
                "item": item,
                "item_id": item_id,
                "count": count,
                "unit_value": unit_value,
            },
        )
    except Exception:
        _mark_incomplete(reasons, "inventory_sale_unavailable")
        return None


def _inventory_choices(sources, reasons):
    if not sources["inventory_complete"]:
        _mark_incomplete(reasons, "inventory_scan_failed")
    choices = []
    for item in sources["inventory_items"]:
        choice = _sell_choice(item, reasons)
        if choice is not None:
            choices.append(choice)
    return choices


def _reward_choices(sim_info, reasons):
    tracker = getattr(sim_info, "satisfaction_tracker", None)
    if tracker is None:
        return []
    try:
        points = int(tracker.get_satisfaction_points())
        items = list((getattr(tracker, "SATISFACTION_STORE_ITEMS", None) or {}).items())
    except Exception:
        _mark_incomplete(reasons, "reward_store_unavailable")
        return []
    out = []
    for reward, data in items:
        try:
            cost = int(getattr(data, "cost", 0) or 0)
            reward_id = int(reward.guid64)
            valid = getattr(reward, "is_valid", None)
            if cost > points or (valid is not None and not valid(sim_info)):
                continue
            raw = getattr(reward, "__name__", None) or reward.__class__.__name__
            name = _sc.humanize_tuning_name(str(raw))
            out.append(_action(
                "reward",
                reward_id,
                "Claim %s (%s points)" % (name, cost),
                {
                    "reward": reward,
                    "reward_id": reward_id,
                },
            ))
        except Exception:
            _mark_incomplete(reasons, "reward_entry_unavailable")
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


def _club_perk_available(tracker, perk, owner):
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


def _current_club_service(sim_info, club):
    import services

    service = services.get_club_service()
    if service is None:
        return None
    for current_club in service.get_clubs_for_sim_info(sim_info) or ():
        if current_club is club:
            return service
    return None


def _club_choices(sim_info, reasons):
    try:
        import services
        service = services.get_club_service()
        if service is None:
            return []
        clubs = service.get_clubs_for_sim_info(sim_info) or ()
    except Exception:
        _mark_incomplete(reasons, "club_service_unavailable")
        return []
    out = []
    for club in clubs:
        try:
            club_id = int(club.club_id)
            name = str(getattr(club, "name", None) or _sc.humanize_tuning_name(club.__class__.__name__))
            if getattr(service, "clubs_to_gatherings_map", {}).get(club) is None:
                valid = getattr(club, "is_zone_valid_for_gathering", None)
                if valid is None or valid(services.current_zone_id()):
                    out.append(_action(
                        "club_start",
                        club_id,
                        "Start %s gathering" % name,
                        {"club": club},
                    ))
            tracker = getattr(club, "bucks_tracker", None)
            if tracker is None:
                continue
            from clubs.club_tuning import ClubTunables
            for perk in tracker.all_perks_of_type_gen(ClubTunables.CLUB_BUCKS_TYPE):
                try:
                    available = _club_perk_available(tracker, perk, club)
                except Exception:
                    _mark_incomplete(reasons, "club_perk_unavailable")
                    continue
                if not available:
                    continue
                perk_id = int(perk.guid64)
                fallback = _sc.humanize_tuning_name(getattr(perk, "__name__", "club perk"))
                perk_name = _localized(getattr(perk, "display_name", None), fallback)
                cost = int(getattr(perk, "unlock_cost", 0) or 0)
                out.append(_action(
                    "club_perk",
                    [club_id, perk_id],
                    "Unlock %s for %s (%s club points)" % (perk_name, name, cost),
                    {
                        "club": club,
                        "perk": perk,
                    },
                ))
        except Exception:
            _mark_incomplete(reasons, "club_entry_unavailable")
    return out


def _calendar_choices(sim_info, reasons):
    plans, calendar_reasons = calendar_actions.enumerate_plans(sim_info)
    for reason in calendar_reasons:
        _mark_incomplete(reasons, reason)
    out = []
    for plan in plans:
        try:
            label = "Schedule %s in one hour" % _sc.humanize_tuning_name(
                _sc.tuning_name(plan["situation"])
            )
            out.append(_action(
                "calendar_schedule",
                plan["identity"],
                label,
                {"plan": plan},
            ))
        except Exception:
            _mark_incomplete(reasons, "calendar_plan_identity_unencodable")
    return out


def _enumerate_choices(sim_info, sources):
    """Return complete life-owned actions and opaque resolvers."""
    choices = []
    reasons = []
    for producer in (_reward_choices, _club_choices, _calendar_choices):
        try:
            choices.extend(producer(sim_info, reasons))
        except Exception:
            _mark_incomplete(reasons, "life_action_scan_failed")
    try:
        choices.extend(_inventory_choices(sources, reasons))
    except Exception:
        _mark_incomplete(reasons, "inventory_scan_failed")
    return choices, reasons


def _gather(sim_info, sources):
    sim = sources["sim"]
    if sim is None:
        return [], {
            "status": "unavailable",
            "reasons": ["sim_unavailable"],
        }
    choices, reasons = _enumerate_choices(sim_info, sources)
    if choices:
        context = queued_actions.interaction_context(sim, False)
        if not queued_actions.capability_viable(sim, context):
            return [], {
                "status": "unavailable",
                "reasons": ["queued_capability_unavailable"],
            }
    entries = []
    seen = set()
    for entry, resolver in choices:
        if entry["id"] not in seen:
            entries.append((entry, resolver))
            seen.add(entry["id"])
    return entries, {
        "status": "ready" if not reasons else "partial",
        "reasons": list(reasons),
    }


def snapshot(sim_info, sources):
    """Return this owner's descriptors and opaque resolvers."""
    try:
        entries, health = _gather(sim_info, sources)
        return {"entries": entries, "health": health}
    except Exception:
        return {
            "entries": [],
            "health": {"status": "unavailable", "reasons": ["life_action_scan_failed"]},
        }


def _execute_inventory_sale(sim_info, sim, entry):
    """Revalidate and commit one whole stack through EA's native sale command."""
    try:
        import services
        from bucks.bucks_enums import BucksType
        from google.protobuf import text_format
        from protocolbuffers import UI_pb2
        from server_commands.inventory_commands import sim_inventory_sell_multiple

        inventory = getattr(sim, "inventory_component", None)
        item = next((
            candidate for candidate in list(inventory)
            if candidate is entry["item"]
        ), None)
        if (item is None or int(getattr(item, "id", -1)) != entry["item_id"]
                or bool(getattr(item, "non_deletable_by_user", False))
                or _stack_count(item) != entry["count"]
                or int(getattr(item, "current_value", 0) or 0) != entry["unit_value"]):
            return _outcome("gone")
        household = services.active_household()
        currency = BucksType.INVALID
        funds = None if household is None else household.get_currency_amount
        if (household is not sim_info.household
                or not callable(sim_inventory_sell_multiple)
                or not callable(funds)):
            raise TypeError("inventory sale contract unavailable")
        request = UI_pb2.InventorySellRequest()
        request.sim_id = int(_sc.wire_sim_id(sim_info))
        request.currency_type = int(currency)
        sold = request.items.add()
        sold.id = entry["item_id"]
        sold.count = entry["count"]
        message = text_format.MessageToString(request)
    except Exception as exc:
        return _outcome("failed", exc)
    total = entry["unit_value"] * entry["count"]
    try:
        before = int(funds(currency))
        sim_inventory_sell_multiple(message)
        after = int(funds(currency))
        remains = any(
            candidate is item for candidate in list(inventory)
        )
        remaining = int(item.stack_count()) if remains else 0
    except Exception as exc:
        return _outcome("failed", exc)
    # The native command reaches its synchronous sold state at zero stack; object deletion
    # may complete later through the engine's reset-and-delete service.
    if remaining <= 0 and after == before + total:
        return _outcome("acted")
    return _outcome(
        "failed", "inventory sale did not commit its exact postcondition",
    )


def _execute_reward(sim_info, entry):
    try:
        tracker = getattr(sim_info, "satisfaction_tracker", None)
        reward = entry["reward"]
        data = (getattr(tracker, "SATISFACTION_STORE_ITEMS", None) or {}).get(reward)
        if data is None:
            return _outcome("gone")
        cost = int(getattr(data, "cost", 0) or 0)
        before = int(tracker.get_satisfaction_points())
        valid = getattr(reward, "is_valid", None)
        if (_sc.tuning_guid(reward) != entry["reward_id"]
                or before < cost
                or (valid is not None and not valid(sim_info))):
            return _outcome("gone")
    except Exception as exc:
        return _outcome("failed", exc)
    try:
        tracker.purchase_satisfaction_reward(entry["reward_id"])
        after = int(tracker.get_satisfaction_points())
        tracker.send_satisfaction_reward_list()
        return _outcome("acted" if after == before - cost else "failed")
    except Exception as exc:
        return _outcome("failed", exc)


def _execute_club_start(sim_info, entry):
    try:
        import services
        club = entry["club"]
        service = _current_club_service(sim_info, club)
        gatherings = None if service is None else service.clubs_to_gatherings_map
        valid = getattr(club, "is_zone_valid_for_gathering", None)
        if (service is None or gatherings.get(club) is not None
                or (valid is not None and not valid(services.current_zone_id()))):
            return _outcome("gone")
    except Exception as exc:
        return _outcome("failed", exc)
    try:
        service.start_gathering(club, invited_sims=(sim_info,))
        return _outcome("acted" if gatherings.get(club) is not None else "failed")
    except Exception as exc:
        return _outcome("failed", exc)


def _execute_club_perk(sim_info, entry):
    try:
        club = entry["club"]
        service = _current_club_service(sim_info, club)
        tracker = None if service is None else getattr(club, "bucks_tracker", None)
        if (tracker is None
                or not _club_perk_available(tracker, entry["perk"], club)):
            return _outcome("gone")
    except Exception as exc:
        return _outcome("failed", exc)
    try:
        return _outcome(
            "acted" if tracker.pay_for_and_unlock_perk(entry["perk"]) else "failed",
        )
    except Exception as exc:
        return _outcome("failed", exc)


def _operation(sim_info, sim, entry):
    kind = entry["kind"]
    if kind == "inventory_sell":
        return _execute_inventory_sale(sim_info, sim, entry)
    if kind == "reward":
        return _execute_reward(sim_info, entry)
    if kind == "club_start":
        return _execute_club_start(sim_info, entry)
    if kind == "club_perk":
        return _execute_club_perk(sim_info, entry)
    if kind == "calendar_schedule":
        return calendar_actions.execute_plan(entry["plan"], sim_info)
    return _outcome("failed", "unknown life action kind")


def execute(
        sim_info, entry, _dispatch_id, args, _generation, _control_epoch,
        execute_current):
    """Queue one life mutation; its operation revalidates at authoritative execution."""
    sim = sim_info.get_sim_instance()
    if sim is None:
        return _outcome("unavailable")

    return queued_actions.push_capability(
        sim,
        lambda: _operation(sim_info, sim, entry),
        args["preempt"],
        execute_current,
    )
