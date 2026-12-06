#!/bin/sh
# Write down that a unit keeps failing, where a person will see it.
#
#   card-service-failed@card-machine-mastra.service
#
# Installed by `pnpm run server:units` as a systemd oneshot (a template, so any unit
# can be its instance) that runs when a watched unit fails (`OnFailure=`). It reads
# how many times the unit has started and what it did last, appends one line to the
# evidence directory, and puts the same line in the journal under a tag a person
# can grep. `checks/service-health.ts` reads the files for `pnpm run server:doctor`.
# It changes no unit's state: the unit still restarts itself, this only makes the
# restart visible.
#
# The same template is installed in both managers. The system manager owns the proxy;
# mission control is ubuntu's user unit, and its OnFailure= can only start a unit in
# the user manager, which runs as ubuntu and cannot write /srv/card-evidence. So the
# scope decides where the line goes: the system manager's units are recorded in the
# evidence directory, and a user unit is recorded where its own user can write.
set -eu

unit="${1:-}"
if [ -z "$unit" ]; then
  echo "card-service-failed: no unit named; nothing recorded" >&2
  exit 64
fi

# `%N` drops the type suffix, so the instance name arrives without `.service`.
case "$unit" in
  *.service|*.target|*.timer) ;;
  *) unit="$unit.service" ;;
esac

# Which manager knows this unit. `systemctl show` without `--user` asks the system
# manager, and answering `not-found` there means the unit belongs to the user manager.
# Inside a user service that is the only way to tell: XDG_RUNTIME_DIR is set for both.
load_state="$(systemctl show "$unit" -p LoadState --value 2>/dev/null || echo unknown)"
if [ "$load_state" = "not-found" ]; then
  scope="user"
  manager="--user"
  audit_dir="${XDG_STATE_HOME:-$HOME/.local/state}/card-machine"
else
  scope="system"
  manager=""
  audit_dir="/srv/card-evidence"
fi
audit_file="$audit_dir/card-service-failures.log"

# shellcheck disable=SC2086 # $manager is either empty or the single word --user
show() { systemctl $manager show "$unit" -p "$1" --value 2>/dev/null || echo unknown; }

restarts="$(show NRestarts)"
result="$(show Result)"
main_pid="$(show MainPID)"
started="$(show ExecMainStartTimestamp)"
# shellcheck disable=SC2086
state="$(systemctl $manager show "$unit" -p ActiveState -p SubState --value 2>/dev/null | tr '\n' '/' || echo unknown)"

line="$(date -u +%FT%TZ) $unit failed: NRestarts=$restarts Result=$result MainPID=$main_pid state=$state started=$started scope=$scope"

# The same line goes to the journal (tagged, for a person grepping) and to the file the
# Doctor reads through `checks/service-health.ts`. The journal copy is for a human, not the check.
echo "card-service-failed: $line"
mkdir -p "$audit_dir" 2>/dev/null || true
echo "$line" >> "$audit_file" 2>/dev/null || echo "card-service-failed: could not append to $audit_file" >&2
