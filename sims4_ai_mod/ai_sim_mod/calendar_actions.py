# Python 3.7 stdlib plus the public Sims 4 runtime API.
"""Enumerate and execute fully-bound, non-UI calendar plans.

The situation-creation UI is only a request for a human to finish choosing an event, guests, venue,
and time.  It is therefore not an executable action for an autonomous Sim.  This adapter mirrors the
public command path in ``server_commands.situation_commands`` instead: it selects only situation
tunings exposed by the native creation UI, binds every required value, calls
``SituationManager.create_situation(..., scheduled_time=...)``, and accepts that native method's
non-null situation id as the scheduling boundary.
"""

from . import queued_actions
from . import sim_context as _sc

# PlayerPlannedDramaNode uses a native one-Sim-hour advance-notice scale. Scheduling on the same
# bounded scale gives the model one concrete near-future plan without inventing a date-picker API.
_PLAN_HORIZON_HOURS = 1
# EA's situation APIs pair zero with "no target/filtering Sim"; it is never an operational Sim id.
_NATIVE_NO_TARGET = 0
_PLAN_KEYS = {
    "situation",
    "guest_list",
    "zone_id",
    "scheduled_time",
    "scoring_enabled",
    "activity_ids",
    "identity",
}


def _reason(reasons, value):
    if value not in reasons:
        reasons.append(value)


def _positive_sim_id(value):
    return value if type(value) is int and value > 0 else None


def _guest_identity(guest_list):
    """Canonicalize every public guest-list input consumed by the situation seed."""
    guests = []
    try:
        for guest in guest_list.guest_info_gen():
            guest_id = _positive_sim_id(guest.sim_id)
            if guest_id is None:
                return None
            job_guid = _sc.tuning_guid(guest.job_type)
            if job_guid is None:
                return None
            role_state = guest.persisted_role_state_type
            role_state_guid = None if role_state is None else _sc.tuning_guid(role_state)
            if role_state is not None and role_state_guid is None:
                return None
            role_state_identity = (
                ("none",) if role_state is None else ("tuning", role_state_guid)
            )
            guests.append((
                str(guest_id),
                job_guid,
                int(guest.spawning_option),
                int(guest.request_priority),
                bool(guest.expectation_preference),
                bool(guest.accept_alternate_sim),
                role_state_identity,
                int(guest.hire_cost),
                int(guest.common_blacklist_categories),
                bool(guest.elevated_importance_override),
                bool(guest.for_persisted_sim),
                bool(guest.reservation),
            ))
        host_sim_id = _positive_sim_id(guest_list.host_sim_id)
        if host_sim_id is None:
            return None
        filter_value = guest_list.filter_requesting_sim_id
        if (filter_value is None
                or (type(filter_value) is int
                    and filter_value == _NATIVE_NO_TARGET)):
            filter_sim_id = None
        else:
            filter_sim_id = _positive_sim_id(filter_value)
            if filter_sim_id is None:
                return None
        return (
            "guest_list",
            bool(guest_list.invite_only),
            str(host_sim_id),
            None if filter_sim_id is None else str(filter_sim_id),
            tuple(sorted(guests)),
        )
    except Exception:
        return None


def _required_activity_ids(situation_type):
    selection = getattr(situation_type, "activity_selection", None)
    required = getattr(selection, "required_activities", None) if selection is not None else None
    if not required:
        return ()
    ids = []
    try:
        for activity in required:
            guid = _sc.tuning_guid(activity)
            if guid is None:
                return None
            ids.append(guid)
    except Exception:
        return None
    return tuple(sorted(ids))


def _plan_matches_identity(plan):
    """Reject a cached plan if any exact scheduler input changed after enumeration."""
    try:
        identity = plan["identity"]
        return (
            len(identity) == 7
            and _sc.tuning_guid(plan["situation"]) == int(identity[0])
            and _guest_identity(plan["guest_list"]) == tuple(identity[2])
            and int(plan["zone_id"]) == int(identity[3])
            and int(plan["scheduled_time"].absolute_ticks()) == int(identity[4])
            and bool(plan["scoring_enabled"]) is bool(identity[5])
            and tuple(plan["activity_ids"]) == tuple(identity[6])
            and _required_activity_ids(plan["situation"]) == tuple(identity[6])
        )
    except Exception:
        return False


