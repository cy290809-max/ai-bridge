# ai-bridge

**English** · [中文](README.zh-CN.md)

Wire the AI CLIs already installed on your machine into one pipeline: **let them debate each other, point out each other's mistakes, or have one do the work while the other reviews it — looping until both sides agree.**

No copy-pasting between chat windows, no babysitting three apps side by side.

![Dark UI](docs/screenshot-en.png)

<sub>Left: pick a mode, pick who joins, write the question. Right: live log / full transcript / verdict & artifacts / raw messages.</sub>

## Two modes

**Debate**

Two AIs answer the same question independently, then from round two on they read each other's previous answer, find flaws, and revise — until *both* mark `AGREE`. A third AI (or either participant) then merges the two answers into one conclusion. If they never agree, the bridge does not pretend they did: the conclusion gets an explicit "what they still disagree on" section.

**Review (work + audit)**

One writes, the other reviews. The reviewer only answers `裁决：PASS` / `裁决：CHANGES` plus the issues that must be fixed; a `CHANGES` verdict sends the work back for a rewrite until it passes or the loop budget is spent. The output is a **real file** on disk (written into `--workdir`), not a chat log.

```
$ node src/cli.mjs review --task "Write a dependency-free Node script tools/net-alive.mjs that probes a list of URLs and prints latency + status code" --writer claude --reviewer codex --loops 3
[round 1 · Claude writes] 51.0s  › wrote net-alive.mjs (2394 chars)
[round 1 · ChatGPT (Codex) reviews] 105.8s
  ✅ review passed (round 1)
```

## How it works

No private app protocols — it only calls the CLIs each client **already ships**:

| Channel | Invocation | Notes |
| --- | --- | --- |
| `claude` | `claude -p "<prompt>"` | Claude Code CLI, one-shot mode |
| `codex` | `codex exec "<prompt>"` | OpenAI Codex CLI |
| `dsh` | `dsh headless "<prompt>"` | DeepSeek Harness headless |
| `mock` | in-process | offline demo, costs nothing |

Each channel is an adapter with a four-item surface: `available()`, `ask()`, `label`, `channel`. To support another CLI, copy ~40 lines from `src/adapters/claude.mjs`.

**Why process output goes through temp files instead of pipes.** On Windows, `spawn(cmd, { stdio: 'pipe' })` fails with `EPERM` in restricted environments (the sandbox refuses named pipes), and spawning `.cmd` directly fails with `EINVAL`. So `src/util/proc.mjs` uses temp files as stdin/stdout/stderr and wraps `.cmd`/`.bat` in `cmd.exe /d /s /c "…"`. That one detail is what makes the bridge actually run on a real Windows box.

**How failures are classified.** CLI exit codes are wildly inconsistent, and model **prose** regularly contains words like "429" and "rate limit". Trusting exit codes throws away good answers; trusting keywords mislabels them as throttled. `failureKind()` uses this rule: *has text and does not look like an error envelope → it is a valid answer*. Only a real envelope (`"type":"error"`, `API Error`, `Reaches Maximum Limit`) with no text counts as `RATE_LIMIT`; empty output with a non-zero exit is `UNAVAILABLE`. Only `TIMEOUT` / `RATE_LIMIT` are retried (exponential backoff with jitter).

**What "agreed" means.** Both sides must explicitly mark `AGREE`. Text similarity (Jaccard) is recorded for diagnostics only and never gates convergence — otherwise two AIs describing the same thing at different lengths could never converge. That was learned the hard way.

## Quick start

Requirements: Node.js ≥ 20, Windows 10/11 (Linux/macOS work too — `proc.mjs` has a fallback path).

```bash
# 1. Health check: are the three channels callable?
node src/cli.mjs doctor --probe --refresh

# 2. Free of charge: watch the whole flow with fake agents
node src/cli.mjs demo

# 3. Prove the AIs really relay messages: A draws a random code,
#    B must repeat it from A's transcript only, C verifies
node src/cli.mjs verify

# 4. For real
node src/cli.mjs debate "Old 4GB laptop, no dGPU: llama.cpp or ollama for local models?"
node src/cli.mjs review --task "Write a clock script" --writer claude --reviewer codex

# 5. Open the panel (same page for browser and desktop app)
node src/cli.mjs ui
```

## Models

Three layers, in order of precedence:

1. **What each app already uses.** With nothing configured the bridge passes no model name at all: Claude Code uses whatever `claude` is logged in with, Codex uses whatever `~/.codex/config.toml` says, DSH uses its own default. Leave it alone and that is what runs.
2. **`model` in `bridge.config.json`.** Set it per channel to pin a model for every run.
3. **Per-run override.** `--model claude=<name>,codex=<name>` on the CLI, or the dropdowns in the panel. `auto` means "do not name one", i.e. fall back to layer 1.

```bash
node src/cli.mjs debate "is a monorepo worth it for a 3-person team?" --model claude=auto,codex=auto
node src/cli.mjs review --task "write a port scanner" --model reviewer=some-model-name
```

