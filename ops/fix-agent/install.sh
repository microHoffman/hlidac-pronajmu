#!/usr/bin/env bash
# Installs the self-fix helper as systemd *user* units (no root, not part of any Nix/dotfiles config).
# Re-run after moving the project. Remove with: ops/fix-agent/install.sh --uninstall
set -euo pipefail
DEPLOY="$(cd "$(dirname "$0")/../.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
NAME=hlidac-pronajmu-fix

if [[ "${1:-}" == "--uninstall" ]]; then
  systemctl --user disable --now "$NAME.path" "$NAME.timer" 2>/dev/null || true
  rm -f "$UNIT_DIR/$NAME.service" "$UNIT_DIR/$NAME.path" "$UNIT_DIR/$NAME.timer"
  systemctl --user daemon-reload
  echo "removed"
  exit 0
fi

NODE="$(command -v node)"
CLAUDE="$(command -v claude)"
PATH_DIRS="$(dirname "$CLAUDE"):$(dirname "$NODE"):$(dirname "$(command -v git)"):$(dirname "$(command -v docker)"):/run/current-system/sw/bin:/usr/bin:/bin"
mkdir -p "$UNIT_DIR" "$DEPLOY/data/incidents"

cat > "$UNIT_DIR/$NAME.service" <<UNIT
[Unit]
Description=hlidac-pronajmu: repair broken sources with Claude Code (fix branches, deploy on approval)

[Service]
Type=oneshot
WorkingDirectory=$DEPLOY
Environment=PATH=$PATH_DIRS
Environment=CLAUDE_BIN=$CLAUDE
ExecStart=$NODE $DEPLOY/ops/fix-agent/fix-agent.mjs
TimeoutStartSec=50min
Nice=10
UNIT

cat > "$UNIT_DIR/$NAME.path" <<UNIT
[Unit]
Description=hlidac-pronajmu: run the fix helper when an incident file changes

[Path]
PathChanged=$DEPLOY/data/incidents
Unit=$NAME.service

[Install]
WantedBy=default.target
UNIT

cat > "$UNIT_DIR/$NAME.timer" <<UNIT
[Unit]
Description=hlidac-pronajmu: fallback run of the fix helper

[Timer]
OnBootSec=5min
OnUnitInactiveSec=15min
Unit=$NAME.service

[Install]
WantedBy=timers.target
UNIT

systemctl --user daemon-reload
systemctl --user enable --now "$NAME.path" "$NAME.timer"
echo "installed: $UNIT_DIR/$NAME.{service,path,timer}"
