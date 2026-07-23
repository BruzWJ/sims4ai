from __future__ import annotations

import importlib.util
import os
import subprocess
import zipfile
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]
_MOD_DIR = _ROOT / "sims4_ai_mod"
_SOURCE_DIR = _MOD_DIR / "ai_sim_mod"
_ARTIFACT = _MOD_DIR / "Sims4AI.ts4script"

_SPEC = importlib.util.spec_from_file_location("sims4ai_build", _MOD_DIR / "build.py")
assert _SPEC is not None and _SPEC.loader is not None
_BUILD = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_BUILD)


def _source_manifest() -> tuple[str, ...]:
    return tuple(
        sorted(
            source.relative_to(_MOD_DIR).with_suffix(".pyc").as_posix()
            for source in _SOURCE_DIR.rglob("*.py")
        )
    )


def _artifact_manifest(path: Path) -> tuple[str, ...]:
    with zipfile.ZipFile(path) as archive:
        return tuple(member.filename for member in archive.infolist())


def test_packaged_module_manifest_matches_source() -> None:
    assert _artifact_manifest(_ARTIFACT) == _source_manifest()


def test_python37_imports_every_packaged_module_without_source(tmp_path) -> None:
    python37 = _BUILD.find_python37()
    _BUILD.verify_py37(python37)
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["SIMS4AI_HOME"] = str(tmp_path / "home")
    subprocess.run(
        [
            python37,
            "-c",
            """
import importlib
import runpy
import sys

conftest, source, archive, *names = sys.argv[1:]
runpy.run_path(conftest)
sys.path[:] = [path for path in sys.path if path != source]
for name in tuple(sys.modules):
    if name == "ai_sim_mod" or name.startswith("ai_sim_mod."):
        del sys.modules[name]
sys.path.insert(0, archive)
for name in names:
    module = importlib.import_module(name)
    assert archive in module.__spec__.origin, (name, module.__spec__.origin)
""",
            str(Path(__file__).with_name("conftest.py")),
            str(_MOD_DIR),
            str(_ARTIFACT),
            *(
                path.removesuffix("/__init__.pyc").removesuffix(".pyc").replace("/", ".")
                for path in _source_manifest()
            ),
        ],
        check=True,
        cwd=str(tmp_path),
        env=env,
    )
