# Sims4AI — developer Makefile
#
# Conventions:
#   make <target>            run target with default settings
#   make <target> VAR=value  override a variable
#
# All Python is run through `uv run` so it always picks up the project venv.

# --- Variables (override on the command line) ------------------------------

PY            ?= uv run
ENV_FILE      ?= .env
# SIMS4AI_HOME: prefer a value in $(ENV_FILE) (so WSL users can set it there instead of a
# ~/.bashrc export), then a shell/CLI override, then the default. Commented .env lines ignore.
_ENV_SIMS4AI_HOME := $(shell [ -f $(ENV_FILE) ] && grep -E '^[[:space:]]*SIMS4AI_HOME[[:space:]]*=' $(ENV_FILE) 2>/dev/null | tail -1 | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$$//')
SIMS4AI_HOME    ?= $(or $(_ENV_SIMS4AI_HOME),$(HOME)/.sims4ai)
MOD_NAME      ?= Sims4AI
MOD_BUILD_DIR ?= sims4_ai_mod
MOD_FILE      := $(MOD_BUILD_DIR)/$(MOD_NAME).ts4script

# Where The Sims 4 reads mods from. Auto-detected; override on the CLI when needed:
#   make install-mod MODS_DIR=/path/to/Mods
#
# THE SAME-SYSTEM CASE COMES FIRST. On macOS, Windows or Linux the game and this checkout are on
# one machine, so `~/Documents/Electronic Arts/The Sims 4/Mods` is simply correct. The /mnt/c
# paths below only ever match under WSL2, where the game is on the Windows side — they cost one
# `test -d` each and are silently skipped everywhere else. Sims 4 under Proton/Wine keeps its Mods
# folder inside the prefix, which is too install-specific to guess; pass MODS_DIR for that.
#
# Lookup order (first hit wins). Sims 4's script-mod loader does NOT work when
# the Mods folder lives under OneDrive's Files-On-Demand (every file becomes a
# reparse-point placeholder, even when "Always keep on this device" is set).
# So local Documents wins over OneDrive.
#   1. C:\Users\<u>\Documents\...\Mods              — local non-redirected
#                                                     Documents (recommended;
#                                                     disable OneDrive backup
#                                                     of Documents).
#   2. C:\Users\<u>\Sims4Local\Mods                 — Steam -userdatapath
#                                                     (legacy fallback; ignored
#                                                     by Sims 4 1.123+).
#   3. C:\Users\<u>\OneDrive\Documents\...\Mods     — OneDrive-redirected
#                                                     Documents (last resort —
#                                                     mods may not load).
WSL_USER     := $(shell ls -t /mnt/c/Users 2>/dev/null | grep -Ev '^(Default|Default User|Public|All Users|WsiAccount|desktop\.ini)$$' | head -1)
# Path contains spaces ("Electronic Arts", "The Sims 4") so $(wildcard) won't
# work — it splits on whitespace. Use a shell `test -d` cascade instead.
MODS_DIR     ?= $(shell \
  for p in \
    "$(HOME)/Documents/Electronic Arts/The Sims 4/Mods" \
    "/mnt/c/Users/$(WSL_USER)/Documents/Electronic Arts/The Sims 4/Mods" \
    "/mnt/c/Users/$(WSL_USER)/Sims4Local/Mods" \
    "/mnt/c/Users/$(WSL_USER)/OneDrive/Documents/Electronic Arts/The Sims 4/Mods"; \
  do [ -d "$$p" ] && echo "$$p" && break; done; \
  true)

# Use --env-file when ENV_FILE exists so ${OPENROUTER_API_KEY} etc. resolve.
ENV_FLAG     := $(if $(wildcard $(ENV_FILE)),--env-file $(ENV_FILE),)
RUN          := $(PY) $(ENV_FLAG)

# --- Discoverability -------------------------------------------------------

.DEFAULT_GOAL := help

.PHONY: help
help:  ## Show this help (default target)
	@awk 'BEGIN {FS = ":.*?## "} \
	     /^[a-zA-Z0-9_-]+:.*?## / {printf "  \033[36m%-22s\033[0m %s\n", $$1, $$2} \
	     /^##@/ {printf "\n\033[1m%s\033[0m\n", substr($$0, 5)}' $(MAKEFILE_LIST)
	@echo ""
	@echo "Variables: SIMS4AI_HOME=$(SIMS4AI_HOME)"
	@echo "           ENV_FILE=$(ENV_FILE) (env-file flag: '$(ENV_FLAG)')"
	@echo "           MODS_DIR=$(MODS_DIR)"

##@ Mod build / install (Sims 4)

.PHONY: python37
python37:  ## Build CPython 3.7 into ~/.local/python37 (needed once, for the mod's bytecode)
	@if [ -x "$(HOME)/.local/python37/bin/python3.7" ]; then \
	  echo "Already built: $$($(HOME)/.local/python37/bin/python3.7 -V 2>&1)"; exit 0; \
	fi; \
	set -e; \
	echo "Building CPython 3.7.17 — a few minutes, once."; \
	tmp=$$(mktemp -d); \
	curl -sSL -o "$$tmp/py.tgz" https://www.python.org/ftp/python/3.7.17/Python-3.7.17.tgz; \
	tar xzf "$$tmp/py.tgz" -C "$$tmp"; \
	cd "$$tmp/Python-3.7.17"; \
	./configure --prefix="$(HOME)/.local/python37" --without-ensurepip >/dev/null; \
	make -j"$$(nproc)" >/dev/null; \
	make install >/dev/null; \
	rm -rf "$$tmp"; \
	echo "Built: $$($(HOME)/.local/python37/bin/python3.7 -V 2>&1)"

.PHONY: build-mod
build-mod:  ## Package sims4_ai_mod/ into Sims4AI.ts4script
	cd $(MOD_BUILD_DIR) && $(PY) python build.py

.PHONY: install-mod
install-mod: build-mod  ## Build + copy Sims4AI.ts4script into the Sims 4 Mods folder
	@# MODS_DIR is empty when the `test -d` cascade matched nothing, so printing it alone said
	@# "Mods folder not found: " and named no path at all. The usual cause is that the folder
	@# genuinely does not exist yet: The Sims 4 creates it on first launch, not at install.
	@if [ ! -d "$(MODS_DIR)" ]; then \
	  echo "Sims 4 Mods folder not found. The artifact is built and waiting at:"; \
	  echo "  $(MOD_FILE)"; \
	  echo ""; \
	  if [ -z "$(MODS_DIR)" ]; then \
	    echo "Nothing matched:"; \
	    echo "  $(HOME)/Documents/Electronic Arts/The Sims 4/Mods"; \
	    if [ -d /mnt/c/Users ]; then \
	      echo "  /mnt/c/Users/$(WSL_USER)/Documents/Electronic Arts/The Sims 4/Mods"; \
	      echo "  /mnt/c/Users/$(WSL_USER)/Sims4Local/Mods"; \
	      echo "  /mnt/c/Users/$(WSL_USER)/OneDrive/Documents/Electronic Arts/The Sims 4/Mods"; \
	    fi; \
	    echo ""; \
	    echo "The game creates that folder the first time it runs — launch The Sims 4 once."; \
	    echo "Under Proton/Wine it lives inside the prefix, so pass MODS_DIR explicitly."; \
	    echo "If you play on a different machine than this one, copy the file there by hand."; \
	  else \
	    echo "Path does not exist: $(MODS_DIR)"; \
	  fi; \
	  echo ""; \
	  echo "Otherwise: make install-mod MODS_DIR=/path/to/Mods"; \
	  exit 1; \
	fi
	@# The mod was called SimAI before the rename. Both files load if both are present, so two
	@# copies of every hook attach and each in-game event fires twice. Removing it is part of
	@# installing, not a note in the docs someone has to read.
	@if [ -f "$(MODS_DIR)/SimAI.ts4script" ]; then \
	  rm -f "$(MODS_DIR)/SimAI.ts4script"; \
	  echo "Removed superseded SimAI.ts4script (pre-rename build)"; \
	fi
	cp $(MOD_FILE) "$(MODS_DIR)/"
	@echo "Installed to: $(MODS_DIR)/$(MOD_NAME).ts4script"
	@echo "Restart The Sims 4 to load the new mod."

.PHONY: uninstall-mod
uninstall-mod:  ## Remove Sims4AI.ts4script from the Sims 4 Mods folder
	@if [ -f "$(MODS_DIR)/$(MOD_NAME).ts4script" ]; then \
	  rm -f "$(MODS_DIR)/$(MOD_NAME).ts4script"; \
	  echo "Removed: $(MODS_DIR)/$(MOD_NAME).ts4script"; \
	else \
	  echo "Not present: $(MODS_DIR)/$(MOD_NAME).ts4script"; \
	fi

##@ Tests / quality

.PHONY: test-ts4
test-ts4:  ## Run only the in-game (.ts4script) tests
	$(PY) pytest tests/ts4script -q

.PHONY: lint
lint:  ## Ruff check (no fixes)
	$(PY) ruff check tests sims4_ai_mod

.PHONY: lint-fix
lint-fix:  ## Ruff check + auto-fix
	$(PY) ruff check --fix tests sims4_ai_mod

.PHONY: format
format:  ## Ruff format (in-place)
	$(PY) ruff format tests sims4_ai_mod

##@ Cleanup

.PHONY: clean
clean:  ## Remove build artefacts (mod zip, __pycache__, .pytest_cache, .ruff_cache)
	rm -f $(MOD_FILE)
	find . -type d \( -name __pycache__ -o -name .pytest_cache -o -name .ruff_cache -o -name .mypy_cache \) -prune -exec rm -rf {} +

# NOTE: the database is NOT under SIMS4AI_HOME. It is the PostgreSQL instance pointed at by
# DATABASE_URL (start one with `docker compose up -d` in apps/control-plane), so
# nothing below can touch your recorded runs.

