# Python 3.7 compatible.
# Pulls live data from the Sims 4 game engine and returns a JSON-serializable dict.
# The server formats the LLM prompt; this module never builds prose.

import logging
import math
import re
import threading

try:
    import services
except ImportError:
    services = None  # tests stub this; real game always has it

try:
    import sims4.resources  # noqa: F401
except ImportError:
    pass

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


def get_active_sim_info():
    if services is None:
        return None
    client = services.client_manager().get_first_client()
    if client is None:
        return None
    # `active_sim_info` is the SimInfo directly and survives the Sim not being instanced.
    # `active_sim` is the instanced object and is None during a rabbit-hole career, travel, or
    # any off-lot state — exactly the moments this is called — so `client.active_sim.sim_info`
    # raised AttributeError and took the whole context snapshot (and the event) with it.
    return client.active_sim_info


def household_identity():
    """The household this Sim lives in: (id, name), either possibly None.

    Grouping only — the control plane shows one section per household so a player with several
    families does not get one flat list of names. It is deliberately NOT part of identity: that
    stays (player_id, sim_id), so a Sim keeps one continuous life when it moves house or marries
    out. Reading it wrong therefore mislabels a heading, and never splits a life in two.
    """
    if services is None:
        return (None, None)
    try:
        household = services.active_household()
        if household is None:
            return (None, None)
        hid = household.id
        name = household.name
        if hid is not None and (type(hid) is not int or hid <= 0):
            raise ValueError("household.id must be a positive native integer")
        return (
            None if hid is None else str(hid),
            None if not name else str(name),
        )
    except Exception as e:
        _log.warning("[Sims4AI] household identity read failed: %s", e)
        return (None, None)


def household_sim_infos():
    """Every `SimInfo` in the player's household, spawned or not.

    THE enumeration. `household_roster()` builds its wire dicts from this, and `main.get_driven_sims`
    hands these objects straight to the event layer — one walk of the household, two shapes, so the
    roster the server registers and the Sims the mod drives can never disagree about who lives here.
    """
    if services is None:
        _contract_failed("household_roster", "services.active_household is unavailable")
        return None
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
    """The household as the server's roster wire shape: [{sim_id, sim_name}].

    Reads `SimInfo`, never the instanced `Sim`: a household member at work in a rabbit hole has no
    instance, and requiring one would silently drop exactly the Sims the roster exists to make
    visible. Whether such a Sim can be DRIVEN right now is a separate question, answered per event
    by what the game affords.

    Returns None on contract failure and [] only for a successfully read empty household. Callers
    must clear their enabled projection on None rather than reusing stale roster state.
    """
    infos = household_sim_infos()
    if infos is None:
        return None
    return [
        {"sim_id": wire_sim_id(info), "sim_name": _full_name(info)}
        for info in infos
    ]


def _full_name(info):
    first = getattr(info, "first_name", "") or ""
    last = getattr(info, "last_name", "") or ""
    name = (first + " " + last).strip()
    return name or None


def _safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _get_needs(sim_info):
    """Every VISIBLE motive the game tracks for THIS Sim — dynamically, never a frozen list.

    The base six plus whatever the Sim's packs/occult add (vampire thirst, werewolf fury, pet needs,
    …). No hardcoded catalogue: we keep exactly what the engine marks with its verified
    `is_visible` member. Range is read from the stat, not
    assumed. Wire keys are canonical motive identities; presentation is owned by the server prompt.
    """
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
            raw = _tuning_name(stat_type) if stat_type is not None else ""
            visible = commodity.is_visible
            if not visible or raw == "":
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


def _tuning_name(obj):
    """The usable name of a Sims 4 tuning object, whether it is a CLASS or an INSTANCE.

    Tuning CLASSES — traits, moods, aspiration tracks — are built by a metaclass, so
    `obj.__class__.__name__` is the METACLASS name ("HashedTunedInstanceMetaclass"), never the
    thing's own name. The class itself carries `__name__` ("trait_Cheerful"), which is what we
    want. A live INSTANCE (a career object) has no `__name__`, and there `__class__.__name__` is
    already correct. Preferring `__name__` and falling back covers both without guessing which is
    which.

    This was a real, silent bug: `_get_traits` used `__class__.__name__`, so every trait in the
    character sheet rendered as "Hashedtunedinstancemetaclass" — the game-authored personality the
    whole platform leans on was garbage, with nothing flagging it.
    """
    return getattr(obj, "__name__", None) or obj.__class__.__name__


