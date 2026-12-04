#!/bin/sh
# Install the units this machine runs, from the repository, so a kill comes back by itself.
#
# Run as ubuntu from a checkout: sh scripts/server/install-units.sh
# The GitHub runner is a system unit and needs sudo; mission control is ubuntu's user unit.
set -eu

REPOSITORY=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
UNITS="$REPOSITORY/scripts/server/units"
SYSTEMD=/etc/systemd/system
RUNNER_UNIT=actions.runner.toddwyder-card-machine.card-machine-vps.service
MASTRA_UNIT=card-machine-mastra.service
RUN_VIEW_UNIT=card-machine-run-view.service
USER_UNIT_DIRECTORY="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

say() {
  printf '%s\n' "$1"
}

install_runner_override() {
  sudo install -d -m 0755 "$SYSTEMD/$RUNNER_UNIT.d"
  sudo install -m 0644 "$UNITS/$RUNNER_UNIT.d/override.conf" "$SYSTEMD/$RUNNER_UNIT.d/override.conf"
  # The override carries the restart and user-bus settings these two older drop-ins added.
  for superseded in restart.conf user-bus.conf; do
    if [ -e "$SYSTEMD/$RUNNER_UNIT.d/$superseded" ]; then
      sudo rm -f "$SYSTEMD/$RUNNER_UNIT.d/$superseded"
    fi
  done
  sudo systemctl daemon-reload
  sudo systemctl restart "$RUNNER_UNIT"
  say "installed and restarted $RUNNER_UNIT"
}

install_run_view() {
  install -D -m 0644 "$UNITS/$RUN_VIEW_UNIT" "$USER_UNIT_DIRECTORY/$RUN_VIEW_UNIT"
  systemctl --user daemon-reload
  systemctl --user enable "$RUN_VIEW_UNIT"
  systemctl --user restart "$RUN_VIEW_UNIT"
  say "installed and restarted $RUN_VIEW_UNIT"
}

install_mastra() {
  sudo install -m 0644 "$UNITS/$MASTRA_UNIT" "$SYSTEMD/$MASTRA_UNIT"
  sudo systemctl daemon-reload
  if [ -f "$REPOSITORY/machine/mastra-server.ts" ]; then
    sudo systemctl enable "$MASTRA_UNIT"
    sudo systemctl restart "$MASTRA_UNIT"
    say "installed and restarted $MASTRA_UNIT"
    return
  fi
  say "installed $MASTRA_UNIT but did not enable it: machine/mastra-server.ts is not in this checkout yet"
}

install_runner_override
install_run_view
install_mastra
