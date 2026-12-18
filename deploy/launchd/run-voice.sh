#!/bin/sh
# Voice worker on 127.0.0.1:8090. Models come from the Hugging Face cache, never a download.
here=$(cd "$(dirname "$0")" && pwd)
command -v uv >/dev/null || { echo "lumi.voice: uv not found in PATH: $PATH" >&2; exit 1; }
cd "$here/../../voice-worker" || exit 1
export HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
exec uv run python -m voice_worker
