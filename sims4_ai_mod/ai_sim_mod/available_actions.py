# Python 3.7 stdlib only.
#
# The dynamic action space. Instead of a hard-coded verb list, we enumerate what the active Sim
# can ACTUALLY do right now by reading each nearby object's interactions (`_super_affordances`,
# `_phone_affordances`, `_relation_panel_affordances` — the S4CL technique) and testing each for
# validity against the Sim (`sim.test_super_affordance`). Whatever passes is offered to the AI as
# a live menu. New content (incl. DLC / other mods) appears automatically — nothing is hard-coded.
#
# We also surface a few reliable "capabilities" that aren't plain affordances (e.g. go to work,
# which uses the career API). The AI just sees a menu of ids; `execute()` knows how to run each.
#
# Enumeration + execution touch EA's interaction structures, which are not thread-safe, so both
# run ON THE SIM THREAD via game_thread. Results are cached briefly so rapid events don't re-scan.
#
# In-game verification points (cannot be exercised outside a live game) are marked ``# VERIFY``.

import hashlib
import re
import time

from . import game_thread
from . import sim_context as _sc

_MAX_OBJECTS = 60          # cap objects scanned per snapshot (perf)
_DEFAULT_LIMIT = 40        # cap actions returned
_SNAPSHOT_TTL_S = 2.0      # reuse a snapshot for rapid successive events
_CACHE_CAP = 512           # bound the resolver cache

# Cache: action_id -> resolver entry {"kind","affordance","target","label"}. Ids are STABLE for a
# given (affordance, target) across snapshots (see _stable_id), so re-scanning the same affordance
# refreshes its entry rather than minting a new id — which is what makes the sidecar's cross-decision
# loop guard and novelty damping work, and keeps an in-flight id resolvable through slow round-trips.
_cache = {}
_last_snapshot = {"ts": 0.0, "actions": []}


def _stable_id(kind, ident):
    return "a" + hashlib.sha1(("%s|%s" % (kind, ident)).encode("utf-8")).hexdigest()[:10]


def _target_ident(obj):
    if obj is None:
        return "self"
    # Prefer the object's persistent game id; fall back to its class name.
    return str(getattr(obj, "id", None) or obj.__class__.__name__)


def _autonomy_context(sim):
    """The InteractionContext used to test AND to push. Never None — that crashes the caller.

    ─── SOURCE AND PRIORITY ARE A RESEARCH DECISION, NOT A STYLE ONE ───────────
    This used to build `SOURCE_AUTONOMY` at `Priority.Low`, queued LAST, which is the worst of the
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
    `SOURCE_PIE_MENU`. Pushing with it means the Sim is doing this because something DECIDED it,
    which is true — and it arms `AUTONOMY_DELAY_AFTER_USER_INTERACTION` (25 sim-minutes), so the
    engine stops choosing for a Sim our model is actively living. That is the same context and
    priority WickedWhims uses to drive non-selected Sims.

    Testing uses the SAME context deliberately: a test that passes under weaker terms than the
    push would report an action as available and then fail to run it.
    """
    try:
        from interactions.context import InteractionContext, QueueInsertStrategy
        from interactions.priority import Priority
        # Ordered by preference. `SOURCE_SCRIPT_WITH_USER_INTENT` is the one that counts as
        # user-directed; `SOURCE_SCRIPT` is the fallback on a build that lacks it; autonomy is the
        # last resort and is only reached if the interaction module is unrecognisable.
        source = None
        for name in ("SOURCE_SCRIPT_WITH_USER_INTENT", "SOURCE_SCRIPT", "SOURCE_AUTONOMY"):
            source = getattr(InteractionContext, name, None)
            if source is not None:
                break
        if source is None:
            from interactions.context import InteractionSource
            source = getattr(InteractionSource, "SCRIPT_WITH_USER_INTENT", None) or getattr(
                InteractionSource, "AUTONOMY", 1
            )
        # NEXT, not LAST: the Sim should start what it just decided to do rather than queue it
        # behind whatever the engine picked while it was thinking.
        return InteractionContext(
            sim, source, Priority.High, insert_strategy=QueueInsertStrategy.NEXT
        )
    except Exception:
        return None


