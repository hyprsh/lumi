# Setup

## Commands

```sh
./verify                 # all checks, also what CI runs
./verify server          # or voice-worker
./verify apple-app       # the iOS app, macOS with Xcode only; not part of ./verify (docs/app.md#project)
cd server && ./node_modules/.bin/bun start        # http://127.0.0.1:3000
cd server && LUMI_URL=https://lumi.example.ts.net ./node_modules/.bin/bun run admin:create Anna   # first admin: prints pairing code and QR (`admin:create Anna de-CH` for another locale)
cd server && LUMI_URL=https://lumi.example.ts.net ./node_modules/.bin/bun run admin:pair Anna   # new code for an existing user (replaces its unused code; `admin:pair Anna <id>` if two share a name)
cd server && ./node_modules/.bin/bun run admin:locale Anna de-CH   # switch an existing user's locale (`admin:locale Anna de-CH <id>` if two share a name)
cd server && ./node_modules/.bin/bun fmt          # format
open http://127.0.0.1:3000/                      # browser test page, see voice.md
cd voice-worker && uv run ruff format             # format
cd voice-worker && HF_HUB_OFFLINE=1 uv run python -m voice_worker   # ws://127.0.0.1:8090
cd voice-worker && HF_HUB_OFFLINE=1 uv run pytest -m models -s      # real models, about 2 min, prints timings
```

