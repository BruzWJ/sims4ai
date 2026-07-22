"""The injector's descriptor handling.

This file exists because of a shipped bug that made The Sims 4 unplayable: every pie-menu click
did nothing. `inject_to` read the target with `getattr`, which APPLIES the descriptor — so a
`@staticmethod` came back as a bare function and was reinstalled as an ordinary instance method.
`AffordanceObjectPair.execute` calls `self.execute_interaction(...)`, so from then on every
instance-dispatched call arrived with one extra positional argument and raised TypeError before
the interaction could run.

No existing test caught it because every other injection target (`Zone.do_zone_spin_up`,
`Zone.on_teardown`, `Sim.push_super_affordance`) is a plain instance method, where the naive
implementation happens to be correct. The regression to guard is specifically INSTANCE DISPATCH OF
A WRAPPED STATICMETHOD.
"""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sims4_ai_mod"))

import ai_sim_mod.injector as injector  # noqa: E402


class _Target:
    @staticmethod
    def execute_interaction(interaction):
        return ("EXECUTED", interaction)

    def execute(self):
        # Mirrors AffordanceObjectPair.execute — the path a pie-menu click takes.
        return self.execute_interaction("REAL")


def test_staticmethod_survives_injection_and_instance_dispatch_still_works():
    seen = []

    @injector.inject_to(_Target, "execute_interaction")
    def _wrap(original, *a, **kw):
        seen.append(a)
        return original(*a, **kw)

    # The descriptor kind must be preserved, or the call convention changes under every caller.
    assert type(_Target.__dict__["execute_interaction"]) is staticmethod

    # This raised TypeError before the fix, which is what stopped the player controlling a Sim.
    assert _Target().execute() == ("EXECUTED", "REAL")
    assert _Target.execute_interaction("X") == ("EXECUTED", "X")

    # The wrapper must never receive the owner object as a stray positional argument.
    assert seen == [("REAL",), ("X",)]


def test_classmethod_is_rejected():
    class C:
        @classmethod
        def make(cls, v):
            return (cls.__name__, v)

    with pytest.raises(TypeError, match="classmethod"):
        injector.inject_to(C, "make")(lambda original, *a, **kw: original(*a, **kw))

    assert type(C.__dict__["make"]) is classmethod
    assert C.make(1) == ("C", 1)
    assert C().make(2) == ("C", 2)


def test_plain_instance_method_is_unchanged():
    class Z:
        def spin_up(self, a, b=2):
            return (self, a, b)

    @injector.inject_to(Z, "spin_up")
    def _wrap(original, self, a, **kw):
        return original(self, a, **kw)

    z = Z()
    assert z.spin_up(1) == (z, 1, 2)


def test_inherited_method_is_found_through_the_mro():
    class Base:
        @staticmethod
        def go(v):
            return v * 2

    class Child(Base):
        pass

    @injector.inject_to(Child, "go")
    def _wrap(original, *a, **kw):
        return original(*a, **kw)

    assert Child.go(3) == 6
    assert Child().go(4) == 8


def test_missing_raw_attribute_is_rejected_without_getattr_fallback():
    class DynamicMeta(type):
        def __getattr__(cls, _name):
            return lambda: None

    class Dynamic(metaclass=DynamicMeta):
        pass

    with pytest.raises(AttributeError):
        injector.inject_to(Dynamic, "missing")(lambda original: original())
