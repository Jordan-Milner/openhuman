# OpenHuman — Local-Only Setup

Single source of truth for running OpenHuman on this Mac (Apple Silicon, macOS 26.4)
with **zero external network calls** — no telemetry, no tinyhumans backend, no cloud LLM.
Captured 2026-05-14. Self-contained: every file we touched, every command we ran.

---

## 0. Result

- Repo cloned at `~/openHuman` from `https://github.com/tinyhumansai/openhuman`
- Desktop app builds and runs (Tauri + CEF + 867-crate Rust workspace)
- All traffic to `*.tinyhumans.ai` refused at loopback (verified in logs)
- Inference handled by local OMLX server on `127.0.0.1:8000`
- Embeddings + background loops via local Ollama on `127.0.0.1:11434`
- iMessage channel configured for `+19196372325` (pending Full Disk Access)

---

## 1. System tooling installed

```
brew install pnpm cmake ninja
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain none --profile minimal
export PATH="$HOME/.cargo/bin:$PATH"
rustup toolchain install 1.93.0 --profile minimal -c rustfmt,clippy
rustup target add x86_64-apple-darwin
```

Notes:
- `rust-toolchain.toml` pins 1.93.0 (matrix-sdk recursion bug on 1.94+).
- Homebrew's `/opt/homebrew/bin/rustc` (1.95) shadows rustup. Every cargo command needs `PATH="$HOME/.cargo/bin:$PATH"` first.
- x86_64 target is needed because the CEF helper compiles universal.

## 2. Repo bootstrap

```
cd ~/openHuman
git submodule update --init --recursive
pnpm install
```

Submodules: `app/src-tauri/vendor/tauri-cef` (~24 MB) and `tauri-plugin-notification`.

## 3. Vendored cargo-tauri CLI

The stock `cargo-tauri` doesn't bundle CEF. Install the vendored fork:

```
export PATH="$HOME/.cargo/bin:$PATH"
cargo install --locked --path app/src-tauri/vendor/tauri-cef/crates/tauri-cli
```

First build also auto-runs from `pnpm tauri:ensure` inside `dev:app`.

## 4. Repo edits

### `app/package.json` — codesign identity → ad-hoc

Replace the hardcoded `OpenHuman Dev Signer` (no such cert on this machine) with `-`:

```diff
-"dev:app": "... APPLE_SIGNING_IDENTITY='OpenHuman Dev Signer' cargo tauri dev",
+"dev:app": "... APPLE_SIGNING_IDENTITY='-' cargo tauri dev",
```

## 5. Config files

### `~/openHuman/.env` (loaded by Rust core via `scripts/load-dotenv.sh`)

```
BACKEND_URL=http://127.0.0.1:18473
OPENHUMAN_ANALYTICS_ENABLED=false
OPENHUMAN_CORE_SENTRY_DSN=
VITE_SENTRY_DSN=
VITE_GA_MEASUREMENT_ID=
SKILLS_REGISTRY_URL=
```

### `~/openHuman/app/.env.local` (Vite frontend)

```
VITE_OPENHUMAN_CORE_RPC_URL=http://127.0.0.1:7788/rpc
VITE_BACKEND_URL=http://127.0.0.1:18473
```

### `~/.openhuman/users/<user-id>/config.toml`

Key bits (full file lives in user data; this captures what we set):

```toml
api_key = "<OMLX bearer token>"
inference_url = "http://127.0.0.1:8000/v1"
default_model = "reasoning-v1"

[observability]
analytics_enabled = false

[[model_routes]]
hint = "reasoning"
model = "gpt-oss-20b-MXFP4-Q8"

[[model_routes]]
hint = "agentic"
model = "Qwen3.6-35B-A3B-4bit"

[[model_routes]]
hint = "coding"
model = "Qwen3.6-35B-A3B-8bit"

[[model_routes]]
hint = "summarization"
model = "Hermes-3-Llama-3.1-8B-4bit"

[channels_config.imessage]
allowed_contacts = ["+19196372325"]

[local_ai]
runtime_enabled = true
opt_in_confirmed = true

[local_ai.usage]
embeddings = true
heartbeat = true
learning_reflection = true
subconscious = true
```