`LUMI_URL` is the address the apps use to reach the server (needed for pairing links). `LUMI_DB` is the SQLite file, default `server/lumi.sqlite`. `admin:create` and `admin:pair` print the user's locale and the database's absolute path, because run in another folder `admin:create` silently creates a new database; `admin:pair` and `admin:locale` refuse a missing one. `LUMI_LOCALE` is the locale of new users from `admin:create` and `POST /api/users` when none is given, default `de-DE`; `de-CH` writes Swiss Standard German ([api.md](api.md#http)). An invalid value stops the server and the command. `LUMI_LLM_URL` is the OpenAI-compatible model server, default `http://127.0.0.1:8081/v1`. `LUMI_LLM_MODEL` is the model name it serves; the server refuses to start without it. `LUMI_EMBED_URL` is the OpenAI-compatible embedding server, default `http://127.0.0.1:8082/v1`, and `LUMI_EMBED_MODEL` its model name, also required. `bun run eval:memory` measures memory search against that server with the invented set in `server/eval/memories.json`; it is not part of `./verify`. `LUMI_AUTO_FAMILY=1` turns on automatic family saves; the owner turns it on only after `bun run eval:judge` passed with the current model and prompt (see [memory.md](memory.md#family-or-private)).

`LUMI_SEARXNG_URL` (the local value is `http://127.0.0.1:8888`) and `LUMI_BRAVE_KEY` turn on web search: each one that is set enables its provider, and with neither there is no `web_search` tool. `bun run eval:websearch` checks with the real model, against a fake provider, that queries carry no private facts the user did not say (`server/eval/websearch.json`); it is not part of `./verify`.

`LUMI_VOICE_URL` is the voice worker's socket, default `ws://127.0.0.1:8090`. The server starts without it; only voice sessions then fail with `voice_unavailable`.

The voice worker loads and warms every model before it listens, from the Hugging Face cache (`HF_HUB_OFFLINE=1` makes a missing model an error instead of a download). `LUMI_VOICE_PORT` is its port, default 8090. `LUMI_STT_MODEL` is the recogniser, default `mlx-community/parakeet-tdt-0.6b-v3`. `LUMI_TTS_GERMAN` is the German Pocket TTS model, `german` (default) or `german_24l`. It logs one line per turn and per spoken segment with durations only, never audio or text. The model tests make their audio with Pocket TTS at test time, so no recording is stored; run them alone, they need the GPU.

CI runs on Linux, so nothing in `./verify` may need MLX or a model. The model packages are installed only on macOS.

## Host

Mac mini M5 Pro, 64 GB, macOS 27.2.1, Xcode 27.3 with the iOS 27.3 simulator. Checked 2026-12-17.

| Tool | State | Install |
|---|---|---|
| XcodeGen, `gh`, Tailscale app | Installed | |
| Bun | Installed | `brew install oven-sh/bun/bun`, only for `bun install`. For everything else use the pinned `server/node_modules/.bin/bun` |
| uv | Installed | `brew install uv` |
| Container runtime with Compose | Installed: Colima | `brew install colima docker docker-compose`, then `colima start --cpu 2 --memory 2 --disk 10` once and `brew services start colima` so it starts at login. No admin password needed |
| macOS 27.3 | Update needed only for the later Mac app | System Settings |

The pinned Bun is a canary, because stable 1.4.5 has no `bun lint`. Update it on purpose, never automatically. Run the server from source, not as an AOT build: AOT is experimental and was no faster here.

Let uv manage Python. The system has 3.15, which ML packages may not support yet. Pin 3.13.

The `tailscale` command is not on PATH. Use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

Model downloads for M0 need roughly 25 GB. The planned repos are not gated. The voice-cloning weights at `kyutai/pocket-tts` are gated and need a Hugging Face login. Lumi uses `kyutai/pocket-tts-without-voice-cloning`, which is open.

## SearXNG

Web search can use a SearXNG in a container, from `deploy/searxng/compose.yaml`. It listens on `127.0.0.1:8888` only. The secret key never goes into a tracked file:

```sh
cd deploy/searxng
echo "SEARXNG_SECRET=$(openssl rand -hex 32)" > .env    # untracked
docker compose up -d                                     # comes back by itself after a restart
curl 'http://127.0.0.1:8888/search?q=test&format=json'   # must answer with JSON, not 403
```

Then set `LUMI_SEARXNG_URL=http://127.0.0.1:8888` in `server/.env` and restart the server.

Compose is a plugin of the Docker CLI. With Homebrew's `docker-compose`, add `"cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]` to `~/.docker/config.json`. Measured on the host on 2026-12-18: the container uses about 100 MB, and Colima's virtual machine about 2.4 GB of host memory with its 2 GB setting.

## Run as a service

Before `install.sh`, these must exist: `server/.env` with the model names, `bun install` done in `server/`, `uv sync` done in `voice-worker/`, the voice models in the Hugging Face cache, and the mlx-serve release folder at a lasting place with its `lib/` folder beside the binary, plus both model folders.

```sh
cd deploy/launchd
cp lumi.env.example lumi.env       # untracked: set MLX_SERVE, LLM_MODEL, EMBED_MODEL
./install.sh                       # writes ~/Library/LaunchAgents/lumi.*.plist and loads them; run again to replace
launchctl print gui/$(id -u)/lumi.server        # status; jobs: lumi.llm, lumi.embed, lumi.voice, lumi.server, lumi.logs
launchctl kickstart -k gui/$(id -u)/lumi.llm    # restart one
./uninstall.sh
./test.sh                          # checks the files without launchd (also part of ./verify)
```

Logs are in `~/Library/Logs/lumi/<job>.log`; `lumi.logs` runs daily at 04:00 and moves each log over 20 MB to `<job>.log.1`. All jobs bind 127.0.0.1. A run script with a missing binary or model folder prints one error line and exits 1; it never downloads. Jobs start in any order: the server does not wait for the model servers and reports a missing one per request. They start when the user logs in, so for a restart without help the Mac needs automatic login (System Settings, Users & Groups). macOS lists the jobs under System Settings › General › Login Items & Extensions; turning them off there stops them. `uninstall.sh` leaves the logs in `~/Library/Logs/lumi`. The model servers run with `--log-file off --log-level warn` because their default log holds prompts and memories. Tailscale Serve stays as under Network.

To let the server restart a hanging model server, set `LUMI_LLM_JOB=lumi.llm`, `LUMI_EMBED_JOB=lumi.embed` and `LUMI_VOICE_JOB=lumi.voice` in `server/.env`. Without a label a hang is only logged and `GET /api/health` answers 503.

## Network

Tailscale is running and HTTPS certificates are enabled for the tailnet.

```sh
tailscale serve --bg 3000     # https://<host>.<tailnet>.ts.net → 127.0.0.1:3000
```

Use the HTTPS name everywhere, including at home. Browsers only allow microphone access on HTTPS or localhost, and iOS needs no transport-security exception.

### Caddy later

The app stores a base URL, so moving means changing that URL.

```
lumi.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

[Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) handles WebSockets and flushes `text/event-stream` immediately. It closes WebSockets when its config reloads, so the app must reconnect. If Caddy runs on another machine, the server needs a non-loopback bind address. Before exposing Lumi to the internet, add rate limits for pairing and failed tokens.

## Accounts and secrets

Secrets live in `server/.env`, which is never committed.

| Secret | Needed from | Notes |
|---|---|---|
| Apple Developer account | M2 | Available. Signing identities are installed |
| APNs key (`.p8`), key ID, team ID | M3 | Create under Certificates, Identifiers & Profiles |
| Brave Search API key | M1 | Paid credits, see [tools.md](tools.md#web-search) |

GitHub Actions secrets for TestFlight, from M2. GitHub never shows stored values, so they cannot be copied from `slk` and must be added again:

`ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY_BASE64`, `APPLE_DIST_CERT_P12_BASE64`, `APPLE_DIST_CERT_PASSWORD`, `APPLE_TEAM_ID`

The App Store Connect key, certificate and team ID are the same as for `slk`. The provisioning profiles are new, and the workflow downloads them with the App Store Connect key. The App Store profile `Lumi App Store` for `sh.hypr.lumi.ios` was made through the App Store Connect API with the distribution certificate, after enabling Push Notifications on the bundle ID. A profile ends with its certificate, so both expire on 2027-12-16: renew the certificate, update `APPLE_DIST_CERT_P12_BASE64` and `APPLE_DIST_CERT_PASSWORD`, and make the profile again under the same name.

## Backups

Back up SQLite with `VACUUM INTO`, not by copying the file while the server runs. Backups contain private data, so keep them encrypted.