def valid_plan(plan):
    """Validate the exact opaque plan contract owned by the calendar capability."""
    return (
        isinstance(plan, dict)
        and set(plan) == _PLAN_KEYS
        and type(plan["zone_id"]) is int
        and plan["zone_id"] > 0
        and type(plan["scoring_enabled"]) is bool
        and isinstance(plan["activity_ids"], tuple)
        and isinstance(plan["identity"], tuple)
        and _plan_matches_identity(plan)
    )


def _build_guest_list(situation_type, sim, sim_info, host_sim_id, job_manager):
    from situations.situation_guest_list import (
        SituationGuestInfo,
        SituationGuestList,
        SituationInvitationPurpose,
    )

    guest_list = SituationGuestList(
        invite_only=bool(situation_type.force_invite_only),
        host_sim_id=host_sim_id,
    )
    assignments = situation_type.get_prepopulated_job_for_sims(sim, None)
    if assignments:
        for raw_sim_id, job_id in assignments:
            sim_id = _positive_sim_id(raw_sim_id)
            if sim_id is None:
                return None
            job = job_manager.get(job_id)
            if job is None or not job.can_sim_be_given_job(sim_id, sim_info):
                return None
            guest_list.add_guest_info(SituationGuestInfo.construct_from_purpose(
                sim_id, job, SituationInvitationPurpose.INVITED
            ))
    else:
        default_job = situation_type.default_job()
        if (default_job is None
                or not default_job.can_sim_be_given_job(host_sim_id, sim_info)):
            return None
        guest_list.add_guest_info(SituationGuestInfo.construct_from_purpose(
            host_sim_id, default_job, SituationInvitationPurpose.INVITED
        ))

    extended = situation_type.get_extended_guest_list(guest_list=guest_list)
    return extended


def _zone_for(situation_type, sim_info, guest_list):
    try:
        guest_ids = [_positive_sim_id(guest.sim_id) for guest in guest_list.guest_info_gen()]
        if any(sim_id is None for sim_id in guest_ids):
            return None
        candidates = situation_type.get_possible_zone_ids_for_situation(
            host_sim_info=sim_info, guest_ids=guest_ids
        )
        zones = sorted(set(int(zone_id) for zone_id in candidates if int(zone_id) > 0))
    except Exception:
        return None
    if not zones:
        return None
    try:
        import services
        current = int(services.current_zone_id())
        if current in zones:
            return current
    except Exception:
        pass
    return zones[0]