**Stale and worth fixing:** `[memory]` block still has
`embedding_provider = "cloud"` and `embedding_model = "embedding-v1"` — those
hit the blocked backend. Change to `embedding_provider = "local"` and
`embedding_model = "bge-m3"` for working memory embeddings.

## 6. Network egress block

Appended to `/etc/hosts` (needs sudo):

```
127.0.0.1 api.tinyhumans.ai
127.0.0.1 staging-api.tinyhumans.ai
127.0.0.1 tinyhumans.ai
127.0.0.1 www.tinyhumans.ai
::1 api.tinyhumans.ai
::1 staging-api.tinyhumans.ai
::1 tinyhumans.ai
::1 www.tinyhumans.ai
```

Both IPv4 and IPv6 — without the `::1` entries, curl/the app fall through to
the real Cloudflare IPv6 records. Flush DNS after editing:

```
sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder
```

Verification (expect `Connection refused`):

```
curl -sv -m 3 https://api.tinyhumans.ai
```

## 7. Port map

| Service | Address | Source |
|---|---|---|
| Vite (UI) | 127.0.0.1:1420 | Spawned by `cargo tauri dev` |
| Rust core RPC | 127.0.0.1:7788 | Embedded in OpenHuman.app |
| Mock backend | 127.0.0.1:18473 | `node scripts/mock-api-server.mjs` |
| OMLX inference | 127.0.0.1:8000 | Already running; OpenAI-compatible `/v1` |
| Ollama | 127.0.0.1:11434 | Embeddings, heartbeat, reflection, subconscious |

## 8. Daily startup

Two terminals:

```
# Terminal A — mock backend (auth/integrations stubs)
cd ~/openHuman && pnpm mock:api

# Terminal B — desktop app (vite + tauri + rust core)
cd ~/openHuman && PATH="$HOME/.cargo/bin:$PATH" pnpm dev:app
```

If a previous instance is holding the CEF cache lock:

```
pkill -f "OpenHuman.app/Contents"; pkill -f "openhuman-core"
```

Do **not** double-click `OpenHuman.app` from Finder — the dev bundle needs the
Vite dev server on :1420 and errors with `Failed to request http://localhost:1420/`.
For a Finder-launchable bundle, run `pnpm macos:build:debug` instead (slower, ~5–10 min).

## 9. iMessage channel

Code at `src/openhuman/channels/providers/imessage.rs` — polls
`~/Library/Messages/chat.db` every 3 s, sends via `osascript`. Config already
applied (section 5).

Manual steps remaining:

1. **Full Disk Access**: System Settings → Privacy & Security → Full Disk
   Access → `+` → paste this path with **Cmd+Shift+G**:
   `~/openHuman/app/src-tauri/target/debug/bundle/macos/OpenHuman.app`
   → enable toggle.
2. **Automation for Messages**: prompted on first send. Allow.
3. Restart the app (`pkill` + relaunch from section 8).

Test by iMessaging your own number from another device; agent should respond
within ~3 s.

Caveats: 3 s polling latency, group chats unreliable, attachments ignored.

## 10. Known caveats / leaks

- **Chat-only LLM.** Voice (STT/TTS), web search, integrations, and auth still
  target the tinyhumans backend by design — they refuse cleanly at loopback,
  but those features are non-functional.
- **WebSocket noise.** The Rust core retries `ws://127.0.0.1:18473/socket.io/`
  every 30 s; the mock backend only speaks HTTP. Harmless log spam.
- **Memory embeddings degraded** until `memory.embedding_provider` flips to
  `local` (see section 5).
- **Mock backend is stubs**, not a real implementation. Anything that needs
  semantic backend behavior degrades but doesn't crash.
- **No app auto-update.** That path also routes through the blocked backend.

## 11. Restart-from-zero cheat sheet

If something breaks badly and you want to reset:

```
# 1. Kill everything
pkill -f "OpenHuman.app/Contents"; pkill -f "openhuman-core"
lsof -ti:1420 -ti:18473 | xargs -r kill

# 2. Nuke per-user state (CAREFUL: wipes chats, memory tree, CEF cache)
# rm -rf ~/.openhuman

# 3. Rebuild from scratch
cd ~/openHuman
rm -rf app/src-tauri/target  # full Rust rebuild
PATH="$HOME/.cargo/bin:$PATH" pnpm dev:app
```
