"""
build.py — Package the mod into a .ts4script file for The Sims 4.

Sims 4 ships its own Python 3.7 interpreter and its script-mod loader expects
.pyc files produced by Python 3.7. Modern Sims 4 (1.108+) no longer
auto-compiles .py source at startup — shipping raw source results in a silent
load skip. So this script:

  1. Locates a Python 3.7 interpreter (Windows-side install, WSL-side, etc.).
  2. Compiles each .py module under sims4_ai_mod/ai_sim_mod/ to a Python-3.7
     .pyc using py_compile.
  3. Packages those .pyc files into Sims4AI.ts4script with the flat loader layout
     (module.pyc next to where module.py would have been, NOT in __pycache__).

Run from WSL or Windows:
    python build.py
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

# Standard Windows Python 3.7 install locations (visible from WSL via /mnt/c).
PY37_CANDIDATES_WIN = [
    "/mnt/c/Python37/python.exe",
    "/mnt/c/Program Files/Python37/python.exe",
    "/mnt/c/Program Files (x86)/Python37/python.exe",
]
# Per-user Windows install (LOCALAPPDATA pattern).
PY37_CANDIDATES_WIN_USER = [
    "/mnt/c/Users/{user}/AppData/Local/Programs/Python/Python37/python.exe",
    "/mnt/c/Users/{user}/AppData/Local/Programs/Python/Python37-32/python.exe",
]


def find_python37() -> str:
    """Return path to a Python 3.7 interpreter, or raise."""
    # 1. Explicit override via env var
    env = os.environ.get("PYTHON37")
    if env and Path(env).exists():
        return env

    # 2. Native Linux python3.7 — on PATH, or the local build `make python37` produces.
    #    Distro packages for 3.7 are gone from current Debian/Ubuntu and uv's python-build-standalone
    #    starts at 3.8, so on a modern WSL box building from source is the only way to get the exact
    #    interpreter version the game's loader requires.
    for cand in ("python3.7", "python37"):
        path = shutil.which(cand)
        if path:
            return path
    local = Path.home() / ".local" / "python37" / "bin" / "python3.7"
    if local.exists():
        return str(local)

    # 3. Windows install paths visible from WSL
    candidates = list(PY37_CANDIDATES_WIN)
    try:
        if Path("/mnt/c/Users").is_dir():
            for user_dir in Path("/mnt/c/Users").iterdir():
                if user_dir.name in {"Default", "Default User", "Public", "All Users", "WsiAccount"}:
                    continue
                for tmpl in PY37_CANDIDATES_WIN_USER:
                    candidates.append(tmpl.format(user=user_dir.name))
    except OSError:
        # Under WSL, /mnt/c/Users holds other Windows accounts we cannot read. Scanning them is a
        # best-effort convenience, so a permission error here must not replace the helpful
        # "Python 3.7 not found" message below with a raw traceback.
        pass
    for cand in candidates:
        try:
            if Path(cand).exists():
                return cand
        except OSError:
            continue

    raise RuntimeError(
        "Python 3.7 not found. Sims 4 uses Python 3.7 bytecode and the build script\n"
        "needs that exact version to produce loadable .pyc files.\n"
        "Run `make python37` to build it from source into ~/.local/python37 (a few minutes),\n"
        "or install from https://www.python.org/downloads/release/python-3717/\n"
        "(check 'Add Python 3.7 to PATH'), or set PYTHON37=<absolute-path-to-python>."
    )


def verify_py37(python_path: str) -> None:
    out = subprocess.run([python_path, "--version"], capture_output=True, text=True, check=True)
    version = (out.stdout or out.stderr).strip()
    if "3.7" not in version:
        raise RuntimeError(f"{python_path} reports {version!r}; expected Python 3.7")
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
                "py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)"
            ),
            str(_winpath(py)),
            str(_winpath(out_pyc)),
        ]
        subprocess.run(cmd, check=True)
        pairs.append((out_pyc, rel.with_suffix(".pyc").as_posix()))
        print(f"  compiled: {rel.as_posix()}")
    return pairs


def _winpath(p: Path) -> Path:
    """If running on WSL but invoking a Windows-side Python, rewrite /mnt/<drive>/...
    to <DRIVE>:\\... so the Windows binary can find the file."""
    s = str(p)
    if s.startswith("/mnt/") and len(s) > 6 and s[6] == "/":
        drive = s[5].upper()
        return Path(f"{drive}:\\" + s[7:].replace("/", "\\"))
    return p


def package(pyc_pairs: list[tuple[Path, str]]) -> None:
    if OUTPUT_FILE.exists():
        OUTPUT_FILE.unlink()
        print(f"  removed old {OUTPUT_FILE.name}")
    with zipfile.ZipFile(OUTPUT_FILE, "w", zipfile.ZIP_DEFLATED) as zf:
        for fs_path, arc_path in pyc_pairs:
            zf.write(fs_path, arc_path)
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