def _prettify(name):
    """A tuning name into something a person would say. Strips the game-y prefixes and splits
    CamelCase so the label reads as an ordinary phrase, never an engine identifier — the agent
    must never be handed a string that gives away it is looking at game internals."""
    for junk in ("AspirationTrack_", "Aspiration_", "aspiration_", "trait_", "Trait_",
                 "Mood_", "mood_", "Career_", "career_", "Situation_", "situation_",
                 "DramaNode_", "dramaNode_"):
        name = name.replace(junk, "")
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", name)  # BestsellingAuthor -> Bestselling Author
    return name.replace("_", " ").strip().title()


def motive_key(value):
    """Canonical full motive identity shared by perception and affordance commodity flags."""
    raw = _tuning_name(value) if value is not None else ""
    raw = re.sub(r"^(?:(?:commodity|statistic|motive)_?)+", "", raw, flags=re.I)
    raw = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", raw)
    return re.sub(r"[^a-zA-Z0-9]+", "_", raw).strip("_").lower() if raw else ""


def _get_traits(sim_info):
    out = []
    try:
        tracker = getattr(sim_info, "trait_tracker", None)
        if tracker is None:
            return out
        for trait in tracker.equipped_traits:
            out.append(_prettify(_tuning_name(trait)))
    except Exception:
        pass
    return out


def _get_aspiration(sim_info):
    """The Sim's ACTIVE life goal and how far along it is — read live from the game, which is the
    one long-term goal whose progress and completion the game itself verifies.

    Returns None when there is no active aspiration (babies/toddlers, or a Sim that never had one).
    Otherwise `{name, milestone, progress, complete}`:
      - name: the aspiration track (e.g. "Bestselling Author")
      - milestone: the current step's name, or None if the whole track is done
      - progress: fraction of the current milestone's objectives complete, 0..1, or None if it
        cannot be computed on this build (never a fabricated number)
      - complete: True when every milestone of the track is finished

    The game only accrues progress for the ACTIVE track — a track the Sim is not pursuing ticks
    nothing — which is exactly why picking a goal means making it active (see the set_aspiration
    tool), not recording a wish in our own table.
    """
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
        completed = 0
        current = None
        current_objs = ()
        for m in milestones:
            try:
                if tracker.milestone_completed(m):
                    completed += 1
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
            "name": _prettify(name),
            "milestone": _prettify(_tuning_name(current)) if current is not None else None,
            "progress": progress,
            "complete": bool(milestones) and current is None,
        }
    except Exception:
        return None


def _get_aspiration_options(sim_info):
    """The life ambitions THIS Sim could take on — the menu the agent chooses a goal from.

    ONLY per-Sim life aspirations (AspirationTrack). The game's whole-play achievements — "own 5
    houses", "max 20 careers" and the like — are a DIFFERENT resource type and never appear here,
    which is the point: a goal has to be something one Sim can actually reach in one life.

    Filtered further to what this Sim specifically can pursue, so a toddler is not offered an adult
    career track and a locked reward aspiration is not offered at all. Enumerating the manager is
    the exact thing EA's own aspiration panel does.

    Empty on any failure — the Sim simply has no options to weigh that week, never a mod error.
    """
    out = []
    try:
        import services
        import sims4.resources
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
                name = _tuning_name(track)
                cat = getattr(track, "category", None)
                out.append({
                    "aspiration": name,
                    "label": _prettify(name),
                    "category": _prettify(_tuning_name(cat)) if cat is not None else None,
                })
            except Exception:
                continue
    except Exception:
        pass
    return out


def _get_preferences(sim_info):
    """Likes and dislikes — the game's own model of what this person cares about.

    They ARE traits: `TraitTracker` mixes in `PreferenceTrackerMixin`, so `.likes` and `.dislikes`
    are the whole API. Base game since the May 2021 update, not Growing Together (which only added
    categories). Which preference traits exist varies by pack, so empty is normal.

    No try/except: every access below is a `getattr` with a default, so nothing here can raise. The
    previous version wrapped everything in a bare `except` AND guessed four names that do not
    exist — so it silently returned empty forever and the prompt simply omitted the lines. A bare
    except is exactly what let that hide.
    """
    tracker = getattr(sim_info, "trait_tracker", None)
    if tracker is None:
        return {"likes": [], "dislikes": []}
    return {
        "likes": _pref_labels(getattr(tracker, "likes", ())),
        "dislikes": _pref_labels(getattr(tracker, "dislikes", ())),
    }


