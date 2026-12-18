#!/bin/sh
# Embedding model server on 127.0.0.1:8082.
here=$(cd "$(dirname "$0")" && pwd)
. "${LUMI_ENV:-$here/lumi.env}" || exit 1
[ -x "${MLX_SERVE:-}" ] || { echo "lumi.embed: MLX_SERVE is not an executable file: ${MLX_SERVE:-unset}" >&2; exit 1; }
[ -d "${EMBED_MODEL:-}" ] || { echo "lumi.embed: EMBED_MODEL is not a folder: ${EMBED_MODEL:-unset}" >&2; exit 1; }
exec "$MLX_SERVE" --serve --host 127.0.0.1 --port 8082 --model "$EMBED_MODEL" --no-plugins --log-file off --log-level warn
