"""
build.py — Package the mod into a .ts4script file for The Sims 4.

Sims 4 ships its own Python 3.7 interpreter and its script-mod loader expects
.pyc files produced by Python 3.7. Modern Sims 4 (1.108+) no longer
auto-compiles .py source at startup — shipping raw source results in a silent
load skip. So this script:

  1. Locates the configured Python 3.7 interpreter.
  2. Compiles each .py module under sims4_ai_mod/ai_sim_mod/ to a Python-3.7
     .pyc using py_compile.
  3. Packages those .pyc files into Sims4AI.ts4script with the flat loader layout
     (module.pyc next to where module.py would have been, NOT in __pycache__).

Run from the repository root:
    bun run mod:build
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

MOD_NAME = "Sims4AI"
SOURCE_DIR = Path(__file__).parent / "ai_sim_mod"
OUTPUT_FILE = Path(__file__).parent / f"{MOD_NAME}.ts4script"

def find_python37() -> str:
    """Return path to a Python 3.7 interpreter, or raise."""
    # 1. Explicit override via env var
    env = os.environ.get("PYTHON37")
    if env and Path(env).exists():
        return env

    # 2. PATH, or the exact local interpreter produced by `make python37`.
    for cand in ("python3.7", "python37"):
        path = shutil.which(cand)
        if path:
            return path
    local = Path.home() / ".local" / "python37" / "bin" / "python3.7"
    if local.exists():
        return str(local)

    raise RuntimeError(
        "Python 3.7 not found. Sims 4 uses Python 3.7 bytecode and the build script\n"
        "needs that exact version to produce loadable .pyc files.\n"
        "Run `make python37` to build it from source into ~/.local/python37 (a few minutes),\n"
        "or set PYTHON37=<absolute-path-to-python>."
    )


def verify_py37(python_path: str) -> None:
    out = subprocess.run(
        [python_path, "-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"],
        capture_output=True,
        text=True,
        check=True,
    )
    version = out.stdout.strip()
    if version != "3.7.17":
        raise RuntimeError(f"{python_path} reports Python {version}; expected Python 3.7.17")
    print(f"  using: {python_path}  ({version})")


def compile_to_pyc(python_path: str, source_dir: Path, work_dir: Path) -> list[tuple[Path, str]]:
    """Compile every .py under source_dir to a flat-loader-layout .pyc in work_dir.

    Returns a list of (compiled_pyc_path, archive_path) pairs.

    archive_path is the path INSIDE the .ts4script zip — it mirrors the .py's
    relative path under source_dir's *parent*, with the .py extension changed
    to .pyc. This keeps the package structure (`ai_sim_mod/main.pyc`).
    """
    pairs: list[tuple[Path, str]] = []
    src_root = source_dir.parent  # so 'ai_sim_mod/main.py' → 'ai_sim_mod/main.pyc'
    for py in sorted(source_dir.rglob("*.py")):
        rel = py.relative_to(src_root)
        out_pyc = work_dir / rel.with_suffix(".pyc")
        out_pyc.parent.mkdir(parents=True, exist_ok=True)
        # The Sims 4 loader requires module.pyc beside the source path, not under __pycache__.
        cmd = [
            python_path,
            "-c",
            (
                "import py_compile, sys; "
                "py_compile.compile(sys.argv[1], cfile=sys.argv[2], dfile=sys.argv[3], "
                "doraise=True, optimize=0, "
                "invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)"
            ),
            str(py),
            str(out_pyc),
            rel.as_posix(),
        ]
        compiler_env = os.environ.copy()
        compiler_env["PYTHONHASHSEED"] = "0"
        subprocess.run(cmd, check=True, env=compiler_env)
        pairs.append((out_pyc, rel.with_suffix(".pyc").as_posix()))
        print(f"  compiled: {rel.as_posix()}")
    return pairs

def package(pyc_pairs: list[tuple[Path, str]]) -> None:
    with zipfile.ZipFile(OUTPUT_FILE, "w", compression=zipfile.ZIP_STORED) as zf:
        for fs_path, arc_path in sorted(pyc_pairs, key=lambda pair: pair[1]):
            info = zipfile.ZipInfo(arc_path, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_STORED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            zf.writestr(info, fs_path.read_bytes())
    print(f"\n[ok] Built {OUTPUT_FILE.name} ({len(pyc_pairs)} compiled files)")


def main() -> int:
    print("Locating Python 3.7...")
    py37 = find_python37()
    verify_py37(py37)

    print(f"\nCompiling {SOURCE_DIR.name}/ to .pyc...")
    with tempfile.TemporaryDirectory(prefix="sims4ai-build-") as tmp:
        pairs = compile_to_pyc(py37, SOURCE_DIR, Path(tmp))
        if not pairs:
            print("[err] no .py files found under", SOURCE_DIR)
            return 1
        package(pairs)

    print("\nNext steps:")
    print(f"  1. Copy {OUTPUT_FILE.name} to your Sims 4 Mods folder")
    print("     (or run `make install-mod` from the repo root).")
    print("  2. Restart The Sims 4 fully (script mods only attach at launch).")
    print("  3. In-game: Ctrl+Shift+C → type: ai.help")
    return 0


if __name__ == "__main__":
    sys.exit(main())
