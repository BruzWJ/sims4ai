# Python 3.7 compatible.
# Pulls live data from the Sims 4 game engine and returns a JSON-serializable dict.
# The server formats the LLM prompt; this module never builds prose.

import logging
import math
import re
import threading

import services
import sims4.resources

_log = logging.getLogger("sims4ai.sim_context")
_CONTRACT_LOCK = threading.Lock()
_CONTRACT_ERRORS = {}


def _contract_failed(stage, error):
    with _CONTRACT_LOCK:
        _CONTRACT_ERRORS[str(stage)] = str(error)


def _contract_ok(stage):
    with _CONTRACT_LOCK:
        _CONTRACT_ERRORS.pop(str(stage), None)


def contract_errors():
    with _CONTRACT_LOCK:
        return [
            {"stage": stage, "message": message}
            for stage, message in sorted(_CONTRACT_ERRORS.items())
        ]


def contract_healthy(stage=None):
    with _CONTRACT_LOCK:
        return not _CONTRACT_ERRORS if stage is None else str(stage) not in _CONTRACT_ERRORS


def reset_contract_health():
    with _CONTRACT_LOCK:
        _CONTRACT_ERRORS.clear()


def wire_sim_id(sim_info):
    """Serialize the target build's positive native SimInfo id into the sole wire identity."""
    value = getattr(sim_info, "sim_id", None) if sim_info is not None else None
    if type(value) is not int or value <= 0:
        raise ValueError("SimInfo.sim_id must be a positive native integer")
    return str(value)


def tuning_guid(value):
    try:
        return int(value.guid64)
    except Exception:
        return None


def get_active_sim_info():
    client = services.client_manager().get_first_client()
    if client is None:
        return None
    # SimInfo remains available while the Sim has no off-lot/rabbit-hole instance.
    return client.active_sim_info


def household_identity():
    """Return (household_id, household_name) for grouping, or None when the read FAILED.

    Grouping only — identity stays (player_id, sim_id). Every Sim in The Sims 4 belongs to a named
    household, so a missing household is a degraded read to retry, never a fact to publish: None is
    that failure signal, distinct from a real identity, so the roster sync can refuse rather than
    blank a known household. Non-raising on the sim thread, stdlib only, Python 3.7.
    """
    try:
        household = services.active_household()
        if household is None:
            raise ValueError("no active household")
        hid = household.id
        name = household.name
        if type(hid) is not int or hid <= 0:
            raise ValueError("household.id must be a positive native integer")
        if not name:
            raise ValueError("household has no name")
        return (str(hid), str(name))
    except Exception as e:
        _log.warning("[Sims4AI] household identity read failed: %s", e)
        return None


def household_sim_infos():
    """Return every household SimInfo, instanced or not, from the sole roster enumeration."""
    try:
        household = services.active_household()
        if household is None:
            _contract_ok("household_roster")
            return []
        generator = household.sim_info_gen
        infos = list(generator())
        for info in infos:
            wire_sim_id(info)
        _contract_ok("household_roster")
        return infos
    except Exception as e:
        _contract_failed("household_roster", e)
        _log.warning("[Sims4AI] household read failed: %s", e)
        return None


def household_roster():
    """Project the SimInfo roster; None means failure and [] means a verified empty household."""
    infos = household_sim_infos()
    if infos is None:
        return None
    return [
        {"sim_id": wire_sim_id(info), "sim_name": full_name(info)}
        for info in infos
    ]


def full_name(info):
    """The Sim's display name, or None when the engine cannot answer.

    None rather than a placeholder: a caller that wants to show something anyway supplies its
    own word for "unknown", and a caller that must not invent one can tell the difference.
    """
    first = getattr(info, "first_name", "") or ""
    last = getattr(info, "last_name", "") or ""
    name = (first + " " + last).strip()
    return name or None


