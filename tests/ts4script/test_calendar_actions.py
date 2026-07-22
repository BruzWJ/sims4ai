"""Native, non-UI calendar-plan enumeration and execution."""
from __future__ import annotations

import importlib
import inspect
import sys
import types
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))


class _Span:
    def __init__(self, ticks):
        self._delta = ticks


class _Time:
    def __init__(self, ticks):
        self.ticks = ticks

    def __add__(self, span):
        return _Time(self.ticks + span._delta)

    def __ge__(self, other):
        return self.ticks >= other.ticks

    def absolute_ticks(self):
        return self.ticks


class _GuestList:
    def __init__(self, invite_only, host_sim_id):
        self.invite_only = invite_only
        self.host_sim_id = host_sim_id
        self.filter_requesting_sim_id = None
        self.guests = []

    def add_guest_info(self, guest):
        self.guests.append(guest)

    def guest_info_gen(self):
        yield from self.guests


class _GuestInfo:
    @staticmethod
    def construct_from_purpose(sim_id, job_type, purpose):
        return types.SimpleNamespace(
            sim_id=sim_id,
            job_type=job_type,
            purpose=purpose,
            spawning_option=0,
            request_priority=1,
            expectation_preference=True,
            accept_alternate_sim=False,
            persisted_role_state_type=None,
            hire_cost=0,
            common_blacklist_categories=0,
            elevated_importance_override=False,
            for_persisted_sim=False,
            reservation=False,
        )


def _install_runtime(monkeypatch, *, calendar_confirmed=True):
    date_and_time = types.ModuleType("date_and_time")
    date_and_time.create_time_span = lambda hours=0, minutes=0: _Span(hours * 100 + minutes)
    monkeypatch.setitem(sys.modules, "date_and_time", date_and_time)

    situation_types = types.ModuleType("situations.situation_types")
    situation_types.SituationCreationUIOption = types.SimpleNamespace(
        NOT_AVAILABLE=0, AVAILABLE=1, DEBUG_AVAILABLE=2, SPECIFIED_ONLY=3,
    )
    guest_list_module = types.ModuleType("situations.situation_guest_list")
    guest_list_module.SituationGuestList = _GuestList
    guest_list_module.SituationGuestInfo = _GuestInfo
    guest_list_module.SituationInvitationPurpose = types.SimpleNamespace(INVITED=1)
    situations = types.ModuleType("situations")
    situations.situation_types = situation_types
    situations.situation_guest_list = guest_list_module
    monkeypatch.setitem(sys.modules, "situations", situations)
    monkeypatch.setitem(sys.modules, "situations.situation_types", situation_types)
    monkeypatch.setitem(sys.modules, "situations.situation_guest_list", guest_list_module)

    resources = types.ModuleType("sims4.resources")
    resources.Types = types.SimpleNamespace(SITUATION=1, SITUATION_JOB=2)
    sims4 = types.ModuleType("sims4")
    sims4.resources = resources
    monkeypatch.setitem(sys.modules, "sims4", sims4)
    monkeypatch.setitem(sys.modules, "sims4.resources", resources)

    mtx = types.ModuleType("mtx")
    mtx.has_entitlement = lambda _entitlement: True
    monkeypatch.setitem(sys.modules, "mtx", mtx)

    host_job = types.SimpleNamespace(
        guid64=8001,
        can_sim_be_given_job=lambda sim_id, requesting: (
            sim_id == 1234 and requesting.sim_id == 1234
        ),
    )
    required_activity = types.SimpleNamespace(guid64=8101)

    class BirthdayParty:
        guid64 = 7001
        creation_ui_option = situation_types.SituationCreationUIOption.AVAILABLE
        entitlement = None
        force_invite_only = True
        class _LocalizedString:
            def __str__(self):
                raise AssertionError("calendar labels must not stringify LocalizedString")

        display_name = _LocalizedString()
        activity_selection = types.SimpleNamespace(required_activities=(required_activity,))

        @staticmethod
        def is_situation_available(sim, target_sim_id):
            return sim.id == 1234 and target_sim_id == 0

        @staticmethod
        def get_prepopulated_job_for_sims(_sim, _target):
            return None

        @staticmethod
        def default_job():
            return host_job

        @staticmethod
        def get_extended_guest_list(guest_list=None):
            return guest_list

        @staticmethod
        def get_possible_zone_ids_for_situation(host_sim_info=None, guest_ids=None):
            assert host_sim_info.sim_id == 1234
            assert guest_ids == [1234]
            return (88, 77)

        @staticmethod
        def is_venue_location_valid(zone_id):
            return zone_id in (77, 88)

    class HiddenSituation:
        guid64 = 7002
        creation_ui_option = situation_types.SituationCreationUIOption.NOT_AVAILABLE

    seed = types.SimpleNamespace(situation_id=501)
    node = types.SimpleNamespace(uid=900, get_situation_seed=lambda: seed)

    class SituationManager:
        def __init__(self):
            self.create_calls = []

        def create_situation(self, situation, **kwargs):
            self.create_calls.append((situation, kwargs))
            return 501

    class DramaScheduler:
        def __init__(self):
            self.cancel_calls = []

        @staticmethod
        def scheduled_nodes_gen():
            return iter((node,))

        def cancel_scheduled_node(self, uid):
            self.cancel_calls.append(uid)
            return True

    manager = SituationManager()
    drama_scheduler = DramaScheduler()
    manager.drama_scheduler = drama_scheduler
    calendar = types.SimpleNamespace(
        is_on_calendar=lambda uid: calendar_confirmed and uid == 900,
    )
    situation_manager = types.SimpleNamespace(types={7001: BirthdayParty, 7002: HiddenSituation})
    job_manager = types.SimpleNamespace(get=lambda guid: host_job if int(guid) == 8001 else None)
    clock = types.SimpleNamespace(sim_now=_Time(1000))

    services = types.ModuleType("services")
    services.get_zone_situation_manager = lambda: manager
    services.drama_scheduler_service = lambda: drama_scheduler
    services.calendar_service = lambda: calendar
    services.time_service = lambda: clock
    services.current_zone_id = lambda: 77
    services.sim_info_manager = lambda: types.SimpleNamespace(
        get=lambda sim_id: info if sim_id == 1234 else None
    )
    services.get_instance_manager = lambda kind: (
        situation_manager if kind == resources.Types.SITUATION else job_manager
    )
    monkeypatch.setitem(sys.modules, "services", services)

    sim = types.SimpleNamespace(id=1234)
    info = types.SimpleNamespace(
        sim_id=1234,
        household=types.SimpleNamespace(situation_scoring_enabled=True),
        get_sim_instance=lambda: sim,
    )
    return info, BirthdayParty, manager, clock


