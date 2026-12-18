#!/bin/sh
# Checks the launchd files without launchd, a GPU or the network. Run: deploy/launchd/test.sh
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
fail=0
bad() { echo "FAIL: $*"; fail=1; }

mkdir "$t/models" "$t/plists"
printf '#!/bin/sh\nexit 0\n' > "$t/mlx-serve"; chmod +x "$t/mlx-serve"
printf 'MLX_SERVE=%s/mlx-serve\nLLM_MODEL=%s/models\nEMBED_MODEL=%s/models\n' "$t" "$t" "$t" > "$t/lumi.env"

# plists
sh "$here/install.sh" --print "$t/plists" > "$t/print.out" || bad "install.sh --print failed"
[ "$(ls "$t/plists" | wc -l)" -eq 5 ] || bad "expected 5 plists"
grep -q "launchctl bootstrap gui/" "$t/print.out" || bad "no launchctl commands printed"
if command -v plutil >/dev/null; then
  for p in "$t"/plists/*.plist; do plutil -lint "$p" >/dev/null || bad "plutil: $p"; done
else
  echo "skip: plutil not found, plists not linted"
fi
for p in "$t"/plists/*.plist; do
  script=$(sed -n 's|.*<string>\(/[^<]*\.sh\)</string>.*|\1|p' "$p")
  wd=$(sed -n 's|.*<key>WorkingDirectory</key><string>\([^<]*\)</string>.*|\1|p' "$p")
  [ -f "$script" ] || bad "$p: program missing: $script"
  [ -d "$wd" ] || bad "$p: working directory missing: $wd"
  if grep -E '0\.0\.0\.0|<string>::' "$p" >/dev/null; then bad "$p binds a non-local address"; fi
done
for f in "$here"/run-*.sh; do
  if grep -q -- '--host' "$f" && ! grep -q -- '--host 127.0.0.1' "$f"; then bad "$f: host is not 127.0.0.1"; fi
done

for f in "$here"/run-llm.sh "$here"/run-embed.sh; do
  for flag in "--host 127.0.0.1" "--log-file off" "--log-level warn"; do
    grep -q -- "$flag" "$f" || bad "$f lacks $flag"
  done
done
grep -q 'HF_HUB_OFFLINE=1' "$here/run-voice.sh" || bad "run-voice.sh lacks HF_HUB_OFFLINE=1"
for n in llm embed voice server; do
  p=$t/plists/lumi.$n.plist
  grep -q '<key>KeepAlive</key>' "$p" || bad "$n: no KeepAlive"
  grep -q '<string>Interactive</string>' "$p" || bad "$n: not Interactive"
done
if grep -q -e KeepAlive -e RunAtLoad "$t/plists/lumi.logs.plist"; then bad "lumi.logs has KeepAlive or RunAtLoad"; fi

# run scripts fail loudly
expect_fail() { # script env-file message-part
  out=$(LUMI_ENV=$2 sh "$here/$1" 2>&1); rc=$?
  [ $rc -eq 1 ] || bad "$1: exit $rc, expected 1"
  case $out in *"$3"*) ;; *) bad "$1: message lacks '$3': $out" ;; esac
}
printf 'MLX_SERVE=%s/nope\nLLM_MODEL=%s/models\nEMBED_MODEL=%s/models\n' "$t" "$t" "$t" > "$t/bad-bin.env"
printf 'MLX_SERVE=%s/mlx-serve\nLLM_MODEL=%s/nope\nEMBED_MODEL=%s/nope\n' "$t" "$t" "$t" > "$t/bad-model.env"
for s in run-llm.sh run-embed.sh; do
  expect_fail $s "$t/bad-bin.env" MLX_SERVE
done
expect_fail run-llm.sh "$t/bad-model.env" LLM_MODEL
expect_fail run-embed.sh "$t/bad-model.env" EMBED_MODEL
# the happy path reaches exec of the fake binary
LUMI_ENV=$t/lumi.env sh "$here/run-llm.sh" || bad "run-llm.sh failed with a valid env"
LUMI_ENV=$t/lumi.env sh "$here/run-embed.sh" || bad "run-embed.sh failed with a valid env"

# log rotation
mkdir "$t/logs"
dd if=/dev/zero of="$t/logs/big.log" bs=1048576 count=21 2>/dev/null
echo small > "$t/logs/small.log"
inode=$(ls -i "$t/logs/big.log" | awk "{print \$1}")
sh "$here/rotate-logs.sh" "$t/logs"
[ "$(ls -i "$t/logs/big.log" | awk "{print \$1}")" = "$inode" ] || bad "big.log is not the same file after rotation"
[ ! -s "$t/logs/big.log" ] || bad "big.log not truncated"
[ "$(wc -c < "$t/logs/big.log.1")" -eq 22020096 ] || bad "big.log.1 wrong size"
[ "$(cat "$t/logs/small.log")" = small ] && [ ! -e "$t/logs/small.log.1" ] || bad "small.log touched"

[ $fail -eq 0 ] && echo "ok" || exit 1