def _label_for(affordance, target):
    """Best-effort human-readable label. display_name is a localized-string factory needing tokens;
    if it won't render cleanly we fall back to the affordance's cleaned class name.  # VERIFY"""
    try:
        dn = getattr(affordance, "display_name", None)
        if dn is not None:
            s = None
            try:
                s = str(dn(target)) if callable(dn) else str(dn)
            except Exception:
                s = None
            if s and "0x" not in s and 0 < len(s) < 60:
                return s
    except Exception:
        pass
    name = getattr(affordance, "__name__", None) or affordance.__class__.__name__
    name = name.replace("SuperInteraction", "").replace("MixerInteraction", "").replace("Interaction", "")
    name = re.sub(r"(?<!^)(?=[A-Z])", " ", name)          # CamelCase -> spaced
    name = name.replace("_", " ").strip()
    return name.title() if name else "Do something"


def describe(affordance, target):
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
    return {
        "id": _stable_id(
            getattr(affordance, "__name__", None) or affordance.__class__.__name__,
            _target_ident(target),
        ),
        "label": _label_for(affordance, target),
        "target": _friendly_target(target),
        "category": _category_for(affordance),
        "commodities": _commodities_for(affordance),
        "social": _is_sim(target),
    }


def _category_for(affordance):
    for attr in ("category", "pie_menu_category"):
        c = getattr(affordance, attr, None)
        if c is not None:
            nm = getattr(c, "__name__", None) or str(c)
            return str(nm).replace("PieMenuCategory_", "").replace("_", " ").strip().lower()
    return ""


def _commodities_for(affordance):
    """Best-effort: which needs this interaction advertises (for the drive layer's need scoring).
    Reads the affordance's advertised commodity flags and maps motive stat names to our need
    labels via the existing sim_context.NEED_NAMES table. Falls back to [] (the LLM reads the
    label regardless; only the deterministic drive layer needs this).  # VERIFY"""
    out = set()
    try:
        flags = getattr(affordance, "commodity_flags", None) or ()
        for c in flags:
            nm = (getattr(c, "__name__", None) or str(c)).lower()
            for key, friendly in _sc.NEED_NAMES.items():
                if key.replace("motive_", "") in nm or friendly.lower() in nm:
                    out.add(friendly.lower())
    except Exception:
        pass
    return sorted(out)


def _iter_affordances(obj):
    for attr in ("_super_affordances", "_phone_affordances", "_relation_panel_affordances"):
        for aff in (getattr(obj, attr, None) or ()):
            yield aff


def _is_sim(obj):
    return hasattr(obj, "sim_info") or obj.__class__.__name__ == "Sim"


def _gather(sim_info, limit):
    """Runs ON THE SIM THREAD. Returns (actions, cache) — cache maps id -> resolver entry."""
    actions = []
    cache = {}
    try:
        import services
        sim = sim_info.get_sim_instance() if hasattr(sim_info, "get_sim_instance") else None
        if sim is None:
            return actions, cache
        context = _autonomy_context(sim)
        if context is None:
            return actions, cache

        mgr = services.object_manager()
        objs = list(mgr.values())[:_MAX_OBJECTS] if mgr is not None else []
        for obj in objs:
            if obj is sim:
                continue
            for affordance in _iter_affordances(obj):
                if len(actions) >= limit:
                    break
                try:
                    result = sim.test_super_affordance(affordance, obj, context)  # VERIFY truthiness
                    if not result:
                        continue
                except Exception:
                    continue
                entry = describe(affordance, obj)
                if entry["id"] in cache:
                    continue                     # same affordance+target already listed this snapshot
                actions.append(entry)
                cache[entry["id"]] = {
                    "kind": "affordance", "affordance": affordance, "target": obj,
                    "label": entry["label"],
                }
            if len(actions) >= limit:
                break

        # Reliable non-affordance capabilities, surfaced as ordinary menu items.
        for cap in _capabilities(sim_info):
            if len(actions) >= limit:
                break
            aid = _stable_id("cap", cap["kind"])
            cap_entry = dict(cap["menu"], id=aid)
            actions.append(cap_entry)
            cache[aid] = {"kind": cap["kind"], "affordance": None, "target": None, "label": cap["menu"]["label"]}
    except Exception:
        pass
    return actions, cache


def _friendly_target(obj):
    try:
        if _is_sim(obj):
            si = getattr(obj, "sim_info", None)
            if si is not None:
                return ("%s %s" % (getattr(si, "first_name", ""), getattr(si, "last_name", ""))).strip()
        return obj.__class__.__name__
    except Exception:
        return ""