def _get_needs(sim_info):
    """Normalize every engine-visible motive using its live range and canonical identity."""
    out = {}
    tracker = getattr(sim_info, "commodity_tracker", None)
    if tracker is None:
        _contract_failed("motives", "commodity_tracker is unavailable")
        return out
    try:
        commodities = list(tracker)
    except Exception as e:
        _contract_failed("motives", e)
        return out
    for commodity in commodities:
        try:
            stat_type = getattr(commodity, "stat_type", None)
            visible = commodity.is_visible
            if not visible:
                continue
            val = commodity.get_value()
            max_val = getattr(commodity, "max_value", 100)
            min_val = getattr(commodity, "min_value", -100)
            if max_val == min_val:
                continue
            pct = ((val - min_val) / (max_val - min_val)) * 100
            key = motive_key(stat_type)
            if not key:
                continue
            out[key] = round(max(0, min(100, pct)))
        except Exception as e:
            _contract_failed("motives", e)
            return {}
    _contract_ok("motives")
    return out


def tuning_name(obj):
    """Name tuning classes directly and live tuning instances through their class."""
    return getattr(obj, "__name__", None) or obj.__class__.__name__


def humanize_tuning_name(name):
    """Strip engine prefixes and render a tuning identifier as ordinary words."""
    for junk in ("AspirationTrack_", "Aspiration_", "aspiration_", "trait_", "Trait_",
                 "Mood_", "mood_", "Career_", "career_", "Situation_", "situation_",
                 "DramaNode_", "dramaNode_"):
        name = name.replace(junk, "")
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", name)  # BestsellingAuthor -> Bestselling Author
    return name.replace("_", " ").strip().title()


def motive_key(value):
    """Canonical full motive identity shared by perception and affordance commodity flags."""
    raw = tuning_name(value) if value is not None else ""
    raw = re.sub(r"^(?:(?:commodity|statistic|motive)_?)+", "", raw, flags=re.I)
    raw = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", raw)
    return re.sub(r"[^a-zA-Z0-9]+", "_", raw).strip("_").lower() if raw else ""


# Trait types a Sim would never say about itself, by the engine's OWN classification.
#
# Every `is_*_trait` predicate on EA's Trait is literally `trait_type == TraitType.X`, so
# trait_type is the one discriminator and there is nothing else to consult. A Sim carries dozens
# of equipped traits the player never sees: CAS gender plumbing, species, handedness, orientation
# and hidden milestone flags. An infant was being told it was "Gender Options Pregnancy Can Not
# Impregnate, Rel Expectations Physical Exclusivity Yes, Occult No Occult" — machine rows read
# back at a person as though they were personality.
#
# Each exclusion is either invisible by definition or ALREADY said somewhere it belongs:
#   GENDER_OPTIONS / HIDDEN            EA's own words for "not shown to the player"
#   ASPIRATION                         said as the life goal (_get_aspiration)
#   LIKE / DISLIKE / *_PREFERENCE      said as taste (_get_preferences)
# Everything else survives — personality, gameplay rewards, fears, lifestyles, temperaments — so
# new trait types from future packs are spoken by default rather than silently swallowed.
_UNSPOKEN_TRAIT_TYPES = frozenset((
    "GENDER_OPTIONS", "HIDDEN", "ASPIRATION",
    "LIKE", "DISLIKE", "GAMEPLAY_OBJECT_PREFERENCE",
))


def _trait_is_spoken(trait):
    """True when the game itself would show this trait as part of who the Sim is."""
    trait_type = getattr(trait, "trait_type", None)
    if trait_type is None:
        # No classification to go on: say it rather than silently drop something real.
        return True
    return getattr(trait_type, "name", str(trait_type)) not in _UNSPOKEN_TRAIT_TYPES


def _get_traits(sim_info):
    out = []
    try:
        tracker = getattr(sim_info, "trait_tracker", None)
        if tracker is None:
            return out
        for trait in tracker.equipped_traits:
            if _trait_is_spoken(trait):
                out.append(humanize_tuning_name(tuning_name(trait)))
    except Exception:
        pass
    return out


