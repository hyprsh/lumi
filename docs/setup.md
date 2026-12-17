# Setup

## Host

Mac mini M5 Pro, 64 GB, macOS 27.2.1, Xcode 27.3 with the iOS 27.3 simulator. Checked 2026-12-17.

| Tool | State | Install |
|---|---|---|
| XcodeGen, `gh`, Tailscale app | Installed | |
| Bun | **Missing** from PATH | `brew install oven-sh/bun/bun`, only for the first `bun install`. Then use the pinned `./node_modules/.bin/bun` |
| uv | **Missing** | `brew install uv` |
| Docker | **Missing**, needed for SearXNG | Installed with the web search issue |
| macOS 27.3 | **Update needed** before running the Mac app here | System Settings |

The pinned Bun is a canary, because stable 1.4.5 has no `bun lint`. Update it on purpose, never automatically. Run the server from source, not as an AOT build: AOT is experimental and was no faster here.

Let uv manage Python. The system has 3.15, which ML packages may not support yet. Pin 3.13.

The `tailscale` command is not on PATH. Use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

Model downloads for M0 need roughly 25 GB. The planned repos are not gated. The voice-cloning weights at `kyutai/pocket-tts` are gated and need a Hugging Face login. Lumi uses `kyutai/pocket-tts-without-voice-cloning`, which is open.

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
| Brave Search API key | M1 | From the existing account, see [tools.md](tools.md#web-search) |

GitHub Actions secrets for TestFlight, from M2. GitHub never shows stored values, so they cannot be copied from `slk` and must be added again:

`ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY_BASE64`, `APPLE_DIST_CERT_P12_BASE64`, `APPLE_DIST_CERT_PASSWORD`, `APPLE_TEAM_ID`

The App Store Connect key, certificate and team ID are the same as for `slk`. The provisioning profiles are new, and the workflow can download them with the App Store Connect key.

## Backups

Back up SQLite with `VACUUM INTO`, not by copying the file while the server runs. Backups contain private data, so keep them encrypted.