def _module():
    import ai_sim_mod.calendar_actions as calendar_actions
    return importlib.reload(calendar_actions)


def test_enumeration_binds_every_native_input_and_has_stable_exact_identity(monkeypatch):
    info, birthday, _manager, _clock = _install_runtime(monkeypatch)
    calendar_actions = _module()

    first, reasons = calendar_actions.enumerate_plans(info)
    second, second_reasons = calendar_actions.enumerate_plans(info)

    assert reasons == second_reasons == []
    assert len(first) == 1
    plan = first[0]
    assert plan["situation"] is birthday
    assert plan["zone_id"] == 77                         # current valid native venue
    assert plan["scheduled_ticks"] == 1100               # bounded one-hour native horizon
    assert plan["scoring_enabled"] is True               # native household preference
    assert plan["activity_ids"] == (8101,)                # required tuning, not omitted
    assert tuple((g.sim_id, g.job_type.guid64) for g in plan["guest_list"].guest_info_gen()) == (
        (1234, 8001),
    )
    assert plan["guest_list"].host_sim_id == 1234
    assert plan["identity"][1] == "1234"
    assert plan["identity"][2][2] == "1234"
    assert plan["identity"][2][4][0][0] == "1234"
    assert plan["identity"] == second[0]["identity"]


def test_execution_uses_native_scheduler_and_confirms_calendar_entry(monkeypatch):
    info, birthday, manager, _clock = _install_runtime(monkeypatch)
    calendar_actions = _module()
    plan = calendar_actions.enumerate_plans(info)[0][0]
    plan["action_id"] = "calendar-action"

    result = calendar_actions.execute_plan(plan, info)

    assert result == {
        "status": "acted",
        "action_id": "calendar-action",
        "label": "Schedule Birthday Party in one hour",
        "scheduled_situation_id": 501,
        "calendar_entry_id": 900,
        "scheduled_time": 1100,
    }
    assert manager.create_calls == [(birthday, {
        "guest_list": plan["guest_list"],
        "user_facing": True,
        "zone_id": 77,
        "scoring_enabled": True,
        "scheduled_time": plan["scheduled_time"],
        "activity_id_list": [8101],
    })]
    source = inspect.getsource(calendar_actions)
    assert "send_situation_start_ui" not in source
    assert "_event_data_map" not in source