def _get_aspiration(sim_info):
    """Read the game-owned active aspiration, current milestone, and verified progress."""
    try:
        tracker = getattr(sim_info, "aspiration_tracker", None)
        if tracker is None:
            return None
        track = getattr(tracker, "active_track", None)
        if track is None:
            return None
        name = getattr(track, "__name__", None)
        if not name:
            return None

        milestones = list(getattr(track, "aspirations", {}).values())
        current = None
        current_objs = ()
        for m in milestones:
            try:
                if tracker.milestone_completed(m):
                    continue
                elif current is None:
                    current = m
                    current_objs = tuple(tracker.get_objectives(m) or ())
            except Exception:
                continue

        progress = None
        if current is not None and current_objs:
            try:
                done = sum(1 for o in current_objs if tracker.objective_completed(o))
                progress = round(float(done) / float(len(current_objs)), 2)
            except Exception:
                progress = None

        return {
            "name": humanize_tuning_name(name),
            "milestone": humanize_tuning_name(tuning_name(current)) if current is not None else None,
            "progress": progress,
            "complete": bool(milestones) and current is None,
        }
    except Exception:
        return None


def _available_aspiration_tracks(sim_info):
    """Enumerate current, non-hidden aspiration tracks that this Sim may pursue."""
    out = []
    try:
        mgr = services.get_instance_manager(sims4.resources.Types.ASPIRATION_TRACK)
        if mgr is None:
            return out
        for track in mgr.types.values():
            try:
                if getattr(track, "is_hidden_unlockable", False):
                    continue
                valid = getattr(track, "is_valid_for_sim", None)
                if valid is not None and not valid(sim_info):
                    continue
                avail = getattr(track, "is_available", None)
                if avail is not None and not avail():
                    continue
                name = tuning_name(track)
                cat = getattr(track, "category", None)
                out.append((track, name, cat))
            except Exception:
                continue
    except Exception:
        pass
    return out


def _get_aspiration_options(sim_info):
    return [
        {
            "aspiration": name,
            "label": humanize_tuning_name(name),
            "category": humanize_tuning_name(tuning_name(cat)) if cat is not None else None,
        }
        for _track, name, cat in _available_aspiration_tracks(sim_info)
    ]


def resolve_aspiration_track(sim_info, aspiration_id):
    """Resolve only a track that is eligible for this Sim at the moment of reflection mutation."""
    for track, name, _category in _available_aspiration_tracks(sim_info):
        if name == aspiration_id:
            return track
    return None


def _get_preferences(sim_info):
    """Read the preference traits exposed by the exact TraitTracker API."""
    tracker = getattr(sim_info, "trait_tracker", None)
    if tracker is None:
        return {"likes": [], "dislikes": []}
    return {
        "likes": _pref_labels(getattr(tracker, "likes", ())),
        "dislikes": _pref_labels(getattr(tracker, "dislikes", ())),
    }


def _pref_labels(traits):
    """Use tuning names; display_name is an unresolved localized-string factory here."""
    out = []
    for t in traits:
        name = getattr(t, "__name__", None)
        if name:
            out.append(humanize_tuning_name(name))
    return out


def _get_mood(sim_info):
    name = "Neutral"
    intensity = 0
    try:
        m = sim_info.get_mood()
        if m is not None:
            name = humanize_tuning_name(tuning_name(m))
        intensity = int(sim_info.get_mood_intensity() or 0)
    except Exception:
        pass
    return {"name": name, "intensity": intensity}


def _get_skills(sim_info):
    out = {}
    try:
        tracker = getattr(sim_info, "skill_tracker", None)
        if tracker is None:
            return out
        for skill in tracker:
            n = skill.stat_type.__name__ if hasattr(skill.stat_type, "__name__") else str(skill.stat_type)
            n = humanize_tuning_name(n.replace("skill_", "").replace("Skill_", ""))
            level = int(skill.get_user_value())
            if level > 0:
                out[n] = level
    except Exception:
        pass
    return out