def _capabilities(sim_info):
    """Reliable capabilities that aren't plain affordances. Only surfaced when actually available."""
    caps = []
    try:
        ct = getattr(sim_info, "career_tracker", None)
        careers = getattr(ct, "careers", None) if ct is not None else None
        if ct is not None and careers:
            career = None
            try:
                career = next(iter(ct))
            except Exception:
                vals = list(careers.values()) if hasattr(careers, "values") else list(careers)
                career = vals[0] if vals else None
            available = True
            try:
                if hasattr(ct, "available_for_work") and career is not None:
                    available = bool(ct.available_for_work(career))
            except Exception:
                available = True
            if career is not None and available:
                caps.append({
                    "kind": "go_to_work",
                    "menu": {"label": "Go to work", "target": career.__class__.__name__.replace("_", " "),
                             "category": "career", "commodities": [], "social": False},
                })
    except Exception:
        pass
    return caps


def snapshot(sim_info, limit=_DEFAULT_LIMIT):
    """Enumerate available actions for the active Sim. Cached for a short TTL so rapid successive
    events don't re-scan. Returns a JSON-serializable list of action dicts (without resolvers)."""
    global _cache, _last_snapshot
    now = time.time()
    if now - _last_snapshot["ts"] < _SNAPSHOT_TTL_S and _last_snapshot["actions"]:
        return list(_last_snapshot["actions"])
    ok, result = game_thread.run_on_sim_thread_sync(lambda: _gather(sim_info, limit), timeout=6.0)
    if not ok or not result:
        return []
    actions, cache = result
    # Merge into the accumulating cache (ids are stable, so present affordances just refresh). This
    # keeps an in-flight id resolvable even if newer snapshots ran during a slow round-trip. Bound it.
    if len(_cache) > _CACHE_CAP:
        _cache = dict(cache)
    else:
        _cache.update(cache)
    _last_snapshot = {"ts": now, "actions": actions}
    return list(actions)


def _resolve(action_id):
    return _cache.get(action_id)


def execute(sim_info, action_id):
    """Run the chosen action ON THE SIM THREAD. Re-tests validity (the world may have moved since
    the menu was built) and executes; returns a JSON-serializable result dict."""
    entry = _resolve(action_id)
    if entry is None:
        return {"status": "unavailable", "action_id": action_id, "warning": "action no longer in menu"}

    if entry["kind"] == "go_to_work":
        return _run_go_to_work(sim_info)

    def _do():
        sim = sim_info.get_sim_instance() if hasattr(sim_info, "get_sim_instance") else None
        if sim is None or not hasattr(sim, "push_super_affordance"):
            return {"status": "unavailable", "action_id": action_id}
        context = _autonomy_context(sim)
        if context is None:
            return {"status": "unavailable", "action_id": action_id}
        affordance, target = entry["affordance"], entry["target"]
        try:
            if not sim.test_super_affordance(affordance, target, context):   # re-validate  # VERIFY
                return {"status": "gone", "action_id": action_id, "label": entry["label"]}
        except Exception:
            pass
        ok = bool(sim.push_super_affordance(affordance, target, context))
        return {"status": "acted" if ok else "failed", "action_id": action_id, "label": entry["label"]}

    ran, res = game_thread.run_on_sim_thread_sync(_do, timeout=6.0)
    return res if ran else {"status": "failed", "action_id": action_id, "warning": str(res)[:120]}


def _run_go_to_work(sim_info):
    """Career 'go to work' capability — a direct verified career-tracker call, not an affordance."""
    def _do():
        ct = getattr(sim_info, "career_tracker", None)
        if ct is None:
            return {"status": "no_career"}
        try:
            career = next(iter(ct))
        except Exception:
            careers = getattr(ct, "careers", None)
            vals = list(careers.values()) if careers and hasattr(careers, "values") else []
            if not vals:
                return {"status": "no_career"}
            career = vals[0]
        try:
            if hasattr(ct, "available_for_work") and not ct.available_for_work(career):
                return {"status": "not_available"}
        except Exception:
            pass
        try:
            if hasattr(career, "can_work_early") and career.can_work_early():
                career.go_to_work_early()
                return {"status": "acted", "label": "Go to work"}
            if hasattr(career, "put_sim_in_career_rabbit_hole"):
                career.put_sim_in_career_rabbit_hole()
                return {"status": "acted", "label": "Go to work"}
        except Exception as e:
            return {"status": "failed", "error": str(e)[:120]}
        return {"status": "unsupported"}

    ran, res = game_thread.run_on_sim_thread_sync(_do, timeout=8.0)
    return res if ran else {"status": "failed", "warning": str(res)[:120]}