def _pref_labels(traits):
    """Tuning names, not `display_name`.

    `display_name` is a TunableLocalizedStringFactory: it returns a protobuf that needs the client's
    string table to resolve, and it is TRUTHY — which is why an `or __name__` fallback would never
    fire and every label would come out as an object repr.
    """
    out = []
    for t in traits:
        name = getattr(t, "__name__", None)
        if name:
            out.append(_prettify(name))
    return out


def _get_mood(sim_info):
    name = "Neutral"
    intensity = 0
    try:
        m = sim_info.get_mood()
        if m is not None:
            name = _prettify(_tuning_name(m))
        intensity = int(_safe(sim_info.get_mood_intensity, 0) or 0)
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
            n = n.replace("skill_", "").replace("Skill_", "").replace("_", " ").title()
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
                "name": _prettify(_tuning_name(career)),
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
        sim_info_mgr = services.sim_info_manager() if services else None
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


def _get_current_action(sim_info):
    try:
        sim = sim_info.get_sim_instance()
        if sim and getattr(sim, "queue", None) and sim.queue.running:
            return sim.queue.running.__class__.__name__.replace("_", " ").title()
    except Exception:
        pass
    return "Idle"


def _get_queued_actions(sim_info, limit=5):
    out = []
    try:
        sim = sim_info.get_sim_instance()
        if sim and getattr(sim, "queue", None):
            for it in sim.queue:
                out.append(it.__class__.__name__.replace("_", " ").title())
    except Exception:
        pass
    return out[:limit]


def _serviced_commodities(sim_info):
    out = set()
    try:
        sim = sim_info.get_sim_instance()
        queue = getattr(sim, "queue", None)
        interactions = list(queue or ())
        running = getattr(queue, "running", None)
        if running is not None:
            interactions.append(running)
        for interaction in interactions:
            affordance = getattr(interaction, "affordance", None) or interaction.__class__
            for commodity in (getattr(affordance, "commodity_flags", None) or ()):
                name = motive_key(commodity)
                if name:
                    out.add(name)
    except Exception:
        pass
    return sorted(out)


def _inventory(sim_info):
    sim = sim_info.get_sim_instance()
    if sim is None:
        return []
    inventory = sim.inventory_component
    if inventory is None:
        return []
    return [
        {
            "name": _prettify(str(getattr(item, "catalog_name", None)
                                    or item.__class__.__name__)),
            "count": int(item.stack_count()),
            "value": int(getattr(item, "current_value", 0) or 0),
        }
        for item in inventory
    ]


def _reward_points(sim_info):
    tracker = getattr(sim_info, "satisfaction_tracker", None)
    return 0 if tracker is None else int(tracker.get_satisfaction_points())


def location_map(sim_info, include_complete=False):
    """Every floor block, with an interior representative point for Go Here.

    Object positions are not a map: an empty room disappears, and an object's coordinate is often
    inside its own routing footprint. Build/Buy owns the actual block polygons, including concave
    rooms and empty areas, so those polygons are the source of both the layout and route targets.
    """
    out = {}
    targets = []
    complete = True
    try:
        import build_buy
        import random
        from plex.plex_enums import INVALID_PLEX_ID
        from sims4.geometry import Polygon, CompoundPolygon, random_uniform_points_in_compound_polygon
        sim = sim_info.get_sim_instance()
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
            # EA's own polygon sampler always returns a point inside one of the component
            # polygons. Sampling the largest component with a deterministic RNG keeps the
            # advertised destination stable across turns even when a block has disconnected parts.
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

        objects = services.object_manager().get_valid_objects_gen()
        for obj in objects:
            pos = getattr(obj, "position", None)
            level = int(getattr(obj, "level", 0) or 0)
            if pos is None:
                continue
            block = build_buy.get_block_id(zone_id, pos, level)
            row = out.get(str(block))
            if row is None:
                continue
            label = _prettify(obj.__class__.__name__)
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
                        "object": obj,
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
    result = {"current": "area %s" % current if current is not None else None,
              "map": projected}
    if include_complete:
        result["_complete"] = complete
        result["_targets"] = targets
    return result


