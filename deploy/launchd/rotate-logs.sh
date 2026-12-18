#!/bin/sh
# Copy each log over 20 MB to <name>.log.1 and truncate it in place (the process keeps its open file).
dir=${1:-$HOME/Library/Logs/lumi}
for f in "$dir"/*.log; do
  [ -f "$f" ] || continue
  [ "$(wc -c < "$f")" -gt 20971520 ] || continue
  cp "$f" "$f.1" && : > "$f"
done