def test_execution_refuses_to_claim_success_without_calendar_confirmation(monkeypatch):
    info, _birthday, manager, _clock = _install_runtime(monkeypatch, calendar_confirmed=False)
    calendar_actions = _module()
    plan = calendar_actions.enumerate_plans(info)[0][0]
    plan["action_id"] = "calendar-action"

    result = calendar_actions.execute_plan(plan, info)

    assert result["status"] == "failed"
    assert result["error"] == "scheduled situation was not confirmed on calendar"
    assert manager.drama_scheduler.cancel_calls == [900]


def test_execution_rejects_a_cached_plan_whose_bound_inputs_changed(monkeypatch):
    info, _birthday, manager, _clock = _install_runtime(monkeypatch)
    calendar_actions = _module()
    plan = calendar_actions.enumerate_plans(info)[0][0]
    plan["action_id"] = "calendar-action"
    plan["zone_id"] = 88  # still a valid venue, but not the exact plan the menu identified

    result = calendar_actions.execute_plan(plan, info)

    assert result["status"] == "gone"
    assert manager.create_calls == []


def test_calendar_identity_rejects_nonpositive_sim_ids_without_synthesizing_zero(monkeypatch):
    _install_runtime(monkeypatch)
    calendar_actions = _module()
    job = types.SimpleNamespace(guid64=8001)
    guests = _GuestList(invite_only=True, host_sim_id=1234)
    guests.add_guest_info(_GuestInfo.construct_from_purpose(0, job, 1))
    assert calendar_actions._guest_identity(guests) is None

    guests = _GuestList(invite_only=True, host_sim_id=0)
    guests.add_guest_info(_GuestInfo.construct_from_purpose(1234, job, 1))
    assert calendar_actions._guest_identity(guests) is None
    assert "sim_id or 0" not in inspect.getsource(calendar_actions)


def test_enumeration_rejects_every_noncanonical_host_before_native_calls(monkeypatch):
    _install_runtime(monkeypatch)
    calendar_actions = _module()

    for value in (0, -1, None, "1234", True):
        touched = []
        info = types.SimpleNamespace(
            sim_id=value,
            get_sim_instance=lambda: touched.append(True),
        )
        assert calendar_actions.enumerate_plans(info) == (
            [], ["calendar_sim_identity_unavailable"],
        )
        assert touched == []


def test_execution_rejects_invalid_or_noncanonical_cached_host_before_sim_access(monkeypatch):
    info, _birthday, manager, _clock = _install_runtime(monkeypatch)
    calendar_actions = _module()
    plan = calendar_actions.enumerate_plans(info)[0][0]
    plan["action_id"] = "calendar-action"

    for value in (0, -1, None, "1234", True):
        touched = []
        invalid = types.SimpleNamespace(
            sim_id=value,
            get_sim_instance=lambda: touched.append(True),
        )
        assert calendar_actions.execute_plan(plan, invalid)["status"] == "gone"
        assert touched == []

    plan["identity"] = (
        plan["identity"][0], 1234, *plan["identity"][2:],
    )
    touched = []
    valid = types.SimpleNamespace(
        sim_id=1234,
        get_sim_instance=lambda: touched.append(True),
    )
    assert calendar_actions.execute_plan(plan, valid)["status"] == "gone"
    assert touched == []
    assert manager.create_calls == []


def test_prepopulated_zero_guest_never_reaches_job_or_guest_construction(monkeypatch):
    info, _birthday, _manager, _clock = _install_runtime(monkeypatch)
    calendar_actions = _module()
    calls = []

    class Situation:
        force_invite_only = True

        @staticmethod
        def get_prepopulated_job_for_sims(_sim, _target):
            return ((0, 8001),)

    job_manager = types.SimpleNamespace(
        get=lambda _job_id: calls.append("job") or object(),
    )
    assert calendar_actions._build_guest_list(
        Situation, info.get_sim_instance(), info, 1234, job_manager,
    ) is None
    assert calls == []
