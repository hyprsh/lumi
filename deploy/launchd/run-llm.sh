#!/bin/sh
# Chat model server on 127.0.0.1:8081. Flags: docs/models.md.
here=$(cd "$(dirname "$0")" && pwd)
. "${LUMI_ENV:-$here/lumi.env}" || exit 1
[ -x "${MLX_SERVE:-}" ] || { echo "lumi.llm: MLX_SERVE is not an executable file: ${MLX_SERVE:-unset}" >&2; exit 1; }
[ -d "${LLM_MODEL:-}" ] || { echo "lumi.llm: LLM_MODEL is not a folder: ${LLM_MODEL:-unset}" >&2; exit 1; }
exec "$MLX_SERVE" --serve --host 127.0.0.1 --port 8081 --model "$LLM_MODEL" \
  --no-drafter --no-plugins \
  --no-pld --prefill-chunk 1024 --prefill-decode-share 0.5 --max-concurrent 4 \
  --prefix-cache-disk 100GB --log-file off --log-level warn