def _get_career(sim_info):
    try:
        tracker = getattr(sim_info, "career_tracker", None)
        if not tracker:
            return None
        for career in tracker.careers.values():
            return {
                "name": humanize_tuning_name(tuning_name(career)),
                "level": getattr(career, "level", 0),
            }
    except Exception:
        pass
    return None


def _get_relationships(sim_info, limit=5):
    out = []
    try:
        tracker = getattr(sim_info, "relationship_tracker", None)
        if not tracker:
            return out
        sim_info_mgr = services.sim_info_manager()
        for rel in tracker:
            tid = getattr(rel, "target_sim_id", None)
            if not tid or sim_info_mgr is None:
                continue
            tinfo = sim_info_mgr.get(tid)
            if tinfo:
                friendship = romance = 0
                try:
                    friendship = round(tracker.get_relationship_score(tid, 0))
                    romance = round(tracker.get_relationship_score(tid, 1))
                except Exception:
                    pass
                out.append({
                    "name": "%s %s" % (tinfo.first_name, tinfo.last_name),
                    "friendship": friendship,
                    "romance": romance,
                })
    except Exception:
        pass
    return out[:limit]


def queue_state(sim_info, limit=5):
    """Read the live interaction queue once; missing or unreadable queues are never idle."""
    out = {
        "on_lot": False,
        "is_idle": False,
        "current_action": "Idle",
        "queued_actions": [],
        "serviced_commodities": [],
    }
    try:
        sim = sim_info.get_sim_instance()
        if sim is None:
            return out
        out["on_lot"] = True
        queue = getattr(sim, "queue", None)
        if queue is None:
            return out
        queued = [] if len(queue) == 0 else list(queue)
        running = getattr(queue, "running", None)
        out["is_idle"] = running is None and len(queued) == 0
        if running is not None:
            out["current_action"] = humanize_tuning_name(
                tuning_name(running.__class__))
        out["queued_actions"] = [
            humanize_tuning_name(tuning_name(item.__class__)) for item in queued[:limit]
        ]
        commodities = set()
        for interaction in queued + ([] if running is None else [running]):
            affordance = getattr(interaction, "affordance", None) or interaction.__class__
            for commodity in (getattr(affordance, "commodity_flags", None) or ()):
                name = motive_key(commodity)
                if name:
                    commodities.add(name)
        out["serviced_commodities"] = sorted(commodities)
    except Exception:
        out["is_idle"] = False
    return out


def _inventory(items):
    try:
        return [
            {
                "name": humanize_tuning_name(str(getattr(item, "catalog_name", None)
                                        or item.__class__.__name__)),
                "count": int(item.stack_count()),
                "value": int(getattr(item, "current_value", 0) or 0),
            }
            for item in items
        ]
    except Exception:
        return []


def _reward_points(sim_info):
    try:
        tracker = getattr(sim_info, "satisfaction_tracker", None)
        return 0 if tracker is None else int(tracker.get_satisfaction_points())
    except Exception:
        return 0


