#!/usr/bin/env bash
# Run once on Oracle Cloud Always Free Ubuntu 24.04 ARM64 VM ($0 forever)
set -euo pipefail

sudo apt-get update -y && sudo apt-get install -y git curl ca-certificates gnupg python3-venv python3-pip
# F15: Replaced remote curl | sudo -E bash (setup_24.x) with the signed
# NodeSource GPG keyring APT repository directly. Node 24 matches package.json
# engines >=24.
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
sudo chmod a+r /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
sudo apt-get update -y && sudo apt-get install -y nodejs

mkdir -p "$HOME/ai-workspace/logs" "$HOME/ai-workspace/state" "$HOME/ai-workspace/tmp" "$HOME/ai-workspace/worktrees" "$HOME/ai-workspace/chemeng-runs" "$HOME/ai-workspace/outputs"

if [ ! -d "$HOME/AI-Agent-Bridge/.git" ]; then
  echo "Place an authenticated checkout at $HOME/AI-Agent-Bridge before bootstrapping (the repository may be private)." >&2
  exit 1
fi
cd "$HOME/AI-Agent-Bridge" && npm ci

python3 -m venv "$HOME/ai-workspace/venv-chemeng"
"$HOME/ai-workspace/venv-chemeng/bin/pip" install -r plugins/chemeng-core-mcp/requirements.txt

if [ -f "$HOME/ai-workspace/bridge.env" ]; then
  chmod 600 "$HOME/ai-workspace/bridge.env"
fi

# Install systemd 24/7 service (auto-restarts on crash/reboot)
sudo tee /etc/systemd/system/ai-agent-bridge.service >/dev/null <<EOF
[Unit]
Description=AI-Agent-Bridge 24/7 Always-On Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$HOME/AI-Agent-Bridge
Environment=AI_BRIDGE_WORKSPACE=$HOME/ai-workspace
Environment=BRIDGE_LOG_DIR=$HOME/ai-workspace/logs
Environment=BRIDGE_STATE_DIR=$HOME/ai-workspace/state
Environment=BRIDGE_TEMP_DIR=$HOME/ai-workspace/tmp
Environment=BRIDGE_OUTPUT_DIR=$HOME/ai-workspace/outputs
Environment=NODE_OPTIONS=--dns-result-order=ipv4first
EnvironmentFile=-$HOME/ai-workspace/bridge.env
ExecStart=/usr/bin/node $HOME/AI-Agent-Bridge/local/daemon.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true
ProtectHome=read-only
ReadWritePaths=$HOME/ai-workspace/logs $HOME/ai-workspace/state $HOME/ai-workspace/tmp $HOME/ai-workspace/worktrees $HOME/ai-workspace/chemeng-runs $HOME/ai-workspace/outputs

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable ai-agent-bridge
if [ -s "$HOME/ai-workspace/bridge.env" ]; then
  chmod 600 "$HOME/ai-workspace/bridge.env"
  sudo systemctl start ai-agent-bridge
  echo "Bridge service started; verify status with systemctl status ai-agent-bridge."
else
  echo "Bridge service installed but not started. Add BRIDGE_DAEMON_SECRET to $HOME/ai-workspace/bridge.env (chmod 600) and start it."
fi
