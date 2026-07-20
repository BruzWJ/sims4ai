# Python 3.7, stdlib only.
# Canonical Scumbumbo-lineage function injector for wrapping EA methods in place.
# The wrapper receives the ORIGINAL function as its first argument:
#     @inject_to(Sim, "push_super_affordance")
#     def _wrap(original, self, affordance, target, context, **kwargs):
#         ...
#         return original(self, affordance, target, context, **kwargs)
# py3.7-safe (avoids the inspect.getargspec variant removed in 3.11).
#
# The pattern was verified against `Sim.push_super_affordance`, an ordinary instance method.
# It was NOT verified for staticmethod/classmethod targets, and the naive version below broke
# every one of them — see `_raw_attr`.

from functools import wraps


def inject(target_function, new_function):
    @wraps(target_function)
    def _inject(*args, **kwargs):
        return new_function(target_function, *args, **kwargs)

    return _inject


def _raw_attr(target_object, name):
    """The RAW class-dict entry, with its descriptor intact.

    `getattr()` has ALREADY APPLIED the descriptor. On a `@staticmethod` it hands back the bare
    function, so re-`setattr`-ing that reinstalls the method as an ordinary INSTANCE method — and
    every instance-dispatched call then arrives with one extra positional argument.

    That is not theoretical. `AffordanceObjectPair.execute_interaction` is a staticmethod, and
    `AffordanceObjectPair.execute` calls it as `self.execute_interaction(...)` — which is the
    pie-menu path. So wrapping it this way raised TypeError on EVERY player click, and since the
    raise happened at the `return original(...)` line rather than inside the perception try/except,
    the interaction never ran. The symptom was a Sim that could not be controlled at all, with the
    mod otherwise appearing to work.
    """
    for klass in getattr(target_object, "__mro__", None) or (target_object,):
        raw = getattr(klass, "__dict__", {}).get(name)
        if raw is not None:
            return raw
    return getattr(target_object, name)


def inject_to(target_object, target_function_name):
    def _decorator(new_function):
        raw = _raw_attr(target_object, target_function_name)
        # Rewrap in the SAME descriptor kind the engine used, or the call convention changes
        # underneath every existing caller.
        if isinstance(raw, staticmethod):
            wrapped = staticmethod(inject(raw.__func__, new_function))
        elif isinstance(raw, classmethod):
            wrapped = classmethod(inject(raw.__func__, new_function))
        else:
            # Unchanged from the original implementation: in Python 3 a plain method read from the
            # class dict IS the underlying function, so instance-method targets behave exactly as
            # before.
            wrapped = inject(raw, new_function)
        setattr(target_object, target_function_name, wrapped)
        return new_function

    return _decorator
