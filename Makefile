# OpenLights
#
# make does not accept "-flag" arguments after a target, so pass them after "--"
# or without the dash (both forms are equivalent):
#   make client -- -debug        make client debug
#   make server -- -debug        make server debug      (also: import)
#   make checklang
#   make check                   every test section
#   make check -- -last          make check last
#   make check -- -section 3     make check section 3
#   make android build           APK with .env.prod; make android build debug: with .env (debug options)
#   make gh-pages                builds the browser version (.env.prod) and pushes it
#                                to the gh-pages branch (GitHub Pages)
#   make prod                    deploys master on Northflank (branch prod) and keeps the
#                                production database (scripts/prod.sh), then runs
#                                make gh-pages; make prod -- -nodb; make prod -- -db <file>
#                                (restores <file>, needed when the production lost its lights)
#   make admin -- download       admin commands of the production server (scripts/admin.py, .env.prod):
#                                status | version | download [file] | upload <file>
#   make test                    the draft experiment (draft/test.py), in its own
#                                venv draft/.venv (matplotlib, rich), created if missing

# Never write Python bytecode (__pycache__)
export PYTHONDONTWRITEBYTECODE := 1

ARGS := $(filter-out $(firstword $(MAKECMDGOALS)),$(MAKECMDGOALS))

.PHONY: client server checklang check android gh-pages prod admin test install

client:
	@bash scripts/client.sh $(ARGS)

server:
	@bash scripts/server.sh $(ARGS)

checklang:
	@bash scripts/checklang.sh

check:
	@bash scripts/check.sh $(ARGS)

android:
	@bash scripts/android.sh $(ARGS)

gh-pages:
	@bash scripts/gh-pages.sh $(ARGS)

prod:
	@bash scripts/prod.sh $(ARGS)

admin:
	@python3 -I scripts/admin.py $(ARGS)

install:
	@npm install
	@bash scripts/venv.sh

# The draft experiment has its own venv (draft/ is not versioned)
DRAFT_VENV := draft/.venv

$(DRAFT_VENV)/bin/python:
	@echo "[draft] creating $(DRAFT_VENV)"
	@python3 -m venv $(DRAFT_VENV)
	@$(DRAFT_VENV)/bin/pip install -q matplotlib rich

test: $(DRAFT_VENV)/bin/python
	@$(DRAFT_VENV)/bin/python draft/test.py

# Swallows the arguments given as extra goals (debug, -last, 3, build, ...)
%:
	@:
