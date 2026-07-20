# Python 3.7, stdlib only.
# Canonical Scumbumbo-lineage function injector for wrapping EA methods in place.
# The wrapper receives the ORIGINAL function as its first argument:
#     @inject_to(Sim, "push_super_affordance")
#     def _wrap(original, self, affordance, target, context, **kwargs):
#         ...
#         return original(self, affordance, target, context, **kwargs)
# Verified pattern (docs/AUTONOMY-api-verified.md); py3.7-safe (avoids the
# inspect.getargspec variant removed in 3.11).

from functools import wraps


def inject(target_function, new_function):
    @wraps(target_function)
    def _inject(*args, **kwargs):
        return new_function(target_function, *args, **kwargs)

    return _inject


def inject_to(target_object, target_function_name):
    def _decorator(new_function):
        original = getattr(target_object, target_function_name)
        setattr(target_object, target_function_name, inject(original, new_function))
        return new_function

    return _decorator