def enumerate_plans(sim_info):
    """Return ``(plans, reasons)`` using only contracts present in the target EA build.

    One Sim-hour matches the native player-planned drama node's bounded advance-notice scale:
    ``create_situation`` accepts an exact ``DateAndTime`` and that public scheduler takes over from
    there. The exact tick is part of the plan identity, so a refreshed menu cannot silently
    substitute a different appointment for a previously offered action.
    """
    reasons = []
    plans = []
    try:
        host_sim_wire_id = _sc.wire_sim_id(sim_info)
        host_sim_id = int(host_sim_wire_id)
    except (TypeError, ValueError):
        return [], ["calendar_sim_identity_unavailable"]
    try:
        import mtx
        import services
        import sims4.resources
        from date_and_time import create_time_span
        from situations.situation_types import SituationCreationUIOption

        sim = sim_info.get_sim_instance()
        time_service = services.time_service()
        situation_manager = services.get_zone_situation_manager()
        situation_types = services.get_instance_manager(sims4.resources.Types.SITUATION)
        job_manager = services.get_instance_manager(sims4.resources.Types.SITUATION_JOB)
        if sim is None:
            return [], ["calendar_sim_unavailable"]
        if (time_service is None or situation_manager is None
                or situation_types is None or job_manager is None):
            return [], ["calendar_tuning_unavailable"]

        scheduled_time = time_service.sim_now + create_time_span(hours=_PLAN_HORIZON_HOURS)
        scheduled_ticks = int(scheduled_time.absolute_ticks())
        types = tuple(situation_types.types.values())
    except Exception:
        return [], ["calendar_contract_unavailable"]

    for situation_type in sorted(types, key=lambda value: _sc.tuning_guid(value) or 0):
        try:
            situation_guid = _sc.tuning_guid(situation_type)
            if situation_guid is None:
                _reason(reasons, "calendar_situation_without_guid")
                continue
            if situation_type.creation_ui_option != SituationCreationUIOption.AVAILABLE:
                continue
            entitlement = getattr(situation_type, "entitlement", None)
            if entitlement and not mtx.has_entitlement(entitlement):
                continue
            if not situation_type.is_situation_available(
                    sim, _NATIVE_NO_TARGET):
                continue

            guest_list = _build_guest_list(
                situation_type, sim, sim_info, host_sim_id, job_manager
            )
            if guest_list is None:
                _reason(reasons, "calendar_required_guests_unbound")
                continue
            guest_identity = _guest_identity(guest_list)
            if guest_identity is None or not guest_identity[-1]:
                _reason(reasons, "calendar_required_guests_unencodable")
                continue
            zone_id = _zone_for(situation_type, sim_info, guest_list)
            if zone_id is None or not situation_type.is_venue_location_valid(zone_id):
                _reason(reasons, "calendar_required_venue_unbound")
                continue
            activity_ids = _required_activity_ids(situation_type)
            if activity_ids is None:
                _reason(reasons, "calendar_required_activities_unencodable")
                continue
            scoring = bool(sim_info.household.situation_scoring_enabled)
            identity = (
                situation_guid,
                host_sim_wire_id,
                guest_identity,
                int(zone_id),
                scheduled_ticks,
                scoring,
                activity_ids,
            )
            plans.append({
                "situation": situation_type,
                "guest_list": guest_list,
                "zone_id": int(zone_id),
                "scheduled_time": scheduled_time,
                "scoring_enabled": scoring,
                "activity_ids": activity_ids,
                "identity": identity,
            })
        except Exception:
            _reason(reasons, "calendar_plan_binding_failed")
    return plans, reasons


def validate_plan(plan, sim_info):
    """Return an outcome only when the bound plan is no longer executable."""
    if not valid_plan(plan):
        return queued_actions.result("gone")
    try:
        host_sim_wire_id = _sc.wire_sim_id(sim_info)
    except (TypeError, ValueError):
        return queued_actions.result("gone")
    try:
        import services

        if host_sim_wire_id != plan["identity"][1]:
            return queued_actions.result("gone")
        sim = sim_info.get_sim_instance()
        if sim is None or not _plan_matches_identity(plan):
            return queued_actions.result("gone")
        if services.time_service().sim_now >= plan["scheduled_time"]:
            return queued_actions.result("gone")
        situation_type = plan["situation"]
        if not situation_type.is_situation_available(
                sim, _NATIVE_NO_TARGET):
            return queued_actions.result("gone")
        if not situation_type.is_venue_location_valid(plan["zone_id"]):
            return queued_actions.result("gone")
        sim_info_manager = services.sim_info_manager()
        for guest in plan["guest_list"].guest_info_gen():
            guest_id = _positive_sim_id(guest.sim_id)
            if guest_id is None:
                return queued_actions.result("gone")
            if sim_info_manager.get(guest_id) is None:
                return queued_actions.result("gone")
            if not guest.job_type.can_sim_be_given_job(guest_id, sim_info):
                return queued_actions.result("gone")

        if services.get_zone_situation_manager() is None:
            return queued_actions.result("failed")
        return None
    except Exception as exc:
        return queued_actions.result("failed", exc)


def execute_plan(plan, sim_info):
    """Revalidate and schedule one exact plan from inside the queued capability."""
    invalid = validate_plan(plan, sim_info)
    if invalid is not None:
        return invalid
    try:
        import services

        situation_manager = services.get_zone_situation_manager()
        situation_id = situation_manager.create_situation(
            plan["situation"],
            guest_list=plan["guest_list"],
            user_facing=True,
            zone_id=plan["zone_id"],
            scoring_enabled=plan["scoring_enabled"],
            scheduled_time=plan["scheduled_time"],
            activity_id_list=list(plan["activity_ids"]) or None,
        )
        if situation_id is None:
            return queued_actions.result("failed")
        return queued_actions.result("acted")
    except Exception as exc:
        return queued_actions.result("failed", exc)
