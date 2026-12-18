#!/bin/sh
# Install the Lumi launchd jobs for the logged-in user. `install.sh --print DIR` only writes the plists into DIR.
set -e
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
logs="$HOME/Library/Logs/lumi"
path="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

if [ "${1:-}" = --print ]; then
  [ -n "${2:-}" ] || { echo "usage: install.sh [--print DIR]" >&2; exit 2; }
  dest=$2; print=1; mkdir -p "$dest"
else
  [ $# -eq 0 ] || { echo "usage: install.sh [--print DIR]" >&2; exit 2; }
  dest="$HOME/Library/LaunchAgents"; print=0
  mkdir -p "$dest" "$logs"
  [ -f "$here/lumi.env" ] || { echo "missing $here/lumi.env, copy lumi.env.example" >&2; exit 1; }
fi
uid=$(id -u)

# plist NAME INTERACTIVE(0|1) SCRIPT WORKDIR [ARG]; schedule jobs set SCHEDULE instead of KeepAlive.
plist() {
  f="$dest/lumi.$1.plist"
  {
    printf '<?xml version="1.0" encoding="UTF-8"?>\n'
    printf '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    printf '<plist version="1.0">\n<dict>\n'
    printf '  <key>Label</key><string>lumi.%s</string>\n' "$1"
    printf '  <key>ProgramArguments</key>\n  <array>\n    <string>/bin/sh</string>\n    <string>%s/%s</string>\n' "$here" "$3"
    [ -z "${5:-}" ] || printf '    <string>%s</string>\n' "$5"
    printf '  </array>\n'
    printf '  <key>WorkingDirectory</key><string>%s</string>\n' "$4"
    printf '  <key>EnvironmentVariables</key>\n  <dict><key>PATH</key><string>%s</string></dict>\n' "$path"
    if [ -n "${SCHEDULE:-}" ]; then
      printf '  <key>StartCalendarInterval</key>\n  <dict><key>Hour</key><integer>%s</integer><key>Minute</key><integer>0</integer></dict>\n' "$SCHEDULE"
    else
      printf '  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>10</integer>\n'
    fi
    [ "$2" = 0 ] || printf '  <key>ProcessType</key><string>Interactive</string>\n'
    printf '  <key>StandardOutPath</key><string>%s/%s.log</string>\n' "$logs" "$1"
    printf '  <key>StandardErrorPath</key><string>%s/%s.log</string>\n' "$logs" "$1"
    printf '</dict>\n</plist>\n'
  } > "$f"
}

plist llm 1 run-llm.sh "$root"
plist embed 1 run-embed.sh "$root"
plist voice 1 run-voice.sh "$root/voice-worker"
plist server 1 run-server.sh "$root/server"
SCHEDULE=4 plist logs 0 rotate-logs.sh "$root" "$logs"

for n in llm embed voice server logs; do
  if [ $print = 1 ]; then
    echo "launchctl bootout gui/$uid/lumi.$n"
    echo "# wait until launchctl print gui/$uid/lumi.$n fails, up to 30 s"
    echo "launchctl bootstrap gui/$uid $dest/lumi.$n.plist"
  else
    launchctl bootout "gui/$uid/lumi.$n" 2>/dev/null || true
    i=0 # bootout returns before the job is gone; bootstrap would fail with an I/O error
    while launchctl print "gui/$uid/lumi.$n" >/dev/null 2>&1; do
      i=$((i + 1)); [ $i -le 30 ] || { echo "lumi.$n did not stop within 30 s" >&2; exit 1; }
      sleep 1
    done
    launchctl bootstrap "gui/$uid" "$dest/lumi.$n.plist"
  fi
done
