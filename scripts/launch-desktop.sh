#!/usr/bin/env bash
set -euo pipefail

DIR="/home/ast/.gemini/antigravity/scratch/jarvis"
cd "$DIR"

# Include nvm Node and the OpenCode CLI on PATH when launched from the Ubuntu desktop menu.
export PATH="/home/ast/.nvm/versions/node/v22.15.0/bin:/home/ast/.opencode/bin:$PATH"
# JARVIS's brain is OpenCode (same setup as the terminal), not Antigravity.
export JARVIS_BACKEND="${JARVIS_BACKEND:-opencode}"
export JARVIS_FILE_ROOTS="${JARVIS_FILE_ROOTS:-$HOME}"

mkdir -p "$HOME/.jarvis"

is_up() {
  node -e "
    Promise.all([
      fetch('http://127.0.0.1:8787/health').then(r => r.ok),
      fetch('http://127.0.0.1:5173/').then(r => r.ok),
    ]).then(([a, b]) => process.exit(a && b ? 0 : 1)).catch(() => process.exit(1))
  " >/dev/null 2>&1
}

if ! is_up; then
  nohup npm start -- --writes >"$HOME/.jarvis/jarvis.log" 2>&1 &
  for _ in $(seq 1 45); do
    if is_up; then
      break
    fi
    sleep 0.4
  done
fi

exec google-chrome --app=http://localhost:5173 --class=Jarvis

