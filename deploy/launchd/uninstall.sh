#!/bin/sh
# Remove the Lumi launchd jobs.
uid=$(id -u)
for n in llm embed voice server logs; do
  launchctl bootout "gui/$uid/lumi.$n" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/lumi.$n.plist"
done