def _capture_location(sim, objects, objects_complete):
    """Project Build/Buy floor blocks and stable interior Go Here targets."""
    out = {}
    targets = []
    complete = objects_complete
    try:
        import random

        import build_buy
        from plex.plex_enums import INVALID_PLEX_ID
        from sims4.geometry import (
            CompoundPolygon,
            Polygon,
            random_uniform_points_in_compound_polygon,
        )
        zone_id = services.current_zone_id()
        plex_service = services.get_plex_service()
        plex_id = plex_service.get_active_zone_plex_id() or INVALID_PLEX_ID
        blocks = build_buy.get_all_block_polygons(plex_id)
        for block_id, block_data in blocks.items():
            poly_data, level = block_data
            polygons = []
            for vertices in poly_data:
                polygon = Polygon(list(reversed(vertices)))
                polygon.normalize()
                if polygon.area() > 0:
                    polygons.append(polygon)
            if not polygons:
                continue
            # Deterministically sample the largest component so the interior target stays stable.
            rng = random.Random("%s|%s" % (block_id, level))
            representative = max(polygons, key=lambda polygon: polygon.area())
            points = random_uniform_points_in_compound_polygon(
                CompoundPolygon((representative,)), num=1, random=rng
            )
            if not points:
                continue
            point = points[0]
            out[str(block_id)] = {
                "block_id": str(block_id), "name": "area %s" % block_id,
                "position": [float(point.x), float(getattr(point, "y", 0.0)), float(point.z)],
                "level": int(level), "notable": [],
            }
            targets.append({
                "kind": "area",
                "semantic_id": "area:%s:%s" % (block_id, int(level)),
                "label": "Go to area %s" % block_id,
                "target_label": "area %s" % block_id,
                "position": out[str(block_id)]["position"],
                "level": int(level),
            })

        for obj in objects:
            pos = getattr(obj, "position", None)
            level = int(getattr(obj, "level", 0) or 0)
            if pos is None:
                continue
            block = build_buy.get_block_id(zone_id, pos, level)
            row = out.get(str(block))
            if row is None:
                continue
            label = humanize_tuning_name(obj.__class__.__name__)
            if label not in row["notable"] and len(row["notable"]) < 8:
                row["notable"].append(label)
            if len(row.setdefault("_notable_targets", [])) < 8:
                ident = getattr(obj, "id", None)
                if ident is None:
                    ident = getattr(getattr(obj, "sim_info", None), "sim_id", None)
                if ident is not None:
                    row["_notable_targets"].append(obj)
                    targets.append({
                        "kind": "object",
                        "semantic_id": "object:%s" % ident,
                        "label": "Go to %s" % label,
                        "target_label": label,
                        "position": [
                            float(pos.x), float(getattr(pos, "y", 0.0)), float(pos.z)
                        ],
                        "level": level,
                    })
        sim_pos = getattr(sim, "position", None)
        current = build_buy.get_block_id(zone_id, sim_pos, int(getattr(sim, "level", 0)))
    except Exception:
        complete = False
        out = {}
        current = None
    projected = [
        {"name": row["name"], "notable": list(row["notable"])}
        for row in out.values()
    ]
    return {
        "perception": {
            "current": "area %s" % current if current is not None else None,
            "map": projected,
        },
        "complete": complete,
        "targets": tuple(targets),
    }


def capture_decision_sources(sim_info):
    """Materialize each shared live source once for independent decision projections."""
    try:
        sim = sim_info.get_sim_instance()
    except Exception:
        sim = None
    inventory_items = ()
    inventory_complete = True
    try:
        inventory = None if sim is None else sim.inventory_component
        if inventory is not None:
            inventory_items = tuple(inventory)
    except Exception:
        inventory_complete = False
    objects = ()
    objects_complete = True
    try:
        manager = services.object_manager()
        if manager is None:
            objects_complete = False
        else:
            objects = tuple(manager.get_valid_objects_gen())
    except Exception:
        objects_complete = False
    return {
        "sim": sim,
        "inventory_items": inventory_items,
        "inventory_complete": inventory_complete,
        "objects": objects,
        "objects_complete": objects_complete,
        "location": _capture_location(sim, objects, objects_complete),
    }


def _calendar():
    try:
        service_getter = getattr(services, "calendar_service", None)
        service = None if service_getter is None else service_getter()
        if service is None:
            return []
        out = []
        for stored in list(service._event_data_map.values())[:12]:
            event = stored()
            if event is None:
                continue
            row = {"name": humanize_tuning_name(tuning_name(event))}
            start = event.get_calendar_start_time()
            if start is not None:
                row["starts_at"] = str(start)
            out.append(row)
        return out
    except Exception:
        return []