def _calendar():
    if services is None:
        return []
    service_getter = getattr(services, "calendar_service", None)
    if service_getter is None:
        return []
    service = service_getter()
    if service is None:
        return []
    out = []
    for stored in list(service._event_data_map.values())[:12]:
        event = stored()
        if event is None:
            continue
        row = {"name": _prettify(_tuning_name(event))}
        start = event.get_calendar_start_time()
        if start is not None:
            row["starts_at"] = str(start)
        out.append(row)
    return out


def _weather():
    if services is None:
        return None
    service_getter = getattr(services, "weather_service", None)
    if service_getter is None:
        return None
    service = service_getter()
    if service is None:
        return None
    weather_types = service._current_weather_types
    if not weather_types:
        return None
    return ", ".join(_prettify(_tuning_name(value)) for value in weather_types)


def _clubs(sim_info):
    out = []
    try:
        service = services.get_club_service()
        for club in service.get_clubs_for_sim_info(sim_info) or ():
            name = getattr(club, "name", None) or _prettify(club.__class__.__name__)
            gathering = getattr(service, "clubs_to_gatherings_map", {}).get(club)
            out.append({"name": str(name), "gathering": gathering is not None})
    except Exception:
        pass
    return out


def _extra_state(sim_info):
    """on_lot / is_idle / at_work — drive the autonomous decision path + dedupe."""
    out = {"on_lot": False, "is_idle": False, "at_work": False}
    try:
        sim = sim_info.get_sim_instance()
        out["on_lot"] = sim is not None
        q = getattr(sim, "queue", None) if sim is not None else None
        if q is not None:
            try:
                qlen = len(q)
            except Exception:
                qlen = 0
            out["is_idle"] = getattr(q, "running", None) is None and qlen == 0
    except Exception:
        pass
    try:
        ct = getattr(sim_info, "career_tracker", None)
        if ct is not None:
            out["at_work"] = bool(getattr(ct, "currently_at_work", False))
    except Exception:
        pass
    return out


def _get_world_state():
    # These clock members are one exact wire contract. A temporarily unavailable game clock is
    # represented by null fields, never by omitting keys or changing their types.
    out = {
        "day": None,
        "sim_time": None,
        "abs_ticks": None,
        "game_speed": 1,
    }
    if services is None:
        return out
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
                if day >= 0:
                    out["day"] = day
                try:
                    ticks = int(now.absolute_ticks())
                    if ticks >= 0:
                        out["abs_ticks"] = ticks
                except Exception:
                    pass
        try:
            import build_buy
            out["build_mode"] = build_buy.is_build_buy_mode()
        except Exception:
            out["build_mode"] = False
        client = services.client_manager().get_first_client()
        if client and getattr(client, "household", None):
            out["household_funds"] = client.household.funds.money
    except Exception:
        pass
    return out


def build_context_dict(sim_info):
    """Return a JSON-serializable dict describing the live Sim state."""
    name = "%s %s" % (sim_info.first_name, sim_info.last_name)
    age = str(sim_info.age)
    current_action = _get_current_action(sim_info)
    queued = _get_queued_actions(sim_info)
    extra = _extra_state(sim_info)
    return {
        "sim_name": name,
        "sim_id": wire_sim_id(sim_info),
        "age": age,
        "mood": _get_mood(sim_info),
        "needs": _get_needs(sim_info),
        "traits": _get_traits(sim_info),
        # The rest of the game-authored identity. LIVE, never copied into `profile`: the game owns
        # these facts, so duplicating them into an editable soul would let the two disagree the
        # moment a Sim gains a trait or finishes an aspiration.
        "aspiration": _get_aspiration(sim_info),
        "aspiration_reward_points": _reward_points(sim_info),
        "aspiration_options": _get_aspiration_options(sim_info),
        "preferences": _get_preferences(sim_info),
        "skills": _get_skills(sim_info),
        "career": _get_career(sim_info),
        "relationships": _get_relationships(sim_info),
        "inventory": _inventory(sim_info),
        "location": location_map(sim_info),
        "calendar": _calendar(),
        "weather": _weather(),
        "clubs": _clubs(sim_info),
        "current_action": current_action,
        "queued_actions": queued,
        "world": _get_world_state(),
        "on_lot": extra["on_lot"],
        "is_idle": extra["is_idle"],
        "at_work": extra["at_work"],
        "serviced_commodities": _serviced_commodities(sim_info),
    }
