# Python 3.7 compatible.
# Pulls live data from the Sims 4 game engine and returns a JSON-serializable dict.
# The server formats the LLM prompt; this module never builds prose.

import logging
import re

try:
    import services
except ImportError:
    services = None  # tests stub this; real game always has it

try:
    import sims4.resources  # noqa: F401
except ImportError:
    pass

_log = logging.getLogger("simai.sim_context")

NEED_NAMES = {
    "motive_hunger":  "Hunger",
    "motive_energy":  "Energy",
    "motive_fun":     "Fun",
    "motive_social":  "Social",
    "motive_hygiene": "Hygiene",
    "motive_bladder": "Bladder",
}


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
    info = getattr(client, "active_sim_info", None)
    if info is not None:
        return info
    sim = getattr(client, "active_sim", None)
    return getattr(sim, "sim_info", None) if sim is not None else None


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
        household = None
        client = services.client_manager().get_first_client() if services.client_manager() else None
        if client is not None:
            household = getattr(client, "household", None)
        if household is None:
            household = services.active_household()
        if household is None:
            return (None, None)
        hid = getattr(household, "id", None)
        name = getattr(household, "name", None)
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
        return []
    try:
        household = None
        client = services.client_manager().get_first_client() if services.client_manager() else None
        if client is not None:
            household = getattr(client, "household", None)
        if household is None:
            household = services.active_household()
        if household is None:
            return []
        # `sim_info_gen()` is the documented iterator; the others are fallbacks across game
        # versions. First one that yields anything wins.
        for attr in ("sim_info_gen", "sim_infos", "_sim_infos"):
            got = getattr(household, attr, None)
            if got is None:
                continue
            try:
                infos = list(got() if callable(got) else got)
            except Exception:
                continue
            if infos:
                return [i for i in infos if str(getattr(i, "sim_id", "0")) not in ("0", "")]
    except Exception as e:
        _log.warning("[Sims4AI] household read failed: %s", e)
    return []


def household_roster():
    """The household as the server's roster wire shape: [{sim_id, sim_name}].

    Reads `SimInfo`, never the instanced `Sim`: a household member at work in a rabbit hole has no
    instance, and requiring one would silently drop exactly the Sims the roster exists to make
    visible. Whether such a Sim can be DRIVEN right now is a separate question, answered per event
    by what the game affords.

    Returns [] on any failure — a roster we could not read must leave the server's existing record
    alone, never replace it with an empty household.
    """
    out = []
    for info in household_sim_infos():
        try:
            out.append({
                "sim_id": str(getattr(info, "sim_id", "0")),
                "sim_name": _full_name(info),
            })
        except Exception:
            continue
    return out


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
    …). No hardcoded catalogue: we keep whatever the engine marks visible, prefer its own
    `is_visible` flag, and fall back to the motive-name signal on a build where that attribute is
    absent — either way it is the game's own set, not our six. Range is read from the stat, not
    assumed. `NEED_NAMES` survives only as a friendly-label lookup for the base six (below); it no
    longer decides WHICH commodities the agent perceives.
    """
    out = {}
    tracker = getattr(sim_info, "commodity_tracker", None)
    if tracker is None:
        return out
    try:
        commodities = list(tracker)
    except Exception:
        return out
    for commodity in commodities:
        try:
            stat_type = getattr(commodity, "stat_type", None)
            raw = _tuning_name(stat_type) if stat_type is not None else ""
            visible = getattr(commodity, "is_visible", None)  # VERIFY: is_visible on live build
            if visible is None:
                visible = "motive" in raw.lower()             # dynamic fallback — ALL motives, not 6
            if not visible or raw == "":
                continue
            val = commodity.get_value()
            max_val = getattr(commodity, "max_value", 100)
            min_val = getattr(commodity, "min_value", -100)
            if max_val == min_val:
                continue
            pct = ((val - min_val) / (max_val - min_val)) * 100
            label = NEED_NAMES.get(raw.lower()) or _prettify(raw.replace("motive_", "").replace("Motive_", ""))
            out[label] = round(max(0, min(100, pct)))
        except Exception:
            continue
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
                 "Mood_", "mood_", "Career_", "career_"):
        name = name.replace(junk, "")
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", name)  # BestsellingAuthor -> Bestselling Author
    return name.replace("_", " ").strip().title()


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


# Map interaction-name keywords -> the commodity they service, so the drive layer can
# avoid re-queuing an action for a need already being tended (anti-thrash).
_COMMODITY_KEYWORDS = {
    "eat": "hunger", "cook": "hunger", "grab": "hunger",
    "sleep": "energy", "nap": "energy", "sleeping": "energy",
    "shower": "hygiene", "bath": "hygiene", "wash": "hygiene",
    "toilet": "bladder", "pee": "bladder",
    "chat": "social", "talk": "social", "social": "social",
    "tv": "fun", "play": "fun", "read": "fun", "game": "fun", "computer": "fun",
}


def _serviced_commodities(current_action, queued):
    out = set()
    for label in [current_action, *list(queued or [])]:
        if not label:
            continue
        low = label.lower()
        for kw, com in _COMMODITY_KEYWORDS.items():
            if kw in low:
                out.add(com)
    return sorted(out)


def _extra_state(sim_info):
    """on_lot / is_idle / at_work — drive the autonomous decision path + dedupe."""
    out = {"on_lot": False, "is_idle": False, "at_work": False}
    try:
        sim = sim_info.get_sim_instance() if hasattr(sim_info, "get_sim_instance") else None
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
    out = {}
    if services is None:
        return out
    try:
        clock = services.game_clock_service()
        if clock:
            speed = getattr(clock, "clock_speed", None)
            if speed is not None and hasattr(speed, "value"):
                out["game_speed"] = speed.value
            now = clock.now()
            if now:
                out["sim_time"] = "%02d:%02d" % (now.hour(), now.minute())
                out["day"] = str(now.day())
                try:
                    out["abs_ticks"] = int(now.absolute_ticks())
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
    age = str(sim_info.age) if hasattr(sim_info, "age") else "Unknown"
    current_action = _get_current_action(sim_info)
    queued = _get_queued_actions(sim_info)
    extra = _extra_state(sim_info)
    return {
        "sim_name": name,
        "sim_id": getattr(sim_info, "sim_id", None),
        "age": age,
        "mood": _get_mood(sim_info),
        "needs": _get_needs(sim_info),
        "traits": _get_traits(sim_info),
        # The rest of the game-authored identity. LIVE, never copied into `profile`: the game owns
        # these facts, so duplicating them into an editable soul would let the two disagree the
        # moment a Sim gains a trait or finishes an aspiration.
        "aspiration": _get_aspiration(sim_info),
        "aspiration_options": _get_aspiration_options(sim_info),
        "preferences": _get_preferences(sim_info),
        "skills": _get_skills(sim_info),
        "career": _get_career(sim_info),
        "relationships": _get_relationships(sim_info),
        "current_action": current_action,
        "queued_actions": queued,
        "world": _get_world_state(),
        "on_lot": extra["on_lot"],
        "is_idle": extra["is_idle"],
        "at_work": extra["at_work"],
        "serviced_commodities": _serviced_commodities(current_action, queued),
    }