The panel shows three dropdowns (two in writer/review mode): *use config*, *auto*, the models your endpoint actually advertises, and *custom…* when it advertises nothing. The **same** button copies one pick to the other channels - useful when all three point at one relay.

**The three apps do not sync models with each other**, and the bridge cannot make them: they are separate processes with separate config files and separate providers, and a Claude model name means nothing to Codex. What is synced is the run: the bridge decides which model each channel uses for this run, passes it explicitly on the command line, and records it in the transcript. Wanting all three on one model is a bridge-level choice (the same button, or one `model` value in config), not an app-level one.

`doctor` prints both sides - what you configured, what the endpoint advertises - so a stale name is visible instead of silently ignored.
## Configuration

The first `doctor` run auto-detects where the clients live and writes `bridge.config.json` (git-ignored):

```jsonc
{
  "claude": { "exe": "...\\claude.exe", "model": "auto", "baseUrl": "https://your-endpoint.example/anthropic", "token": "sk-..." },
  "codex":  { "exe": "...\\codex.exe",  "model": "auto", "baseUrl": "https://your-endpoint.example/v1", "token": "..." },
  "dsh":    { "cmd": "...\\dsh.cmd" },
  "defaults": { "debateRounds": 4, "reviewLoops": 3 }
}
```

Whatever `baseUrl` points at is the model that channel uses. It can be any OpenAI/Anthropic-compatible relay on your machine, or a cloud endpoint — the bridge is vendor-neutral. **If you want three genuinely different models, they must point at three different backends.** If your three clients happen to share one relay (common with free tiers), "three AIs debating" is really one model talking to itself, and `doctor` says so explicitly:

```
【可用模型】
  claude  endpoint advertises no model list; using the one from config
  codex   ⚠ configured some-model, endpoint offers: other-model
  ⚠ 几条通道指向同一个中转/同一个模型——这样"三个 AI 讨论"其实是同一个模型在自言自语。
```

The `dsh` channel runs with its own `DSH_HOME` (`.dsh-home/`) and an overlay patch, so it never touches your `~/.dsh`.

## Desktop app

`desktop/` is a WinForms + WebView2 shell: double-click, it starts the service and opens a window with no address bar and no tabs.

**Don't want to build it?** Grab `ai-bridge-desktop-*.zip` from [Releases](https://github.com/cy290809-max/ai-bridge/releases/latest) (~280KB, prebuilt `ai-bridge.exe` plus the WebView2 runtime DLLs) and unzip it into the source folder. It is only the shell — the backend still has to be running per *Quick start* above.

Build it yourself:

```powershell
# Fetch the WebView2 DLLs from NuGet + compile with the csc that ships with Windows
powershell -ExecutionPolicy Bypass -File desktop/build.ps1
```

> Why not Edge's `--app=` mode: when launched from a non-browser process the renderer often never starts (blank window, title stuck on the URL). `--disable-gpu-sandbox` fixes it but triggers an "unsupported command-line flag" warning bar. WebView2 is the same engine with its own runtime and none of those problems.

UI details: frosted-glass panels, aurora background with a particle layer that flickers and dodges the cursor, per-channel health lights, history search and filtering, question templates, `Ctrl+Enter` to run / `Esc` to stop, copy·download·open-folder on the result, and the panel reattaches to a run that is still in flight if you close and reopen the window. The UI has a **中 / EN** switch in the header (persisted, also `?lang=en`); the built-in prompts and CLI messages are Chinese, so models answer in Chinese by default.

![Light UI](docs/screenshot-en-light.png)

## Layout

```
src/cli.mjs              entry point: doctor / debate / review / verify / chat / demo / ui
src/config.mjs           detect the three clients + read/write bridge.config.json
src/adapters/*.mjs       one adapter per channel
src/flows/*.mjs          the two collaboration flows (prompts, verdict parsing, convergence)
src/util/proc.mjs        subprocess execution (temp files as stdio) + failure classes + retry
src/server.mjs           dependency-free HTTP + SSE panel backend
src/ui.html              panel front end (single file, no build step)
desktop/App.cs           WebView2 desktop shell
runs/<timestamp>/        transcript.md / result.md / messages.jsonl per run
```

## Known limitations

- One-shot `-p` / `exec` / `headless` calls only — no persistent sessions. Context is re-sent every round, so prompts must carry their own background.
- DSH headless has a 25–45s cold start (it boots the whole harness). Great as a merger/judge, bad inside the debate loop.
- Upstream throttling is normal. The bridge backs off and retries, but a real 3-round debate taking 3–6 minutes is expected.
- The desktop shell is only tested on Windows. On Linux/macOS use `node src/cli.mjs ui` with a browser.

## Network note (mainland China)

`github.com` sometimes resolves to an unreachable IP there. If `git clone` hangs, pin a reachable address (use whichever pings for you):

```bash
git -c http.curloptResolve=github.com:443:140.82.113.3 clone https://github.com/cy290809-max/ai-bridge.git
```

The same flag works for `push`. To make it permanent: `git config http.curloptResolve github.com:443:140.82.113.3`.

## License

MIT — see [LICENSE](LICENSE).