def _weather():
    try:
        service_getter = getattr(services, "weather_service", None)
        service = None if service_getter is None else service_getter()
        weather_types = None if service is None else service._current_weather_types
        if not weather_types:
            return None
        return ", ".join(humanize_tuning_name(tuning_name(value)) for value in weather_types)
    except Exception:
        return None


def _clubs(sim_info):
    out = []
    try:
        service = services.get_club_service()
        for club in service.get_clubs_for_sim_info(sim_info) or ():
            name = getattr(club, "name", None) or humanize_tuning_name(club.__class__.__name__)
            gathering = getattr(service, "clubs_to_gatherings_map", {}).get(club)
            out.append({"name": str(name), "gathering": gathering is not None})
    except Exception:
        pass
    return out


def _at_work(sim_info):
    try:
        ct = getattr(sim_info, "career_tracker", None)
        return ct is not None and bool(getattr(ct, "currently_at_work", False))
    except Exception:
        return False


def _get_world_state():
    # These clock members are one exact wire contract. A temporarily unavailable game clock is
    # represented by null fields, never by omitting keys or changing their types.
    out = {
        "day": None,
        "sim_time": None,
        "abs_ticks": None,
        "game_speed": 1,
        "build_mode": False,
        "household_funds": None,
    }
    try:
        clock = services.game_clock_service()
        if clock:
            speed = getattr(clock, "clock_speed", None)
            if speed is not None and hasattr(speed, "value"):
                value = speed.value
                if (isinstance(value, (int, float)) and not isinstance(value, bool)
                        and math.isfinite(value)):
                    out["game_speed"] = value
            now = clock.now()
            if now:
                out["sim_time"] = "%02d:%02d" % (now.hour(), now.minute())
                day = int(now.day())
                if 0 <= day <= 6:
                    out["day"] = day
                try:
                    ticks = int(now.absolute_ticks())
                    if ticks >= 0:
                        out["abs_ticks"] = ticks
                except Exception:
                    pass
        try:
            import build_buy
            out["build_mode"] = bool(build_buy.is_build_buy_mode())
        except Exception:
            pass
        client = services.client_manager().get_first_client()
        if client and getattr(client, "household", None):
            out["household_funds"] = client.household.funds.money
    except Exception:
        pass
    return out


def build_context_dict(sim_info, sources):
    """Return a JSON-serializable dict describing the live Sim state."""
    name = "%s %s" % (sim_info.first_name, sim_info.last_name)
    age = str(sim_info.age)
    queue = queue_state(sim_info)
    return {
        "sim_name": name,
        "sim_id": wire_sim_id(sim_info),
        "age": age,
        "mood": _get_mood(sim_info),
        "needs": _get_needs(sim_info),
        "traits": _get_traits(sim_info),
        # Game-authored identity stays live and separate from the agent-authored soul.
        "aspiration": _get_aspiration(sim_info),
        "aspiration_reward_points": _reward_points(sim_info),
        "aspiration_options": _get_aspiration_options(sim_info),
        "preferences": _get_preferences(sim_info),
        "skills": _get_skills(sim_info),
        "career": _get_career(sim_info),
        "relationships": _get_relationships(sim_info),
        "inventory": _inventory(sources["inventory_items"]),
        "location": sources["location"]["perception"],
        "calendar": _calendar(),
        "weather": _weather(),
        "clubs": _clubs(sim_info),
        "current_action": queue["current_action"],
        "queued_actions": queue["queued_actions"],
        "world": _get_world_state(),
        "on_lot": queue["on_lot"],
        "is_idle": queue["is_idle"],
        "at_work": _at_work(sim_info),
        "serviced_commodities": queue["serviced_commodities"],
    }


def build_decision_context(sim_info, sources):
    """Build the one exact perception contract required before any model decision."""
    context = build_context_dict(sim_info, sources)
    if not contract_healthy("motives"):
        raise ValueError("motive perception unavailable")
    return context
