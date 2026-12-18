# Cellar roadmap

Source of truth for milestone goals. The original Milestone 1 plan is at
`C:\Users\w11\.claude\plans\cellar-cellar-is-an-glowing-jellyfish.md`.

| Milestone | Scope | Status |
| --- | --- | --- |
| **M1 Foundation** | App shell, Chat, Projects, Artifacts, incognito, Model Hub, all backends | ✅ Done 2026-09-13 |
| **M2 Cowork** | Local agent that works inside a folder you choose | ✅ Done 2026-09-13 |
| **M3 Code** | Coding agent for repositories | ✅ Done 2026-09-14 |
| **M4 Customize, Scheduled, Voice** | Skills, MCP connectors, plugins, scheduled tasks, dictation, embeddings RAG | ✅ Done 2026-09-15 |
| **M5 Design** | Canvas for mockups and slides, better-designed documents | ✅ Done 2026-09-15 |
| **M6 Math** | Study boards: exact calculator, worked steps, figures, graphs, practice tests, whiteboard | ✅ Done 2026-09-16 |
| **M7 Inline capabilities** | Inline visualizations (sandboxed HTML rendered live in chat) and inline images ([[image: query]] via DuckDuckGo search) | ✅ Done 2026-09-16 |
| **M8 Tier 3 wishlist** | Built-in Chromium browser, `call(module, task)` delegation, self-scheduling reminders, streaming dictation + spoken replies | ✅ Done 2026-09-17 |
| **M8.1 Undo, git and memory** | Undo for Cowork file changes; push, pull requests and merge-conflict resolution in Code; `/update-memory` | ✅ Done 2026-09-17 |
| **M8.2 Playground** | Two models answering the same prompt side by side, one after the other, with per-model follow-ups | ✅ Done 2026-09-18 |
| **M9 Study** | A PDF (textbook, worksheet) beside a tutor: pick what the model reads, write and draw on the pages, the tutor checks, marks and fills in answers | ✅ Done 2026-09-23 (v8.0.0) |
| **M10 Computer use** | The model sees the Windows desktop and works the mouse and keyboard in the user's own apps, with numbered controls for small models, an on-screen bar, and approvals for anything that sends, buys or deletes | ✅ Built 2026-09-23 (released in 15.0.0) |
| **M11 Image** | Generate and edit pictures locally with Qwen Image 2.1: references on the left, a canvas you can mark up in the middle, settings on the right; Design, Chat and Cowork can make and edit images too | ✅ Built 2026-09-25 (released in 15.0.0) |
| **M12 Benchmark** | Measure the models on this computer: reasoning, tool use, long agent tasks, making things, finding bugs in Cellar's own code, following instructions, and speed; a leaderboard, run details with every transcript, and a local judge model for open-ended work | ✅ Built 2026-09-25 (released in 15.0.0) |
| **M13 Voice anywhere** | Talk into any app, VoiceOS-style but local: hold Ctrl+Win to dictate (cleaned up, pasted at the cursor), Alt+Win to ask about the screen or what the mouse is on (or rewrite the selection), Ctrl+Alt+Win to have it done with computer use; a bar at the bottom of the screen, your own instructions, local history | ✅ Built 2026-10-11 (released in 15.0.0) |
| **M14 Local API server** | Other apps on this computer see Cellar's models as an Ollama (`:11434`) and an LM Studio (`:1234`), with OpenAI routes too | ✅ Built 2026-11-04 (released in 15.0.0) |
| **M15 Train** | Optional, set up on request: LoRA fine-tuning of small models (up to ~8B) on this GPU from your own data or chats; adapters load on top of the GGUFs you already have, compared in Playground and Benchmark | ✅ Steps 1–4 built 2026-11-12 (released in 15.0.0) |

Product goal throughout: behave almost 1:1 like Claude Desktop (Chat / Cowork / Code), but every model runs locally — built-in llama.cpp, Ollama, LM Studio, Unsloth Studio, or any OpenAI-compatible server — with LM Studio-grade control over how models load. Cellar keeps its own logo; no Anthropic branding.

---

## M1 Foundation — delivered

Shell, chat (streaming, thinking, branches, attachments, stats), incognito, projects with knowledge, artifacts panel, Discover with fit badges and resumable downloads, LM Studio-style load settings, runtime installer, connections, settings, Windows installer. Tests: `npm test` (unit), `npm run test:e2e` (Playwright + mock server).

Verified on the dev machine (RTX 5060 8 GB):
- **Ollama:** qwen3:0.6b at ~290 tok/s.
- **Vulkan build:** gemma-4-E2B at ~108 tok/s.
- **CUDA 13 build:** Qwen3.6-35B-A3B with `--cpu-moe` at ~26 tok/s.
- **Downloads:** pause/resume, checksum verification and the Ollama pull all work.

### Known gaps and follow-ups from M1
- **LM Studio** connector is not live-tested (LM Studio wasn't installed). **Unsloth Studio** chat is not tested with a real API key; only the 401 "unauthorized" state was verified.
- **Project knowledge** uses SQLite FTS5 (BM25) only, with no embeddings yet (M4).
- **React artifacts** can import only `react`, `react-dom` and `lucide-react` (no recharts or shadcn yet).
- **Mic button** is a disabled placeholder (M4).
- **Placeholders:** Scheduled, Customize, Code and Design pages are "coming soon" screens.
- **Release:** auto-update via `electron-updater` + GitHub Releases (background check, download, "restart to update"); still no code signing — see TODOs in `electron-builder.yml` and `src/main/services/updater.ts`.

---

## M2 Cowork — delivered

Cowork mode on the home screen starts a task: pick a folder (or a project's instructions), or skip and Cellar makes a task folder. The agent plans, works through tool calls, asks before changes, and reports back. Tasks live under "Chats and tasks" with a live status marker (working / needs approval / failed).

- **Agent loop** (`src/main/agent/runner.ts`): one assistant message per turn holding ordered parts (text, thinking, tool steps, compaction), streamed to the UI and saved after every step.
  - Native tool calling on llama.cpp (`--jinja`, `parallel_tool_calls`), Ollama (`tools`, whole calls with ids) and OpenAI-compatible servers; a `<tool_call>` JSON text protocol (with stop sequences) for models without native tools, also used to rescue calls a server left in the text.
  - Tolerant argument handling: loose JSON repair, name aliases (`ReadFile`, `functions.read_file`), argument aliases, zod validation with readable errors fed back to the model.
  - Step limit (default 40, then "Paused… reply continue"), loop detection (4 identical calls stop the task; the counter resets after any change), empty-reply nudge, cancel everywhere (model stream, approvals, running commands).
  - Context: tool output sized to ~30% of the window; older results trimmed first, then earlier work is summarized into a `compaction` part placed in front of the latest request; a clear error when even that cannot fit.
  - Auto-compact (Settings → Models → Context window, on by default, 80% of the window): earlier work is summarized at the threshold instead of only once a request would not fit. The token estimate (`chars / 3.6`) is corrected from the prompt size each round reports, and a "request exceeds the context size" refusal from the server compacts and re-sends the request (up to twice) instead of failing the turn. Plain chats summarize the previous turns before the request rather than cutting turns out of the middle. A failed early summary is skipped while the request still fits.
- **Tools** (`src/main/agent/tools/`): `list_dir`, `read_file` (text plus PDF/DOCX/PPTX/XLSX extraction, paged), `write_file`, `edit_file` (exact unique match, CRLF-aware), `glob`, `grep`, `todo_write`, `run_command` (Windows PowerShell, UTF-8 output, timeout, process-tree kill), `web_search` (DuckDuckGo HTML with Brave fallback, or SearXNG JSON; retried with 1s/2s/4s backoff and a longer wait on HTTP 429, results cached per query for 1h, each result tagged with its source engine), `web_fetch` (readable text + links, PDFs), `create_docx` (Markdown → Word via `docx`), `create_xlsx` (`exceljs`, header row + formulas), `create_pptx` (`pptxgenjs`, title/bullets/notes), `create_pdf` (Markdown → HTML → Chromium `printToPDF` in an offline, script-free window).
- **Containment:** `Workspace.resolve` refuses paths outside the folder, including `..`, other drives, UNC/device paths, drive-relative paths, alternate data streams, reserved device names and junctions/symlinks that lead elsewhere. Plan mode removes edit and command tools. Commands always ask unless "Always allow commands" was chosen for that task. `web_fetch` asks for URLs that did not come from the user or a search result (blocks data exfiltration through crafted URLs) and refuses local/private addresses; redirects are re-checked. The Files panel only reveals, never runs, executables and scripts. Switching one task's mode never changes the default for new tasks.
- **Permissions:** Ask / Auto-accept edits / Plan only, chosen on the home composer (default for new tasks) and per task. Inline approval cards show the file content, a line diff for edits, the command or the URL, with Allow, Allow-all (edits / commands / that site) and Deny with an optional note for the model.
- **Task view** (`/task/:id`): transcript with grouped, expandable steps (arguments, diffs, output, "show full output"), thinking blocks, approval cards, compaction note; side panel with Progress (todo list), working folder, Files (open / show in folder / save a copy) and Sources; "Plan ready" banner that switches mode and carries the plan out.
- **Background work:** tasks keep running while you switch pages; a toast (in-app) or a desktop notification (window in the background) says when a task finishes, fails or needs approval, and opens it on click.
- **Model guidance:** in Cowork, tool-capable models are listed first and others are dimmed; the home screen warns about models without native tool calling, under ~3B parameters, or with less than 8K context.
- **Settings → Cowork:** default permissions, step limit, notifications, web access on/off, DuckDuckGo or SearXNG (+ URL), recent folders.
- **Data:** migration 2 adds `conversations.kind`, `conversations.task` (JSON task state) and `messages.parts`. Scratch task folders live in `~/.cellar/tasks/<date>-<id>/` (since 2026-12-01 the user can name them).

Tests: 92 unit tests (42 new: path containment incl. a real junction escape, globs, text protocol, HTML/search parsing, SSE tool-call assembly, Ollama mapping, history rebuild and compaction, every tool on a temp folder, document round-trips, PowerShell encoding/timeout, and the full agent loop with a scripted model) and 11 Playwright tests (2 new: approval flow writing into a real folder; background task with toast). Real-model runs through the UI with `scripts/cowork-smoke.mjs`:
- **Ollama qwen3.5:9b** — notes → `summary.md` + `action-items.xlsx` (53 s, 40 tok/s); web research → `fit-report.docx` with headings, lists and linked sources (46 s); plan mode produced a 4-step plan and changed nothing.
- **llama.cpp gemma-4-E2B** — same notes task (20 s, 143 tok/s); PowerShell file count + `status.pdf` with a table (18 s).
- **llama.cpp Qwen3.6-35B-A3B** (`--cpu-moe`, 32K, q8_0 KV) — kept a plan, built a 5-slide `deck.pptx` with speaker notes, edited `notes/ideas.txt`, re-read it to verify (89 s including load, 32 tok/s).

### Known gaps and follow-ups from M2
- **Text protocol** is covered by unit tests but not by a real model: every model on the dev machine supports native tool calling.
- **Undo** for agent file changes was added in M8.1 (Changes section in the task panel); `run_command` output is still shown when the command ends, not streamed.
- **Office documents** are generated with fixed, clean styling; no templates, images in slides, or charts yet. Legacy `.doc/.xls/.ppt` cannot be read.
- **Tasks cannot be incognito**, and retry/edit branching is not offered in the task view (follow-ups steer instead).
- **Scratch task folders** are kept when a task is deleted, so outputs are never lost silently.
- **Windows desktop notifications** need the installed app (Start-menu shortcut with the app ID); in development the in-app toast covers it.
- **Search:** DuckDuckGo's HTML endpoint can rate-limit bursts (one retry is built in); SearXNG is the robust option.
- **Dependencies:** `npm audit` flags `image-size` (via `pptxgenjs`, only reachable when adding images to slides, which Cellar does not do) and `uuid` (via `exceljs`, only with caller-supplied buffers); `extract-zip` (M1) is used only for official llama.cpp releases.

---

## M3 Code — delivered

The Code switch in the title bar opens a coding agent for repositories. It shares the M2 agent loop: conversations of kind `code` with `task.code` (repository, branch, worktree, base commit, mode).

- **Sessions** (`src/main/code/session.ts`, `git.ts`)
  - Pick a repository (recent list or folder picker) and a base branch.
  - By default each session gets its own git worktree in `~/.cellar/worktrees/<repo>-<id>` on a `cellar/<slug>-<id>` branch, so the checkout stays untouched. Ignored files listed in `.worktreeinclude` (such as `.env`) are copied in.
  - Without a worktree, the agent works in the checkout. Outside git, the original of every file the agent changes is saved (`snapshots.ts`) for diffs and undo.
  - The Code sidebar groups sessions by repository, with filters for active or starred sessions and for one repository. Deleting a session can also remove its worktree and branch, with a warning when there are uncommitted changes or commits.
- **Modes:** Ask (read-only answers), Plan (read-only plan with a "Start coding" banner), Code with approvals, and Code with auto-accepted edits. Change modes from the composer menu or with Shift+Tab; the change applies from the next model step.
- **Tools:** list/read/write/edit files, glob, grep, todo, PowerShell commands (PowerShell 7 when installed) with live output while they run, and web search/fetch when web access is on.
  - Names other agents use (`Read`, `Bash`, `str_replace`, `LS`…) are mapped to Cellar's tools.
  - A Code-specific prompt (`src/main/code/prompt.ts`) covers conventions, verifying with tests, no commits or destructive commands unless asked, and dev servers in the terminal.
- **Panes** (resizable right side panel):
  - Changes: git diff against the session's base commit (renames, untracked files, +/− counts), Monaco diff editor (split or unified), discard per file, commit, and merge into the base branch (`changes*.ts`, `ChangesPane.tsx`).
  - Files: lazy tree plus a Monaco editor with tabs, Ctrl+S save and reload on disk changes (`FilesPane.tsx`, `lib/monaco.ts`).
  - IntelliSense for TypeScript/JavaScript and Python: real language servers (`typescript-language-server` over tsserver, `pyright`), one per (language, session), spoken to over LSP/JSON-RPC on stdio (`code/lsp.ts`, `lib/lsp.ts`). Autocomplete, live diagnostics, go-to-definition and find-references; cross-file navigation opens the target file in the Files pane via `monaco.editor.registerEditorOpener`. TypeScript prefers the project's own installed `typescript` and falls back to Cellar's bundled copy.
  - Preview: localhost dev servers and HTML/SVG/image files through the `cellar-preview://<session>/<path>` scheme, with back/forward, reload, device widths, and `X-Frame-Options`/`frame-ancestors` removed only for localhost frames (`preview.ts`).
  - Terminal: node-pty shells in the working folder with xterm.js tabs, restart, clickable links (localhost links open in Preview) and scrollback replay (`terminal.ts`, `TerminalPane.tsx`).
- **View modes:** normal, verbose (every step and thought expanded) and summary (requests, one-line step summaries and final answers).
- **Side chat:** questions about the session with its transcript as context. There are no tools and nothing is added to the session (`side-chat.ts`, `SideChat.tsx`; `/btw <question>`).
- **Project memory:** `CELLAR.md` at the top of the repository (or `AGENTS.md` / `CLAUDE.md`) plus `~/.cellar/CELLAR.md`, included in every turn. `/init` has the agent write it; `/memory` opens it in the editor.
- **Settings → Code:** default mode, worktrees on/off, step limit (default 80), shell, recent repositories.

Tests: 168 unit tests and 12 Playwright tests. New unit tests cover:
- git helpers, worktrees and `.worktreeinclude`
- the Code prompt, tools per mode and tool-name aliases
- a full session in a worktree, Ask mode refusals and mode switching, snapshots, live command output
- the changes backend (git and snapshots: diffs, discard, commit, merge), preview URL and header helpers, the terminal manager, and the side-chat prompt and streaming

The new Playwright test covers a scripted bug fix in a worktree with approval, the Changes diff, a terminal in the worktree, summary view, a side chat that leaves the session untouched, and deletion with worktree and branch removal.

Real model through the UI (`scripts/code-smoke.mjs`), Ollama qwen3.5:9b: given "tests fail, fix src/math.js", it read `test.js` and `math.js`, found the off-by-one loop, edited it, ran `node test.js` (all tests passed) and summarized, at 32 tok/s. The checkout stayed untouched, and Preview rendered `index.html`.

### Known gaps and follow-ups from M3
- **Real models:** only qwen3.5:9b through Ollama was run in this milestone; llama.cpp models and larger refactors are untested with Code.
- **Commands:** `run_command` has no background mode: long-running servers belong in the Terminal tab. The agent cannot read terminal output.
- **Git:** pushing, pull requests (through `gh`) and conflict resolution arrived in M8.1. Merge still refuses and explains when the base checkout is dirty.
- **Snapshots** track only edits made through the file tools and the editor, not files changed by commands (git sessions see everything).
- **Preview:** PDFs do not render in the sandboxed preview frame (use "Open"). Non-localhost web pages open in the browser.
- **Editor:** IntelliSense now covers TypeScript/JavaScript and Python (see above); other languages Monaco can highlight still have no language server. "Go to definition" on an import specifier lands on the local import binding, not the re-exported source (tsserver's own `textDocument/definition` behavior) — same-file jumps and find-references work as expected. Peek-references previews are blank for files not already open (standalone Monaco doesn't resolve a model for them, though clicking still navigates correctly via the Files pane).
- **Packaging:** node-pty's prebuilt N-API binaries are unpacked from the asar; the installer is not code signed.

---

## M4 Customize, Scheduled, Voice — delivered

Customize (skills, connectors, plugins, commands, memory), tools in Chat, Scheduled tasks with a notification-area icon, voice dictation, semantic project search and a quick entry window. It also fixes the issues noted in `docs/Creator Ideas - important things/`: attached images now show in the conversation, Chat has web search and `/tools`, and Code sees syntax errors after it writes code.

- **Tools in Chat** (`agent/runner.ts`, `chat/orchestrator.ts`)
  - A chat whose model has native tool calling runs through the agent loop when any chat tool is on. The loop uses a throwaway task state and saves no task data. Tool steps, thinking and approvals render inline in the chat (`AgentParts.tsx`). Branching, retry, incognito and artifacts work as before.
  - Chat tools: `web_search` / `web_fetch` (on by default, toggle in the composer's tools menu), connector tools, skills, `remember` / `forget`, and `search_chats` / `read_chat`. A chat allows 16 model calls per turn. Models without native tools keep the plain chat path, which still includes saved memories.
  - Web search: DuckDuckGo falls back to Brave Search when it refuses automated requests or finds nothing. Brave is also selectable.
- **Slash commands** in every composer: `/tools` (dialog listing the tools for this chat, task or session, grouped by source, with connector permissions and notes such as "this model has no native tool calling"), `/remember <fact>`, Code's `/init`, `/memory` and `/btw`, plus custom commands (`customize/commands.ts`). Custom commands are Markdown files in `~/.cellar/commands` or in a plugin's `commands/` folder, in Claude Code format (`description`, `argument-hint`, `$ARGUMENTS`, `$1…$9`).
- **Skills** (`customize/skills.ts`): folders with a `SKILL.md` in `~/.cellar/skills` or a plugin's `skills/`.
  - Create and edit them in the app, import a folder or a `.zip` / `.skill` archive, or import from Claude Code (`~/.claude/skills`), and turn each one on or off.
  - Models see each skill's name and description, load the instructions with the `skill` tool, and read helper files with `read_skill_file`.
- **Connectors** (`connectors/manager.ts`, `store.ts`): MCP servers through `@modelcontextprotocol/sdk` 1.30.
  - Transports: stdio, Streamable HTTP (falls back to SSE) and SSE. Enabled connectors connect at startup; changed settings reconnect.
  - Tools are named `<connector>__<tool>`. Read-only tools (`readOnlyHint`) run without asking; others show an approval card with "Always allow". Each tool has an Allow / Ask / Off policy.
  - Plan, Ask and read-only modes keep only read-only connector tools. Server instructions go into the prompt.
  - Environment variables and headers are encrypted with safeStorage.
  - Import from Claude Desktop's `claude_desktop_config.json` or a pasted `mcpServers` JSON.
- **Plugins** (`customize/plugins.ts`): the Claude Code plugin layout (`.claude-plugin/plugin.json`, `skills/`, `commands/`, `.mcp.json` with `${CLAUDE_PLUGIN_ROOT}` and `${VAR:-default}`).
  - Install from a folder, a `.zip` or a git URL (a marketplace repository installs every plugin it lists).
  - Enable, disable or remove a plugin; its skills, commands and connectors follow.
- **Memory** (`customize/memory.ts`): short facts in SQLite, included in chat, task and Code prompts (newest first, 6,000-character budget).
  - Models save and delete memories only when asked; you can add, edit and delete them in Customize → Memory.
  - Incognito chats never read or write memory. Past-chat search is a separate switch.
- **Scheduled tasks** (`scheduled/scheduler.ts`, `cron.ts`, `ScheduledPage.tsx`)
  - Five-field cron schedules (croner 10) with presets (hourly, daily, weekdays, weekly, monthly) and a live preview.
  - A task runs as a chat or as a Cowork task: a chosen folder or a new one, a permission mode, and optionally commands without asking.
  - Model and project are per task. Each run gets its own titled conversation.
  - A 20-second timer fires due tasks. A run missed while Cellar was closed happens once at startup, marked as a missed run. "Run now" is also available.
  - Run history links to each run. Notifications fire when a scheduled chat finishes or a run cannot start.
  - `scheduled/os-scheduler.ts` mirrors enabled tasks into `~/.cellar/scheduled_tasks.json` and keeps one OS-level wake job (Task Scheduler / launchd / cron) pointed at the earliest one, so it relaunches Cellar — quietly, in the tray, via `--scheduled-wake` — even if the app was fully quit.
- **Background and quick entry** (`app/background.ts`)
  - A notification-area icon (Open, New chat, Quick entry, Scheduled, Quit). With "Keep running in the notification area" on, closing the window hides it.
  - The global shortcut (default Alt+Shift+Space, changeable) opens a small always-on-top window. Enter sends the message, and the conversation opens in the main window.
- **Voice dictation** (`voice/whisper.ts`, `lib/dictation.ts`)
  - The mic button records with MediaRecorder, which the renderer decodes and resamples to 16 kHz mono WAV. whisper-cli transcribes it, and the text is inserted into the composer (Esc cancels).
  - Settings → Voice installs an official ggml-org/whisper.cpp build (CPU, OpenBLAS or CUDA 12) and downloads a ggml model (Tiny to Large v3 Turbo) from Hugging Face. The language is set there too.
- **Semantic project search** (`rag/embeddings.ts`)
  - Choose an embedding model in Settings → Models. Project chunks are embedded into `project_vectors` (normalized float32 blobs, per model).
  - Embeddings come from Ollama `/api/embed`, an OpenAI-compatible `/v1/embeddings`, or llama.cpp started with `--embedding` (which does not count toward the loaded-model limit).
  - Retrieval fuses BM25 and cosine rankings (reciprocal rank fusion). Models with a known query prefix get it (nomic, e5, bge/mxbai).
  - The project page shows the index status and a Reindex button.
- **Code diagnostics** (`code/diagnostics.ts`)
  - After `write_file` / `edit_file` (Code and Cowork), a quick check runs on the changed file, and problems are appended to the tool result ("app.py:1:12 error: …").
    - Python: `compile()`, plus ruff when installed.
    - JavaScript: `node --check` via Electron's own Node.
    - TypeScript: syntax errors, using the project's own `typescript`.
    - JSON (comments allowed) and PowerShell (the parser API).
  - `get_diagnostics` checks one file, or the project with the checkers that are installed: tsc, pyright or ruff, Python syntax, `cargo check`, `go vet`.
- **Attachments:** images appear as thumbnails in the composer and in sent messages (chat, task and Code transcripts), served by a `cellar-attachment://image/<id>` scheme limited to the attachments folder. Click an image to see it full size.
- **Data:** migration 3 adds `connectors`, `memories`, `scheduled_tasks`, `scheduled_runs` and `project_vectors`. Skills, plugins, commands and whisper.cpp live under `~/.cellar/`.

Tests: 188 unit tests (20 new) and 14 Playwright tests (2 new). New unit tests cover:
- frontmatter, skills (including `.skill` import), plugin install with skills, commands and connectors, command expansion, memory
- a real stdio MCP server (`tests/fixtures/mcp-server.mjs`): tools, policies and calls
- a chat that uses a skill, a connector tool with approval and "Always allow", and `remember`
- JSON import of connectors
- diagnostics (JavaScript, JSON, Python, problems in `write_file` results, tsc/cargo output)
- cron descriptions, previews and a scheduler catch-up run
- embedding retrieval that finds a chunk by meaning, not keywords
- Brave result parsing and transcript cleanup

The new Playwright tests cover:
- a dropped image shown in the message and the lightbox, `/tools`, and adding the MCP server in Customize → Connectors, then a chat calling its tool
- creating a skill, `/remember` without a model call, a scheduled chat run from the Scheduled page, and memory and skills in the prompt

Real software (`scripts/m4-smoke.mjs`, Ollama, throwaway profile):
- **qwen3.5:9b chat:** called the test connector's tool (5.7 s). Searched the web and read two GitHub pages to answer with the latest llama.cpp release (23.7 s). Saved "favorite language is Rust" to memory when asked.
- **nomic-embed-text:** embedded a project's files (10 / 10 chunks).
- **whisper.cpp:** CPU build b5130 and `ggml-base.bin` installed in 14 s. A Windows TTS recording came back as "Please remind me to water the tomatoes tomorrow morning." in 0.7 s.
- **Code session:** given a `physics.py` with stray `\n` escapes (qwen3.5:9b, `scripts/code-smoke.mjs`), the model read, edited and ran the file, then called `get_diagnostics`. The fixed file prints 2.02.
- **Quick entry:** a real Alt+Shift+Space keypress opened the window.

### Known gaps and follow-ups from M4
- **Connectors:** no OAuth sign-in for remote servers (use headers with a token); MCP resources, prompts and sampling are not used; image results from tools are described as text, not shown to vision models.
- **Plugins:** hooks and agents in Claude Code plugins are ignored; there is no marketplace browser (install from a git URL instead).
- **Chat tools** need native tool calling; models on the text protocol chat without tools. DuckDuckGo and Brave now retry with backoff and back off harder on HTTP 429 (see `agent/tools/web.ts`), but a sustained block still falls through to the error message; SearXNG remains the most robust choice for heavy use.
- **Scheduled tasks** now sync a single OS-level wake job (Task Scheduler with `WakeToRun` on Windows, launchd on macOS, cron on Linux — `scheduled/os-scheduler.ts`) and a `~/.cellar/scheduled_tasks.json` registry, so a due task relaunches Cellar even if it was fully quit. Actual wake-from-hardware-sleep still depends on the OS/hardware honoring that (e.g. Windows power settings allowing wake timers); a Cowork run in Ask mode still waits for approval while you are away.
- **Voice:** whisper.cpp's official Windows CUDA build still tops out at compute capability 9.0 (no x64 build covers Blackwell/RTX 50 series yet); Settings → Voice now detects this and recommends the CPU build there instead — measured on an RTX 5060, the CUDA 12 build fell back to slow PTX JIT and was ~70x slower than CPU for the same clip. Dictation now shows a rough live preview (greedy decoding, re-transcribed every 2.5s) while recording, with the final insert always a full-quality pass. Spoken replies exist via the browser's built-in speech synthesis (Settings → Voice → Spoken replies) — whisper.cpp itself is speech-to-text only, so it can't produce the voice output; this uses the OS's own TTS voices instead, offline.
- **Diagnostics:** the agent's own `get_diagnostics` tool still only does syntax checks plus an on-demand `tsc`/`pyright`/`ruff` pass (`code/diagnostics.ts`); the editor's live squiggles now come from the real language servers described under M3's Editor bullet.
- **Design ideas:** the "AI design engine" note in `docs/Creator Ideas - important things/` (styled documents, charts, themes and layouts in PDF/PPTX/DOCX) was delivered in M5.

---

## M5 Design — delivered

Design in the sidebar opens a canvas where a local model builds slides, pages, posters, web pages and app screens, and you refine them by hand. It also covers the "AI design engine" note in `docs/Creator Ideas - important things/`: themes (palette, font pairing, backgrounds), charts and images in the document flow, typography control and absolute positioning, for designs and for the documents Cowork writes.

- **Design model** (`src/shared/design/`, `types/design.ts`), shared by the main process and the editor
  - A design has a format (slides, document, social, poster, web, mobile), a theme and artboards. Artboards hold absolutely positioned elements: text, rectangles, ellipses, lines, images, charts and SVG.
  - Elements store theme color names (`primary`, `muted`…) and `heading`/`body` fonts, so changing the theme restyles everything. 10 presets use fonts that ship with Windows and Office (`theme.ts`).
  - `normalize.ts` accepts what models write: aliases (`fontSize`, `backgroundColor`, `left`, `width`…), `"50%"`, `"center"`, weight names, Chart.js-style datasets and missing heights (measured from the text).
  - Layouts (`layouts.ts`) turn content into positioned elements for 15 layouts (title, section, bullets, two-column, image-left/right, chart, quote, stats, cards, closing, article, hero, app screen, poster, blank). Sizes scale with the artboard. Missing content is left out instead of placeholder copy.
  - `check.ts` reports text that probably overflows its box, overlapping text, elements off the artboard, unreadably small text and low contrast.
  - `charts.ts` draws bar, horizontal bar, line, area, pie and donut charts as SVG. `svg.ts` removes scripts, handlers and outside references from model-written SVG.
- **Design sessions** (`src/main/design/`): conversations of kind `design` with `task.design = { designId, selection }`. They run through the M2 agent loop.
  - Tools: `get_design`, `set_theme`, `create_artboard` (layout + content, extra elements, or a copy), `update_artboard` (rename, resize with scaling, rebuild), `edit_elements` (partial changes by id, add, delete, reorder), `delete_artboard`. Every change returns the artboard outline and the layout check, so the model can fix problems.
  - The prompt includes the current design outline, the user's canvas selection ("make this bigger") and attached images as `attachment:<id>` sources.
  - Designs live in the `designs` table (migration 4) with a version number. Model changes emit `design:changed`, and the editor adopts them. A save from the editor must be based on the latest version, and the editor saves pending edits before sending a message.
- **Editor** (`pages/DesignPage.tsx`, `components/design/`)
  - Home: prompt with format chips and a theme picker, a blank canvas, ideas, and the list of designs with live thumbnails.
  - Canvas: pan (wheel, space or middle drag), zoom at the pointer (Ctrl+wheel), fit (Shift+1, Shift+2), artboards side by side with labels.
  - Selecting: click or Shift+click, marquee, move with snapping guides to artboard and element edges and centers.
  - Shaping: 8 resize handles (Shift keeps proportions), line endpoints, double-click or Enter to edit text in place, tools for text, rectangle, ellipse and line (V/H/T/R/O/L).
  - Editing: arrow nudging, Ctrl+D/C/V/A, Delete, undo/redo (model changes can be undone too), image drop and paste. Text that does not fit its box gets a red outline.
  - Inspector: position, rotation and opacity, typography, theme or custom colors, fill, border, radius, shadow, image fit, chart type/data (CSV)/values/legend/stacking, alignment, order, lock and duplicate. It also has artboard size presets, background and speaker notes, and the theme presets, colors and fonts.
  - Layers: hide, lock and select. Chat panel with the selection chip and suggestions. Present mode (F5).
- **Export** (`export.ts`, `pptx.ts`)
  - PDF: one page per artboard, at the artboard's size.
  - PNG: one artboard or all, at 2×. Large images are captured in tiles and stitched.
  - PowerPoint: editable text boxes with theme fonts, shapes, native charts, images (SVG rasterized) and speaker notes.
- **Designed documents in Cowork** (`agent/documents.ts`, `tools/plan-docs.ts`)
  - `create_pdf`, `create_docx` and `create_pptx` take a `theme` (a preset or custom colors and fonts).
  - PDF and Word: ```chart blocks with JSON become charts (SVG in PDF, PNG in Word, a data table when no renderer is available), and `![caption](path)` embeds images from the working folder (never outside it or from the web). Tables, headings, quotes and rules follow the theme, and PDF backgrounds reach the page edges on every page.
  - `create_pptx` slides take a layout plus content (kicker, bullets, image, chart, stats, columns, items, quote) and extra elements positioned on a 1920×1080 slide. Slides are built with the Design layouts and PowerPoint exporter.
- **Also:** `/tools` lists Design tools, search and history show designs, the sidebar stays closed in the editor (Ctrl+B opens it), and design notifications are suppressed while that design is open. Windows no longer registers edit-menu accelerators, which kept Ctrl+Z/C/V from reaching the canvas.

Tests: 198 unit tests (10 new) and 15 Playwright tests (1 new). New unit tests cover:
- element normalization and partial changes
- all layouts on slide, A4 and phone sizes staying inside the artboard without overlapping text, and no placeholder copy when content is missing
- layout checks and artboard scaling
- charts of every kind, SVG cleaning, PDF page rules, theme customization
- PowerPoint export with native charts and images
- a Design session through the agent loop: the theme, two layouts and extra elements, then a follow-up that sees the selection and edits by id, version conflicts, blank and duplicated designs
- themed PDF HTML with inline charts and images, a themed Word file with pictures and chart data, layout-based slides, and images outside the working folder refused

The new Playwright test drives the whole flow:
- a scripted model builds two slides
- the title is selected on the canvas, resized in the inspector, undone, nudged and edited in place
- a follow-up recolors the selection
- PDF, PowerPoint and PNG exports are written, and the design appears on the Design page

Real software (throwaway profiles, Ollama qwen3.5:9b):
- **Pitch deck** (`scripts/design-smoke.mjs`): theme plus 5 slides from layouts in 75 s. One `create_artboard` call failed validation, and the model retried it correctly. The follow-up "make this title shorter and use the accent color" on the selected title took 25 s. PDF (5 pages at 1920×1080 px), PowerPoint (checked by rendering the slides in PowerPoint 2021) and PNG exported in 1.5–3 s.
- **Landing page** (web format, Ocean theme): hero and feature cards in 76 s, including the model's own spacing fixes after the layout checks. The headline follow-up took 16 s.
- **Cowork** (`scripts/cowork-smoke.mjs`): from meeting notes, a one-page `status.pdf` in the corporate theme with a styled table and a bar chart, and `sync.pptx` with cover, stats and cards slides.

### Known gaps and follow-ups from M5
- **Canvas:** rich text within a line is still limited to **bold** spans (no italics/links/inline color runs). Text boxes do not push other elements when they grow.
- **Layout estimates:** text heights are still estimated before a browser measures them for the model's own feedback (the canvas itself outlines the real overflow). Since M5.1 the model also gets a screenshot after every change, which catches most of what the estimate misses.
- **Models:** small models often write long final summaries despite the instruction.
- **Export:** PowerPoint slides still follow the first artboard's proportions, with other sizes letterboxed and centered — PowerPoint has one slide size for the whole deck, so mixed-size artboards in one export can't avoid this. Fonts are Windows/Office fonts, so other systems substitute.
- **Documents:** Word charts need the app's renderer (in tests they become data tables). Cowork's `create_pdf`/`create_docx` still only embed images already in the working folder, not fetched from the web (Design's own `fetch_image` tool, added in M5.1, is separate and unaffected).
- **Testing:** an e2e chat test can time out picking a model while Ollama is busy unloading a large model. It passes on rerun.

### M5.1 Canvas polish, real export fidelity, and a model that can see its own canvas

Four follow-up passes, each reusing machinery the milestone already had rather than growing a parallel one:

- **Groups, rotation and gradients** (`0fbc587`): elements share a `groupId` so click, marquee, move, resize and rotate treat a group as one unit (Group/Ungroup via Ctrl+G / Ctrl+Shift+G); a drag handle above the selection rotates in place (Shift snaps to 15°, groups orbit their center); gradients support linear/radial with an arbitrary stop list, with an Inspector editor for shape fills and artboard backgrounds.
- **SVG and HTML export** (`90a9711`): `artboardSvg()` renders one artboard as a standalone, self-contained SVG; `designHtml()` gained an `'html'` mode that stacks every artboard into one portable page. Both are in the Export menu alongside PDF/PPTX/PNG.
- **Web search and image download** (`f73edb9`): `fetch_image` downloads a direct image URL into Cellar's attachment store (an `attachment:<id>` ref ready for an image element), and `web_search`/`web_fetch` are available in Design sessions too, so the model can find a reference before fetching it — all three gated behind the existing "Cowork web access" setting.
- **A model that sees its own canvas:** `create_artboard`, `update_artboard`, `edit_elements` and `set_theme` now hand a vision-capable model a screenshot of the artboard it just touched (`recordResultImages`, the same mechanism the browser tools use for `browse_screenshot`), instead of only the text outline and layout check. Best effort and silent on failure, so a model without vision, or a render that fails, sees no difference.
- **Real gradients in PowerPoint:** a gradient fill on a shape or an artboard background used to flatten to its first stop's color, because a native pptxgenjs shape can only fill with one flat color. It is now rasterized from the exact CSS the canvas paints (`gradientCss`) into a real PNG and placed as a picture, with the stroke (if any) drawn on top as a separate outline shape. This also fixes Cowork's `create_pptx`, which shares the same exporter.

## M6 Math — delivered

Math in the sidebar opens a study board: a page of blocks a local model fills while teaching, and you work on by hand. It comes from the creator's notes and photos of a maths notebook (`docs/Creator Ideas - important things/`): a whiteboard, a calculator, drawn triangles and squares, arithmetic the model does not have to do itself, "make me a test", and step-by-step derivations written the way they are on paper.

The rule behind the whole milestone: **a local model never does the arithmetic**. Every number on a board is worked out by Cellar's own engine, so a 2B model can still hand you a correct study sheet.

- **Maths engine** (`src/shared/math/`), shared by the main process and the editor
  - `exact.ts`: every value is a sum of `c · √r` terms (one per distinct square-free radicand, `c` a bigint fraction), so `12/13 + 5/13 = 17/13`, `√12 = 2√3`, `1/√3 = √3/3`, `(√3)² = 3`, and now `√2 + √3` and `1/(√2 + √3) = -√2 + √3` (rationalized via the conjugate) stay exact too — decimals only where the answer really is irrational or the sum has 3+ distinct radicals (rationalizing those needs nested conjugates).
  - `expr.ts`: one tolerant parser for what people and models write — `2(3+4)`, `3√2·√2`, `sin30`, `a^2`, `-4^2 = -16`, LaTeX (`\frac{\sqrt{3}}{2}`, `\sqrt{16}`), Unicode (`√3`, `a²`, `≤`) — plus a numeric and an exact evaluator over the same tree, exact values at the school angles (0–360 in steps of 30 and 45), a one-round reducer that gives the classic `3² + 4²` → `9 + 16` → `25`, and `parseInequality`/`dependsOn` for the inequality and calculus solvers below.
  - `calculus.ts`: symbolic differentiation (sum/product/quotient/power/chain rules; sin/cos/tan/cot/sec/csc/ln/log/exp/sqrt) over the same tree, and definite integrals — an exact antiderivative via the power rule when the integrand is a polynomial (including expanding `(x+1)^3`-style powers), adaptive Simpson's rule otherwise.
  - `solve.ts`: step-by-step solvers for expressions, linear and quadratic equations (discriminant and exact roots) and inequalities, systems of linear equations (up to 4 unknowns, exact Gaussian elimination), logarithmic/exponential equations (`log(f(x)) = k`, `a^f(x) = k`, unknown linear inside), trigonometric equations (general solution of `sin/cos/tan/cot(linear) = value`), derivatives and definite integrals, the Pythagorean theorem and the trigonometric ratios of a right triangle. The Pythagoras derivation is written exactly as in the notebook photo: `a² + b² = c²` → `a² + (√3)² = 2²` → `a² + 3 = 4` → `a² = 4 - 3` → `a² = 1` → `a = 1`.
  - `figure.ts`: labelled geometry from what a problem says. Side lengths may be numbers, roots (`√3`) or letters (`a`, `x`); a right triangle with two sides gets the third from Pythagoras and a right-angle mark, and triangles are built by SSS with a clear error when the lengths cannot make one. Squares, rectangles, circles, polygons, angles and segments, with angle arcs, extra lines (a height, a diagonal) and optional squared paper.
  - `plot.ts`: function graphs on labelled axes with nice tick steps, clipping and asymptote breaks.
  - `quiz.ts`: seeded test generation for nine topics (arithmetic, fractions, powers, Pythagoras, trigonometric ratios, special angles, linear, quadratic, area) with the answers and worked solutions from the solvers, optional multiple choice, and figures where they help.
  - `mathtext.ts`: maths text typeset as stacked fractions, radical signs and superscripts, from ASCII, a LaTeX subset or Unicode. It only ever emits Cellar's own markup around escaped text.
  - `normalize.ts` and `render.ts`: loose model input turned into blocks (aliases for every field, types guessed from the words used, an error the model can act on instead of a crash), plus the board as a printable page, a Markdown study sheet and the shared CSS the editor uses, so screen and print match.
- **Math sessions** (`src/main/math/`): conversations of kind `math` with `task.math = { boardId, selection }`, running through the M2 agent loop.
  - Tools: `calculate`, `get_board`, `set_board`, `add_blocks`, `update_block`, `delete_blocks`, `solve_steps`, `draw_figure`, `plot_graph`, `make_quiz`. The ones that produce maths (`solve_steps`, `make_quiz`, `draw_figure`) compute it in Cellar and hand the model back what was added.
  - `calculate` is also in Chat and Cowork, so any chat can work out `17/13` or `cos 30°` exactly.
  - The prompt carries the board outline, the block the user selected ("explain this step"), and which test questions they got wrong.
  - Boards live in the `boards` table (migration 5) with a version number. Model changes emit `math:changed` and the editor adopts them; a save from the editor must be based on the latest version, and pending edits are flushed before a message is sent.
- **Board editor** (`pages/MathPage.tsx`, `components/math/`)
  - Home: a prompt with paper choices (squared, dotted, lined, plain), ideas, an empty board, and your boards with the first line of maths as the preview.
  - Blocks: explanation, formula (with what the letters mean), derivation (steps with arrows and reasons, highlighted result), figure, graph, table, practice test and whiteboard. Every block can be edited in place, reordered by drag or arrows, duplicated and deleted; undo/redo covers model changes too.
  - Practice tests are answered on the board: typed or multiple choice, checked against the answer (1/2 and 0.5 both count), with "show the answer" revealing the worked solution and a score for the block.
  - Whiteboard: pen, line, arrow, rectangle, circle, triangle and eraser, five colours and widths, on squared paper, stored in a fixed coordinate space so it looks the same on screen and in exports.
  - Right panel: a calculator with a keypad, exact and decimal answers, history and "add to the board"; an Insert tab with every block type and a test generator (topic, count, level, multiple choice); a Properties tab for the selected figure or graph and for the board itself (topic, paper, degrees/radians).
  - Chat panel with the selection chip, the same transcript as everywhere else, and suggestions.
- **Export** (`export.ts`): PDF and PNG through the offline Chromium renderer that Design uses, and a Markdown study sheet. A test paper (answers off) prints the questions with answer lines and puts the answer key on its own page.

Tests: 233 unit tests (35 new) and 16 Playwright tests (1 new). The new unit tests cover exact arithmetic and the parser (including the notebook's own sums), the solvers line by line, figures (a completed right triangle, symbolic sides, impossible triangles), graphs, typesetting and escaping, seeded test generation across every topic, block normalization from loose model input, board export, and a Math session through the agent loop with a scripted model — the board, the selection, tool errors reported back, save conflicts, blank boards and duplication.

The new Playwright test drives the whole flow: a scripted tutor sets the topic, adds the rule, draws the triangle, works the derivation out and generates a test; a question is answered and revealed; the calculator's `12/13 + 5/13` lands on the board; a whiteboard stroke is drawn with the mouse; a follow-up with a block selected adds a note to it; and a test-paper PDF and a Markdown study sheet are exported.

Real software (throwaway profile, Ollama gemma4:e4b — a 4B model, deliberately small):
- **"Teach me the Pythagorean theorem…"** (`scripts/math-smoke.mjs`): the board came back with the rule, two worked derivations (`c = 5` and `b = 2√10`) and a four-question test, in 55 s. Both derivations and every test answer were re-checked against the engine and matched, a question answered in the UI was marked correct, and PDF, test paper and Markdown exports took under 2 s. The follow-up on a selected block took 12 s.
- The first run of that prompt exposed three things a small model gets wrong, all now handled rather than refused: block types it invents (`type: "block"`, `type: "section"`) are guessed from the fields, `solve_steps` takes a letter for the side to find and verifies three given sides instead of erroring, and a right-angle vertex that contradicts the given sides falls back to treating them as the legs.
- **Packaged build** (`scripts/verify-packaged.mjs`): the installed 6.0.0 app produces the same notebook derivation, `17/13` and `√3/2` from the calculator, and board PDF, test-paper PDF and Markdown exports.

### M6 follow-up: drawing on the board step by step (2026-09-22)
From the creator's notebook pages (`docs/Creator Ideas - important things/`): thick, bold, coloured, dotted, dashed and see-through lines, α angles, and tan/cot read off the unit circle, drawn one step at a time the way a teacher does it.
- **Step-by-step diagrams** (`shared/math/diagram.ts`, a new `diagram` block): the model describes a drawing in maths coordinates (axes and number lines, the unit circle, points, segments, infinite lines like `x = 1`, rays, arrows, circles, arcs, angle marks, polygons and shaded regions, function curves, text). Coordinates can be expressions (`cos 135`), worked out by the calculator. Every element belongs to a step with one sentence (and optional maths). The board draws each step in (lines traced, labels faded), with play/pause, previous/next, start again and show all. New steps from the model play automatically, and so does a diagram the model extends with `update_block` + `addSteps`.
- **Line styles** (`shared/math/linestyle.ts`): named colours or #hex (sanitised), thin/normal/bold/thick, solid/dashed/dotted/dash-dot, **zigzag** (the scribbled highlight from the notebook) and wavy, and opacity (alpha). Shared by diagrams, the whiteboard and exports.
- **`draw_diagram` tool** with a **`trig-circle` preset**: Cellar builds the whole construction for sin, cos, tan and cot of an angle (the tangent axis x = 1, the cotangent axis y = 1, OP extended back through O in quadrants II and III, the highlighted segment with its exact value and sign). A list of angles makes one diagram each. The model's own step wording (in the user's language) replaces the default text. Loose input is normalised (`diagram-normalize.ts`): `steps: [{ say, draw }]` or a flat list, aliases like "dashed", "sketched", "vector", "unit circle".
- **Whiteboard:** line styles, opacity, a highlighter, nine colours plus a colour picker, and a text tool with α β θ π ° √ ² keys (Greek names like `alpha` are typeset). The first colour is now the theme's ink, because the old fixed near-black pen was invisible on the dark theme (saved layouts are migrated).
- **Derivations** the model writes appear line by line.
- The element schema is one described object, so the Math tools went from about 14.7K back to about 6.9K tokens (draw_diagram itself is about 1.2K), and Math still fits a 16K context.
- Tests: `tests/unit/math-diagram.test.ts` (18) covers geometry, all four quadrants of the preset, normalisation, colour sanitising, the whiteboard and exports. A session test covers `draw_diagram` + `addSteps` through the agent loop, and the Math e2e test now checks the step player, a dashed line and the text tool.

### Known gaps and follow-ups from M6
- **Solvers** now also cover systems of linear equations, inequalities, logarithmic/exponential and trigonometric equations, and basic calculus (derivatives, definite integrals) — see `solve.ts` above. Still not solved step by step: geometry beyond triangles, nonlinear systems, and calculus beyond polynomials/the listed function rules (general antiderivatives fall back to a numeric definite integral; indefinite integrals of non-polynomials aren't attempted). Derivatives throw rather than guess for a factorial, a remainder, `|x|`, or a power where both the base and the exponent vary.
- **Exact arithmetic** now handles sums of distinct radicals (`√2 + √3`) and rationalizes a two-term irrational denominator; three or more distinct radicals in a denominator still fall back to a decimal (would need nested conjugates).
- **PNG export** measures the page from the blocks rather than from the browser, so a very long board can get extra white space at the bottom; PDF is the exact one.
- **Whiteboard** strokes are not pressure-sensitive and there is no shape recognition or text tool; the eraser removes whole strokes.
- **Handwriting and photos:** a photo of a page cannot be read into a board yet (attach it in Chat with a vision model instead).
- **Real models:** verified with scripted models end to end; the real-model run is `scripts/math-smoke.mjs`.

---

---

## M2 Cowork — original goals

Give Cellar an agent mode like Claude Cowork: describe an outcome, the model plans, works through steps using tools in a chosen folder, and you watch progress and steer.

- **Agent loop (main process)**
  - Uses native OpenAI-style tool calling: llama.cpp `--jinja`, Ollama `tools`, LM Studio.
  - Falls back to an XML/JSON tool protocol for models without native tools.
  - Limits: step limit, cancel, streamed tool events.
  - Context: compaction / summarization when it fills up.
- **Folder access**
  - The home screen "Project or folder" / "Skip" row becomes real.
  - Tools stay scoped to the chosen folder; paths outside it are refused.
- **Tools**
  - Files: `list_dir`, `read_file`, `write_file`, `edit_file` (search/replace), `glob`, `grep`.
  - Commands: `run_command` (PowerShell) with approval.
  - Web: `web_fetch`, `web_search` (DuckDuckGo or SearXNG).
  - Planning: todo/plan tool.
  - Documents: create docx/xlsx/pptx/pdf with Node libraries.
- **Permissions**
  - Modes: ask each time / auto-accept edits / plan only.
  - Approvals appear inline in the task view.
- **Task view:** live plan steps, files created or changed, sources used, and final outputs. Tasks appear under "Chats and tasks" with their status.
- **Other UX**
  - Background tasks keep running while you switch chats, with a desktop notification when done.
  - "Ideas for you" starter tasks work.
- **Model guidance:** highlight tool-capable models (GGUF chat template / Ollama capabilities), and warn when a model is too small for agent work.

## M3 Code — goals

A Claude Code-style coding agent for repositories, sharing the M2 agent loop.

- **Sessions**
  - One session per repo, each in its own git worktree.
  - Session sidebar grouped by project, with filters.
- **Modes:** Ask, Code, Plan.
- **Tools:** Read, Write, Edit, Bash/PowerShell, Glob, Grep, TodoWrite.
- **Panes**
  - Diff viewer for changes.
  - Integrated terminal (node-pty + xterm).
  - Monaco editor for spot edits.
  - Preview pane for localhost apps, HTML and PDF.
- **View modes:** normal / verbose / summary.
- **Side chat:** questions that don't pollute the main thread.
- **Project memory:** a `CELLAR.md` file, like CLAUDE.md.

## M4 Customize, Scheduled, Voice — goals

- **Skills:** folders with `SKILL.md` + helper files (compatible with the Claude skills format).
- **Connectors:** MCP servers (stdio and HTTP via `@modelcontextprotocol/sdk`), usable from Chat, Cowork and Code.
- **Plugins:** bundles of skills, connectors and commands. Also a memory feature.
- **Scheduled tasks**
  - Cron-style schedules (croner) that run prompts / Cowork tasks with local models.
  - A tray icon keeps them running with the window closed.
  - Run history and notifications.
- **Voice dictation:** whisper.cpp (downloaded CUDA build + ggml models) behind the mic button.
- **Embeddings RAG** for project knowledge: llama.cpp `--embedding` or Ollama `nomic-embed-text`.
- **Quick entry:** a global hotkey window for fast questions.

## M5 Design — goals

- **Canvas:** multi-artboard canvas for mockups, slides and visual layouts generated by local models, with visual editing of elements and PNG/PDF export.
- **Better-designed documents**, from the creator note in `docs/Creator Ideas - important things/`:
  - themes (palette, font pairing, backgrounds) for PDF, PPTX and DOCX output
  - charts and images placed in the document flow
  - precise typography and layout control
  - absolute positioning on slides

---

## Technical notes learned in M1

Things that are easy to get wrong when continuing:

- **Build tooling**
  - electron-vite 5 supports Vite ≤ 7 only, so use `@vitejs/plugin-react` 5.x.
  - Electron 44 downloads its binary on first `require('electron')` (no postinstall).
- **Database:** `node:sqlite` (with FTS5) works inside Electron 44 — the app has no native modules.
- **llama.cpp**
  - Newer llama-server builds print timestamped logs. Cellar passes `-lv 4`, otherwise offloaded layers and buffer sizes are not printed.
  - `--fit on` is the default.
  - `--cpu-moe` with mmap triggers a warning, so Cellar switches to `--load-mode none`.
- **Runtimes on this machine**
  - Unsloth Studio's bundled llama.cpp is CPU-only when run outside Studio.
  - The official ggml-org CUDA 13.3 release plus its `cudart` zip works on the RTX 5060.
- **Locale:** the dev machine uses a Turkish locale — always format numbers and dates with `'en-US'`.
- **Renderer**
  - `requestAnimationFrame` is paused in hidden or occluded windows; the stream store has a timer fallback.
  - Tailwind v4: unlayered global CSS beats utilities, so base rules go in `@layer base`.
  - lucide-react v1 renamed icons: `Trash2`→`Trash`, `Loader2`→`LoaderCircle`, `MoreHorizontal`→`Ellipsis`; import `Image as ImageIcon`.
  - streamdown v2 needs `@streamdown/code`, `/math` and `/mermaid`. Artifact cards are rendered through `allowedTags` + `components`.
- **Testing**
  - Node 24 `IncomingMessage` emits `close` once the body is read, so mock servers must watch `res` for disconnects.
  - Playwright restarts the worker after a failing test, and `beforeAll` runs again with a fresh profile.

## Technical notes learned in M2

- **Tool calling on the wire**
  - OpenAI-style streams send a call's `id` only in its first chunk; later argument chunks carry just `index`, so accumulate by index (the M1 parser split calls).
  - Ollama 0.34 streams each call whole: `message.tool_calls[{id, function:{index, name, arguments:{object}}}]`, and accepts results as `{role:'tool', tool_call_id, tool_name}` plus `thinking` on assistant turns.
  - llama-server parses only one call per turn unless the request sets `parallel_tool_calls: true`; it accepts `reasoning_content` on assistant tool-call turns for templates with interleaved thinking.
  - Cellar issues its own 9-character alphanumeric call ids (Mistral templates reject other formats; some servers reuse `call_0`).
- **Small-model behavior seen in real runs**
  - Models often pass `"/"` for the working folder, so a single leading slash maps to the folder root.
  - Given only `rows`, models skip spreadsheet headers; a separate `columns` field fixed it.
  - A model picked `create_docx` for `summary.md`; document tools now refuse a mismatched known extension and name the right tool instead of appending `.docx`.
  - Verification re-reads after edits are normal; loop detection must reset after changes.
- **Windows**
  - Windows PowerShell prints in the OEM code page (cp857 on a Turkish locale): set `[Console]::OutputEncoding` to UTF-8 and pass the script with `-EncodedCommand` (UTF-16LE base64). `Out-String -Width 220 -Stream` keeps tables readable.
  - `fs.symlink(target, path, 'junction')` works without admin rights, which lets tests exercise junction escapes.
- **Web**
  - `html.duckduckgo.com` answers automated requests with a browser user agent; `lite.duckduckgo.com` returns 202 (blocked). Result links are `//duckduckgo.com/l/?uddg=<url>`; ads point at `y.js`.
- **Libraries and build**
  - `marked` 18 is ESM-only; Electron 44's Node `require(esm)` loads it from the externalized main bundle.
  - `pptxgenjs` writes with `write({ outputType: 'nodebuffer' })`; `exceljs` reads with `xlsx.load(buffer)`; DOCX/PPTX text extraction only needs `jszip`.
  - zod 4's `z.toJSONSchema(schema, { io: 'input' })` produces tool parameter schemas (strip `$schema` and the ±2^53 integer bounds).
  - Writing `\uXXXX` escapes for invisible characters through the editing tools can insert the literal character; build them with `String.fromCharCode` instead.
- **Budget:** the 14 native tool schemas cost ~2,100 tokens and the agent prompt ~450 (text protocol ~960), so 16K context leaves ~9K tokens for work after the reply reserve.

## Technical notes learned in M3

- **node-pty 1.1** ships N-API prebuilds (win32-x64 conpty), so it needs no rebuild for Electron 44. Keep `npmRebuild: false`, unpack `node_modules/node-pty/**` from the asar and exclude its `.pdb` files and other-platform prebuilds.
- **App execution aliases:** `pwsh.exe` installed from the Store lives in `%LOCALAPPDATA%\Microsoft\WindowsApps` as an alias. `fs.statSync`/`existsSync` fail on it (EACCES), but `lstatSync` works and `spawn` runs it.
- **Privileged schemes:** Electron keeps only the last `protocol.registerSchemesAsPrivileged` call, so `cellar-artifact` and `cellar-preview` are registered together.
- **Git on this machine** has `core.autocrlf=true`: worktree checkouts get CRLF files (`edit_file` handles that). Run git with `LC_ALL=C`, `GIT_TERMINAL_PROMPT=0` and `core.quotepath=false` so its output is parseable.
- **Worktree removal on Windows:** a terminal whose working folder is the worktree keeps it locked for a moment after the pty is killed. `fs.rm` with `maxRetries` covers it.
- **Monaco 0.56** loads from its ESM entry points with only `editor.worker`; it works under the renderer CSP (`worker-src 'self' blob:`, no eval). Load it lazily so the main bundle stays small.
- **Radix dropdown check items** have the ARIA role `menuitem`, not `menuitemcheckbox`.

## Technical notes learned in M4

- **MCP SDK 1.30:** import `@modelcontextprotocol/sdk/client/index.js` (and `/stdio.js`, `/streamableHttp.js`, `/sse.js`); the `./*` export maps CJS for the main bundle.
  - `StdioClientTransport` uses cross-spawn, so `npx` works on Windows, and passes only a short list of default environment variables (add your own through `env`).
  - `stderr: 'pipe'` gives useful connection errors.
  - `callTool(params, undefined, { signal, timeout, resetTimeoutOnProgress })`.
- **Tool names:** connector tools need `[A-Za-z0-9_-]{1,64}`. `normalizeArgs` must not touch connector arguments, because strict schemas reject extra keys.
- **Global shortcuts:** Claude Desktop holds Ctrl+Alt+Space on Windows, and `globalShortcut.register` then returns false. Cellar defaults to Alt+Shift+Space and says in Settings when a shortcut is taken. Ctrl+Alt+letter clashes with AltGr characters on Turkish and other layouts.
- **Windows sessions:** `setTitleBarOverlay` throws on windows created without an overlay (the quick entry window), so track which windows have one. In background mode the window only hides, so `window-all-closed` never fires; quit explicitly when the main window really closes without a tray.
- **Search:** DuckDuckGo's HTML endpoint answers GET but refuses POST and bursts with a 202 anomaly page. Brave Search serves results server-rendered in `data-type="web"` blocks. Match class names by their first word, because `result-content` also contains `content`. Bing's automated HTML results were irrelevant.
- **Croner 10:** `new Cron(pattern, { paused: true })` with `nextRun(date)` / `nextRuns(n, date)`. The `mode` option works at runtime but is not in `CronOptions` types, so validate five fields yourself.
- **Diagnostics:**
  - Electron runs `--check` and helper scripts as Node with `ELECTRON_RUN_AS_NODE=1`.
  - `where python` can return the Microsoft Store stub in `WindowsApps`; skip it and probe with `-c "print(1)"`.
  - `node --check` reports some errors a line after where they start (for example `function f( {`).
- **Embeddings:** llama-server embedding requests must fit one physical batch, so embedding servers start with `-b/-ub 4096`. Ollama's `/api/embed` takes an array input and `truncate: true`.
- **Dictation:** MediaRecorder (webm/opus), then `decodeAudioData`, then an `OfflineAudioContext` at 16 kHz gives mono PCM for WAV without an AudioWorklet (which the CSP would block). The renderer CSP needs `media-src blob:`. whisper-cli prints plain text with `-nt -np`.

## Technical notes learned in M5

- **Window size limit:** on Windows, a `BrowserWindow` never grows past the screen, even hidden, with `enableLargerThanScreen` or with `offscreen: true`. A 3840×2160 capture of a 1920×1080 screen got a quarter of the page.
  - Cellar captures large PNGs in screen-sized tiles instead. `webContents.insertCSS` shifts and scales the body (it works with `javascript: false`), and the tiles are copied with `toBitmap()` into one buffer for `nativeImage.createFromBitmap`.
  - The body needs the full page size (`overflow: visible`); `overflow: hidden` on the body clips everything past the first tile.
  - Offscreen windows throw `UnknownVizError` from `capturePage` after `insertCSS`; hidden normal windows work.
- **printToPDF:**
  - With `preferCSSPageSize`, named pages (`@page p0 { size: 1920px 1080px }` plus `page: p0`) give each artboard its own page size.
  - A non-zero `@page` margin paints white, whatever the root background. Themed documents use zero page margins and body padding with `box-decoration-break: clone`, which repeats the padding on every page.
- **pptxgenjs 4:**
  - `rectRadius` is in inches.
  - `sizing: { type: 'cover', w, h }` only uses the ratio of the image's own `w`/`h`, so pass the natural proportions and the box in `sizing`.
  - Charts take `chartColors` without `#`.
  - PowerPoint 2021 renders the result faithfully, and COM automation (`Slide.Export`) is a quick way to check.
- **docx 9:** `ImageRun` needs `type` (png/jpg/gif/bmp; SVG needs a PNG fallback). Heading styles are overridden through `styles.default.heading1…6`, `title` and `hyperlink`.
- **marked 18:** renderer overrides receive tokens (`code({ text, lang })`, `image({ href, text })`), and returning `false` falls back to the default renderer.
- **Pointer capture** retargets `click`/`dblclick` to the capturing element, so the canvas finds what was double-clicked with `document.elementsFromPoint`.
- **Menus:** registering the `editMenu` role on Windows can keep Ctrl+Z/C/V from reaching page handlers. Chromium handles those keys in text fields without the menu.
- **Model tolerance:** a strict `kind` in the chart schema rejected a model's `type: "line"`. Optional fields plus normalization after validation work better than enums in tool schemas.
- **Races with the model:** an edit made less than the save debounce before sending a message was overwritten by the model's next tool change. Flush pending saves before sending, and keep the replaced state on the undo stack.

## Technical notes learned in M6

- **Exact arithmetic beats a bigger model.** Writing every value as `c · √r` over bigint fractions covers the whole school syllabus (fractions, simplified roots, rationalized denominators, the special angles) in about 200 lines, and it is what lets a 2B model produce a correct study sheet: the model chooses what to teach, Cellar computes it.
- **Parsing what models write** needs more tolerance than a calculator grammar: `sqrt3` and `sin30` tokenize as one identifier, so a known function name followed by digits is split; `log2` must stay one name. `-4^2` is `-(4^2)`, so unary minus binds looser than `^`. `rac{\sqrt{3}}{2}` needs a brace-balanced expansion — a regex for `frac{…}{…}` cannot see nested braces.
- **Rounding for tidiness is not free:** clamping every result to 13 significant digits made `√3` come back as 1.732050807569. Only trigonometry needs that cleanup (so `tan 45° = 1`); roots and logarithms keep full precision.
- **Figures have to accept letters.** Real problems label sides `a`, `x` or `√3`, so a length is a value *and* a label: a right triangle with one symbolic side still gets drawn by measuring the other two, and an all-symbolic triangle falls back to a 3-4-5 shape so the labels sit where they belong.
- **Typesetting without a library:** stacked fractions (`inline-flex` column with a `border-top`) and radicals (a `√` glyph plus an overlined radicand) are enough for a notebook, work in the export window with scripts disabled, and avoid shipping KaTeX into the PDF renderer. Unicode letters must be part of the "name" token, or `karşı/hip` never becomes a fraction.
- **A strict IPC schema silently drops new fields.** `chat:send` validates with a zod object, so a new `math`/`mathSelection` pair on `SendMessageInput` reaches the orchestrator only after the schema learns about it — the symptom is a conversation created as a plain chat and the editor redirecting home.
- **PNG capture needs a height up front**, and the render window has JavaScript disabled, so the page cannot measure itself. Estimating from the blocks (figures and graphs report their real pixel size) is close enough; PDF stays the exact export.

## M7 Inline capabilities — delivered

Two more opt-in, off-by-default Settings → Capabilities toggles, following the existing `artifacts`/`chatWebSearch` pattern end to end (settings → system prompt → renderer):

- **Inline visualizations** (`inlineVisualizations`): when on, models may emit a self-contained HTML chart/diagram/widget in a fenced ` ```html viz ` block (`src/shared/viz.ts`, parsed the same streaming-safe way as artifact fences). The renderer (`Markdown.tsx` → `InlineViz.tsx`) shows it truly inline — a sandboxed `<iframe sandbox="allow-scripts">` via `srcDoc` (deliberately no `allow-same-origin`, so it has no access to app internals), with a CSP limited to `cdnjs.cloudflare.com`/`cdn.jsdelivr.net`. A `window.onerror` bootstrap script posts a message back to the parent frame; on failure (or nothing rendering) it falls back to a plain code view instead of a blank panel. Gated by `supportsArtifactInstructions` (≥3B params), same reasoning as Artifacts.
- **Inline images** (`inlineImages`): when on, models may write `[[image: short query]]` on its own line, sparingly. `src/shared/inline-images.ts` has a forgiving regex, renders the first 2 matches (`InlineImage.tsx`, via a new `images:search` IPC call), and strips the rest plus any trailing broken tag once the message is final. `src/main/services/image-search.ts` resolves it with a DuckDuckGo image scrape (mints a `vqd` token from the HTML page, then calls `i.js`) — no API key, matching how `web_search` already works. Not gated on model size; emitting a short tag is trivial even for tiny models.
- Verified end to end with a real local model (Ollama, `qwen3.5:9b`) via a throwaway-profile Playwright run: both toggles flip through the real `settings:update` IPC call, a dictated `html viz` block renders inside the sandboxed iframe, and three `[[image: ...]]` tags resolve to exactly two real photos with no raw tag syntax left in the transcript.
- **Technical note:** small (~1B) local models do not reliably echo dictated text verbatim when tools are enabled — they will hallucinate a fake tool-call-shaped string instead of a plain reply. Disabling `chatWebSearch`/`memoryEnabled`/`searchPastChats` (forcing the non-agentic `generate()` path) and using a larger instruction-following model made the behavior deterministic for verification.
- **v7.0.1 fix:** verifying against real Chart.js/cdnjs sample files (user-supplied, mirroring Claude.ai's own inline chart pattern) surfaced a real bug: `parseVizBlocks`'s marker regex was `^\s*html\s+viz\s*$`, an exact match. A model that tacks on a `title="..."` attribute — the same convention it already knows from the `artifact` marker — produced an info string like `html viz title="Pie chart"` that silently failed to match, so the block rendered as a plain code box instead of a chart. Loosened to `^\s*html\s+viz(\s|$)` (still anchored so `vizard` etc. can't false-positive). Even with the fix, local models still occasionally drop the `viz` keyword entirely on long/complex content — inherent model instruction-following variance, not a rendering bug.
- **v7.0.2 fix — the actual chart wasn't drawing:** the user reported the panel/title showed but the chart itself never appeared, and that the same HTML worked fine opened directly as a file. Root cause: `iframe.srcDoc` documents are **not** a fresh navigation — per the CSP spec they inherit the Content-Security-Policy of the document that created them, so the `<meta http-equiv="Content-Security-Policy">` embedded in the srcdoc content only ever got *intersected with* (never replaced) the main window's own strict `script-src 'self'` policy, silently blocking both the cdnjs `<script src>` and Chart.js's own inline script. A `<meta>` CSP inside `srcdoc`/`data:` content can only ever get stricter, never looser, than its parent. Fix: added a new `cellar-viz://` scheme (`src/main/protocol/viz-protocol.ts`, registered the same way as `cellar-artifact://`) that serves a real, separately-navigated document with its permissive CSP delivered as a genuine HTTP response header, which is not subject to inheritance; the renderer now calls `viz:register` over IPC to stash the built document and points the iframe's `src` (not `srcDoc`) at it. Also had to add `cellar-viz:` to the main window's own `frame-src` (in `electron.vite.config.ts`), since a scheme that isn't explicitly allowed to be framed can't be embedded at all regardless of its own CSP. Verified by writing a message directly into the conversation DB (bypassing model generation, which turned out to be too unreliable at reproducing a literal marker to use as a test oracle) and confirming a real Chart.js pie chart renders pixels inside the sandboxed `cellar-viz://` iframe.
- **v7.0.3 styling:** the always-visible "Visualization / Preview / Code / reload" header bar didn't match the seamless, borderless look of the reference pattern (chart floating directly in the message, no toolbar). Reworked `InlineViz.tsx`: no persistent header in the success case — the Preview/Code toggle and reload button are a small `absolute`-positioned overlay in the top-right corner, hidden (`opacity-0`, `pointer-events-none`) until the card is hovered (`group/viz` + `group-hover/viz:` Tailwind named group). The failure banner stays always-visible (with its own retry button), since silently losing the one indicator that something went wrong would be worse than a little extra chrome. Confirmed the compiled CSS rule targets the right selector; **could not get a clean automated screenshot of the hover state** — Playwright's synthetic `mouse.move()` doesn't reliably propagate `:hover` across a sandboxed/opaque-origin iframe's hit-test boundary (confirmed by the identical mechanism working fine on a plain non-iframe sidebar link in the same run), a known category of CDP/iframe automation limitation, not a product bug.
- **Playwright:** `[data-block-type="figure"] svg` also matches every Lucide icon in the block toolbar — match the figure's own class. A block added below the fold needs `scrollIntoViewIfNeeded()` before `boundingBox()`, or the synthetic mouse draws outside the window and nothing is drawn.

## M7.1 Seamless inline visualizations (v7.1.0)

The M7 blocks rendered, but they read as *panels pasted into* a message rather than part of it: a bordered card, a fixed 320px frame with its own white page inside, a Preview/Code toggle, and a single `html viz` block that asked every model to hand-write a whole Chart.js page. Reworked so a visual sits in the conversation the way a paragraph does, and so a 2B local model can produce one.

- **Three block types instead of one** (`src/shared/viz.ts`, one tolerant info-string parser):
  - ` ```chart ` — a JSON spec Cellar draws itself with the existing `chartSvg` from the Design page. No model-written drawing code, so it cannot come out broken; `normalizeChart` already accepts Chart.js-shaped `datasets`/`data`, string numbers and `[{label,value}]` pairs, and `parseChartSpec` adds repairs for the JSON mistakes models actually make (`//` comments, trailing commas, a sentence wrapped around the object). This is the "classic graph maker": the model chooses what to show, Cellar computes and draws it — the same division of labour as the M6 calculator.
  - ` ```svg viz ` — mounted **directly in the message DOM** (sanitized by the existing `sanitizeSvg`), not in an iframe, so text is real page text, it inherits the chat's font and `currentColor`, stays crisp at any zoom, and downloads as a true vector.
  - ` ```html viz ` — still the sandboxed `cellar-viz://` frame, now only for things that must react to the user.
- **Seamless by construction:** no border, no card, no background, full message width. The frame serves a transparent document with the chat's own CSS variables injected under the names models already reach for (`--text-primary`, `--text-secondary`, `--border`, `--accent`, `--chart-1…8`) plus `color-scheme`, so native range inputs and scrollbars match the theme. Everything follows the live theme/accent/font through `useVizTheme` (a `MutationObserver` on `data-theme`/`style`, the `TerminalPane` pattern).
- **The frame is exactly as tall as its content.** A bootstrap script reports `document.body.scrollHeight` back over `postMessage` and the parent sizes the iframe to it — no inner scrollbar, no empty band, no fixed height to guess.
- **Chart.js arrives pre-themed.** `Object.defineProperty(window, 'Chart', …)` intercepts the CDN's assignment before the model's own script runs and sets colors, fonts, grid, arc borders and legend placement, plus a small plugin that fills in `backgroundColor`/`borderColor` from Cellar's palette when the model named none. A bare `new Chart(el, {type:'pie', data})` now comes out looking like the rest of the app in both themes.
- **Hover-only `⋯` menu** (Copy to clipboard / Download PNG / Download SVG / Show code / Copy code / Reload), matching the reference. Vector kinds export from their own source; the sandboxed frame is asked for its drawing over `postMessage` (`XMLSerializer` for an SVG, `canvas.toDataURL()` for a canvas). PNGs are painted at 2× onto the chat background through the new `viz:saveAs` IPC.
- Verified end to end against the user's own Claude-produced files (`radial_geometric_pattern.svg`, `minimax_tree.svg`, the Chart.js pie/stacked-bar/compound-interest fragments): all render pixel-close to the originals in both themes, and Download PNG/SVG produce a real 1360×640 PNG and a sized vector.

### Technical notes learned in M7.1

- **`MenuTrigger asChild` cannot wrap `IconButton`.** `IconButton` renders its child inside `Tip`, a plain function component that only forwards `children` — the trigger props Radix passes through `asChild` are silently dropped and the menu never opens. Every other menu in the app wraps a bare `<button>`; do the same.
- **`requestAnimationFrame` does not run in an off-screen cross-origin iframe.** Chromium throttles rendering there, so an rAF-based throttle (`if (queued) return; queued = true; rAF(...)`) latches `queued` at true forever and the frame stays at its placeholder height the moment it is scrolled out of view. Timers still fire; throttle with `setTimeout`. Reproduced only when another test scrolled the block away first — a single-test run passed.
- **A backtick in a comment inside a template literal ends the template.** The injected bootstrap script is one big
  template string; writing ``// ...would leave `queued` stuck...`` in it silently turned the tail of the script into
  an expression. `npm run build` accepted it (esbuild does not resolve identifiers) and the e2e suite still passed,
  so only `tsc` caught it — run the typecheck before trusting a green build when editing that string.
- **`sanitizeSvg` writes `width="100%"`**, and a size parser that reads the leading digits off an attribute turns a 680-wide diagram into a 100×100 export. Prefer the `viewBox`, and reject any width/height that is not plain pixels.
- **`fetch('data:…')` is blocked by the renderer's `connect-src 'self'`**, so a data URL has to be decoded by hand (`atob` → `Uint8Array` → `Blob`) before it can go on the clipboard.
- **SVG rasterized through an `<img>` cannot load the app's bundled webfonts** (external resources are blocked inside an SVG image), so exported PNGs fall back to the system sans. Claude's own exports have the same limitation.
- **`sanitizeSvg` keeps in-document `url(#id)` references**, so `<marker>` arrowheads and gradients survive; only external ones are dropped.
- **Playwright:** `[data-viz="…"] svg` also matches the Lucide icon in the hover menu — filter with `:not(.lucide)` (same trap as the Math figure toolbar). An element `.screenshot()` scrolls, which drops `:hover`, so re-hover immediately before clicking hover-revealed chrome.
- **Mock server:** a fixture prompt keyed on a word like `viz` will also match a test that *pastes markup containing that word*. The paste-through branch (a prompt that is itself a fenced block comes back verbatim) has to be checked first.

## M8 Tier 3 wishlist — delivered

Four capabilities from the Tier 3 list, each opt-in and each reusing machinery the app already had
rather than growing a parallel one.

### 3.1 Built-in Chromium browser (`src/main/browser/`)

The "browser extension" idea is replaced by a browser Cellar owns. Each tab is a `WebContentsView`
parented to the app window and painted over a rectangle the new side panel reports, so pages share
the app's **default session** — its cookies, its logins, its proxy — with no second sign-in and no
extension to install.

- **Panel** (`BrowserPanel.tsx`): tab strip, address bar, back/forward/reload, resizable, with a
  `ResizeObserver` keeping the native view over the panel's rectangle (scaled by the window's zoom
  factor, since the panel measures in CSS pixels and view bounds are window pixels). Openable by hand
  from the composer tools menu; a browser tool also reveals it, so the user watches what the model does.
- **Tools:** `browse_open`, `browse_read`, `browse_url`, `browse_back`, `browse_forward`,
  `browse_reload`, `browse_click`, `browse_fill`, `browse_scroll`, `browse_tabs` (8 tabs max).
  `browse_read` runs the page's `outerHTML` through the same `htmlToText` reader `web_fetch` uses.
- **Containment:** pages load sandboxed, context-isolated, with no preload and node integration off;
  permission requests (camera, microphone, location, notifications) are denied; navigation is
  http(s) only, so a page can never hand a URL to the operating system; a window-open becomes a new
  tab. Opening a host the user did not name asks first, and "always allow" remembers that host for
  the task. Plan and Ask modes drop `browse_click` and `browse_fill`.
- **Off by default** (Settings → Capabilities): ten tool schemas are a real slice of a 16K context,
  and browsing the user's own logged-in session is something to opt into. The panel itself is always
  available.

### 3.2 `call(module, task)` (`src/main/modules/`)

One interface for a chat to hand work to the rest of Cellar. Every module takes `{ action, params }`
and answers `{ status, result, stdout? }`.

- `cellar-math` (`calculate` / `solve` / `quiz` answered by Cellar's own exact calculator, plus
  `create_board` and `export`), `cellar-design` (`create`, `export`), `cellar-code` (`run`,
  `diagnostics`), `cellar-cowork` (`run`), `cellar-voice` (`info`, `transcribe`, `speak`).
- **Long-running work** cannot finish inside a tool call, so those actions start a real conversation,
  answer with a `task_id`, and the caller polls `{ action: "status", params: { task_id } }`
  (`cancel` and `actions` too). The delegated conversation appears in the sidebar, so the user can
  watch it and answer its approval cards. Delegated exports land in `~/.cellar/chat/exports`.
- **Rate limited** per module on a sliding one-minute window (5 by default, Settings →
  Capabilities); polling a job is never limited. Anything not read-only asks the user first.
- `normalizeCallArgs` absorbs the shapes models actually send: a flattened `{module, action, params}`,
  a `task` that arrived as a JSON string, a bare action name, `arguments` instead of `params`, and a
  module name without the `cellar-` prefix.

### 3.3 Self-scheduling (`create_reminder`)

A reminder is a **one-shot row in the scheduled-task table** with a `fire_at` instant instead of a
cron schedule (migration 7 adds `one_shot`, `fire_at`, `reminder`). Riding on 1.3's machinery is the
point: the reminder survives the session that made it, the app being quit and the machine sleeping,
and the same OS wake job relaunches Cellar for it.

- `create_reminder(delay_seconds, message?, task?, email_check?)`: `message` posts a note into the
  conversation, `task` comes back to the model as a new request in it, `email_check` asks the model
  to read a named inbox **through whatever email connector the user has** and summarize what is new —
  Cellar has no mail client of its own, and the prompt says plainly not to invent messages when no
  connector offers email.
- The tick disarms a one-shot before running it, so a slow run can never fire it twice, and an exact
  timer covers reminders due sooner than the next 20s tick. Delays are parsed the way models write
  them ("10 minutes", "1h 30m", 600) and clamped to 10s–31 days.
- Reminders that run work ask first; a plain note does not. Incognito chats cannot set one (nowhere
  to fire). They show under Scheduled as "Once · at <time>", where they can be cancelled.

### 3.4 Voice: streaming transcription and spoken replies

- **Newer whisper.cpp builds.** `VARIANT_ASSETS` learns the CUDA 13 Windows x64 asset, and Cellar
  asks GitHub which builds a recent release actually ships (cached 6h) instead of assuming: Settings
  lists only those, and says when a newer release exists for the installed build.
  `recommendedWhisperVariant` sends Blackwell (compute ≥ 10 with an R580+ driver) to CUDA 13 and,
  when there is no CUDA 13 to send it to, to **CPU** rather than CUDA 12 — whose kernels stop at
  compute 9.0 and JIT into the ~70× regression measured on the RTX 5060.
- **Streaming transcription.** Dictation used to re-transcribe the whole clip every 2.5s, so each
  tick got slower as you talked. Now the tail past the last commit is re-transcribed every ~1.2s for
  the preview, and once that tail passes ~8s the text up to the last natural pause is transcribed at
  full quality and *frozen* — `findSilenceBoundary` (`src/shared/audio.ts`) picks the cut, keeping
  clear of the first 2s and last 0.9s so it never splits a word. Work per tick is bounded however
  long someone talks; stopping transcribes only what is uncommitted. A short recording commits
  nothing and is still transcribed whole in one pass.
- **Spoken replies.** "Speak replies" stays off by default and the system voices stay the default
  engine; picking piper downloads the rhasspy build and one voice, and main renders each utterance
  to a WAV the renderer plays (it owns the audio output). If piper is missing or fails, speech falls
  back to the system voices instead of going silent.

## M8.1 Undo in Cowork, git beyond commit, and memory on demand (v7.4.0)

Two gaps carried since M2 and M3, plus a way to ask for memory rather than wait for it — each closed
by extending machinery that was already there rather than adding a parallel one.

### Undo for Cowork file changes

Code sessions outside git already saved the original of every file before first changing it
(`code/snapshots.ts`, driven by `ToolContext.beforeChange`), which is what let their Changes pane
diff and discard without a repository. Cowork tasks passed `beforeChange: undefined`, so nothing was
kept and nothing could be undone.

- `agent/runner.ts` now installs the hook for **any** task without git (`!code || !code.isGit`), so
  Cowork gets snapshots on the same code path. Git Code sessions still pass `undefined` — the
  checkout's own history is the better record there.
- New `tasks:changes` / `tasks:fileDiff` / `tasks:revertFile` handlers reuse `snapshotChangeSet`,
  `snapshotFileDiff` and `snapshotDiscardFile` unchanged; Cowork never uses git, so the snapshot path
  is the only one they need.
- A **Changes** section in the task side panel lists what the task changed with +/− counts, expands
  to the diff (the existing `DiffView`, not Monaco — it has to read in a 320px panel), and undoes one
  file at a time behind a confirm step. Reverting an edit restores the original; reverting a created
  file deletes it.
- `chat:delete` now drops a conversation's snapshots, the way `code:deleteSession` already did.

### `/update-memory`

Memory generated from chats already existed as a background pass (`customize/memory-auto.ts`), but it
only ran on its own, 90 seconds after a conversation went idle and only with the setting on. The same
extraction is now also reachable on demand.

- `runAutoMemory` takes a `force` flag and returns what it did (`MemoryUpdateResult`: titles saved,
  titles removed, or a reason nothing was kept). The automatic and on-demand paths are the same code.
- `/update-memory` is a built-in command in every composer. It runs the pass whether or not automatic
  memory is on, and whether or not the conversation changed since the last pass — the user asked for
  it. **Incognito chats still refuse**, as they do everywhere else.
- Saving nothing is a normal outcome, not a failure: "Nothing saved — nothing here was worth
  remembering" rather than an error, so the command is safe to type on any chat.

### Pushing, pull requests and conflict resolution

- **Push** (`code:push`): `git push -u origin <branch>` the first time, plain `git push` once the
  branch tracks. Offered whenever the session has a branch and a remote is configured.
- **Pull requests** (`code:createPullRequest`, `code/gh.ts`): shells out to the **GitHub CLI**, so
  Cellar never handles a token — `gh` already carries the user's own sign-in. The button appears only
  for a worktree session on a GitHub remote whose branch differs from its base; a missing or
  signed-out `gh` comes back as instructions rather than a failure. An existing PR for the branch is
  detected (`gh pr view`) and offered as "View pull request" instead.
- **Conflicts:** `mergeSession` no longer aborts when a merge conflicts. It leaves `MERGE_HEAD` in
  place and reports the conflicted files, and a "Resolve merge conflicts" dialog edits them with
  git's own `<<<<<<<` markers in a Monaco editor — the same thing a person does on the command line,
  which is why no three-way merge editor was needed. "Continue merge" refuses while any marker is
  left, then stages **only** the conflicted paths and commits; "Abort merge" is always available.
  Any other merge failure still aborts and cleans up as before.
- A merge already sitting in the checkout (one Cellar did not start) surfaces as a banner with a
  Resolve button instead of opening the dialog by itself.

Tests: 296 unit tests (8 new: the agent loop snapshotting and undoing a Cowork edit end to end, the
conflict continue/abort flows, GitHub remote-URL matching, a real push to a local bare remote, and
`/update-memory` keeping, dropping and refusing) and 20 Playwright tests (1 new). The Cowork test now
also undoes the file it wrote; the memory test types `/update-memory` on a chat worth remembering and
on one that is not; the new Code test commits, pushes to a bare remote, hits a real conflict, resolves
it in the dialog's editor and continues the merge.

### Technical notes learned in M8.1

- **Conflict resolution happens in the repository, not the session's worktree.** A worktree session
  merges its branch into the base branch checked out in `repoRoot`, so the conflicted files are in
  `repoRoot` — which the Files pane (scoped to `workspace.root`) cannot reach at all. The dialog
  needs its own repoRoot-scoped IPC, with containment checked through `Workspace.open(repoRoot)` and
  the path verified against the live conflicted-file list rather than trusted from the renderer.
- **`git add -A` after resolving is too broad**: it sweeps unrelated files in the checkout into the
  merge commit. Stage the conflicted paths explicitly (`add -A -- <paths>`, which still handles a
  delete/modify conflict).
- **The e2e suite runs the built bundle** (`out/`, via `package.json`'s `main`), not the sources —
  `npm run build` before `npx playwright test`, or Playwright silently tests the previous build.
- **A Code session that is still open holds its worktree on Windows**, so a test that does not delete
  the session through the UI must clean up with `rmSync(..., { maxRetries, retryDelay })` inside a
  try/catch — the same lock `removeWorktree` already retries around.

### Technical notes learned in M8

- **`WebContentsView` bounds are window pixels, the renderer measures CSS pixels.** They differ by
  `webContents.getZoomFactor()`, so a zoomed window puts the page in the wrong place unless the
  panel's rectangle is scaled by it.
- **A native view floats above the whole renderer.** Leaving the browser panel open changes every
  later layout — an end-to-end test that opened it and walked away made a *different* test's approval
  button unclickable. The panel closes the artifact panel and vice versa for the same reason.
- **`executeJavaScriptInIsolatedWorld` shares the DOM but not the JavaScript context**, which is what
  makes `click`/`fill`/`read` safe against a page that has redefined `Element.prototype.click` or
  `JSON.stringify`.
- **A circular import bites at module-evaluation time, not at call time.** `tools/index.ts` →
  `call.ts` → `modules/registry.ts` → `chat/orchestrator.ts` → `runner.ts` → `tools/index.ts` left
  `MODULE_IDS` undefined inside `z.enum(...)`, which fails with "Cannot convert undefined or null to
  object" from zod rather than anything about imports. The fix is a leaf module (`modules/catalog.ts`)
  holding what both ends need at load time; function bodies can keep the cycle.
- **`tsconfig.node.json` does not include `src/renderer`**, so a unit test cannot import a renderer
  module even when the code in it is pure. Pure helpers that tests want belong in `src/shared`.
- **A one-shot schedule needs an instant, not a cron expression.** Five-field cron has minute
  granularity and repeats yearly, so `fire_at` plus `one_shot` is simpler than trying to express
  "once, in 90 seconds" as a pattern — and the row still feeds the existing OS wake job unchanged.

---

## M8.2 Playground (v7.6.0)

Two models, one prompt, side by side — the shape people actually compare models in. Built entirely on
machinery that already existed: no new IPC, no new inference path, no new storage.

- **One incognito conversation per side** (`chat:send` with `incognito: true`), created with the
  first prompt and kept until Clear. That is where streaming, thinking blocks, the agent-tool path,
  generation stats, model loading status, artifacts and `chat:stop` all come from for free, and it is
  why the sides hold their own history, so follow-up prompts are a real conversation on each.
  Passing `title` up front keeps both chats out of auto-titling, which would otherwise cost an extra
  generation per side per round.
- **Sequential by design.** The left model answers first; the right one starts the moment the left
  one's stream reaches a final state. Two local models generating at once would fight over the same
  GPU and report speeds neither would reach alone, so the comparison would be worth less than the
  time it saved. `stores/playground.ts` runs the sequence outside React, so leaving the page does not
  interrupt it.
- **Rounds are stored, not derived.** The store keeps `rounds: { prompt, cells: { a, b } }` with the
  assistant message id per side, and the page looks those ids up in the two conversations.
- The page renders its own trimmed answer component rather than reusing `AssistantMessage`: retry and
  branch switching there act on the globally selected model, which is not what a side means here.
- `ModelPicker` grew an optional `onSelect`, so a picker can choose for one column instead of for the
  whole app. Thinking level stays global — both sides should be asked the same way.

### Following up with one model (v7.7.0)

Comparing two models is only the first half: as soon as one of them goes wrong you want to carry on
with *that* one. Real use turned this up immediately — a model paused mid-task with "the model
repeated the same call 4 times in a row. Reply 'continue'…", and the shared composer had no way to
reply to only that side.

- `run()` takes the sides to ask as the keys of its setup, so one side alone is a follow-up and both
  is a comparison — no separate code path. The side left out is recorded as `notAsked`, which is what
  its column and the round's "→ Model 2 only" marker read from.
- **Follow up** under an answer aims the composer at that model (the target is also a menu next to
  the send button, and the placeholder says who it is talking to). **Continue** appears only on a
  turn the agent loop paused — `stopReason` of `step-limit`, `repeated-calls` or `browser-step-limit`
  — and sends the literal "continue" to that side, which is the reply the pause message asks for.
- The composer grew the Chat tools menu (`ToolsMenu`/`ToolsDialog`, scope `chat`), since Playground
  rounds go through the same agent loop and were already running web search and connector tools.

Tests: the Playwright test now covers a one-sided follow-up and a real paused turn — the mock server
answers "loop forever" with the same `calculate` call every time, so the runner hits its repeated-call
limit exactly as a stuck local model does, and the test clicks Continue and checks the resumed round
went to that model alone.

Tests: 297 unit tests and 21 Playwright tests (1 new: both columns answer the same prompt, the second
model waits its turn while the first streams, stopping ends the round instead of handing the prompt
on, each side keeps its own model's behaviour, and nothing reaches the database).

### Technical notes learned in M8.2

- **Index-aligned columns drift.** Pairing the two transcripts by turn index looks right until a
  round is stopped before the second model starts: from then on every later answer sits one row off,
  under the wrong prompt. Recording each round's message ids per side is the fix — the rows are then
  what actually happened, not a guess from two lengths.
- **Waiting for a turn to end is a store subscription, not a poll.** Both the plain chat path and the
  agent path always emit a final `chat:stream` event (the `finally` in `generate`, the explicit emit
  in the runner), so awaiting `!isLive(event)` on the streams store covers a completed, stopped,
  errored and empty-response turn alike.

---

## M9 Study — delivered (2026-09-23, v8.0.0)

Study in the sidebar opens a shelf of PDFs. A book opens with the tutor on the left and the pages on the right — the creator's sketch: "upload my science book, fill the questions and talk about it with the AI as I would on paper." The PDF file itself is never changed; Cellar keeps its own copy and an annotation layer, and exports a copy with the notes drawn in.

The Math rule carries over: **the model says what to write and which question it belongs to; Cellar works out where.** A local model cannot be trusted with page coordinates any more than with arithmetic.

- **Books** (`src/main/study/`, migration 12): `books` (the copy lives in `~/.cellar/books/<id>.pdf`, deduplicated by SHA-256), `book_pages` (each page's text as positioned lines), `book_fts` (BM25) and `book_vectors` (page embeddings when an embedding model is set, filled in the background). Importing reads every page once with `unpdf` (text runs grouped into lines that keep two columns apart, the outline resolved to page numbers, page sizes, the title from the metadata): about 2 ms a page for a text-only 300-page book. Password-protected and non-PDF files are refused with a sentence that says so.
- **Chats about a book**: conversations of kind `study` with `task.study = { bookId, mode, context }`. A book has any number of chats and they all share its notes; the reader opens the latest one and the title menu starts a new one or goes back to an earlier one.
- **What the model reads** (`context.ts`): a picker next to the composer — this page, from the chapter start to here (the outline gives the start), pages you type (`12-15, 20`), or the whole book — with a token estimate. Pages go in as text with everything written on them placed under the line it sits next to ("the user wrote "Newton""), plus which numbered questions on the page the user has answered and which are still open. A range too long for the budget keeps the page on screen and its neighbours and says which pages were left out; "whole book" on a real textbook becomes a search for the question (BM25 fused with embeddings). Selected text rides along as "this".
- **Tutor and Solve** (a switch at the top of the chat). Tutor explains, hints, points to pages and checks work: checking means marking — ✓, ✗ or ~ with a few words next to the user's answer, like a red pen — and it never gives away an answer the user has not tried. Solve writes answers onto the page in its own colour. `write_answer` is not even offered in Tutor mode, and `mark_answer` refuses when the only answer there is the model's own.
- **Tools** (`tools.ts`): `read_pages`, `search_book`, `go_to_page` (turns the viewer), `highlight`, `add_note`, `write_answer`, `mark_answer`, `erase` (its own notes only — the user's writing is theirs), `look_at_page` (vision models) and `calculate`.
- **Placement** (`shared/study/anchor.ts`): text is found by question number ("3", "Soru 3", "Question 3") or by words, folding case, accents and the Turkish dotted/dotless i, falling back to the first words of a paraphrased question and then to the line sharing the most words. An answer goes on a printed blank in the question (shrunk to fit), on the dotted answer line under it, in the empty space below (stepping past earlier writing), to its right, or — when the page has no room — into a margin note. A tick goes right after the user's answer. Blanks are measured exactly from the page's glyphs (`glyphs.ts`, below).
- **Viewer** (`components/study/`): pdf.js's own `PDFViewer` (continuous pages, virtualised, text you can select, links, outline menu, search over the book). The page opens fitted to the view; a zoom menu (fit the page, fit the width, 50–200%) and Ctrl + wheel resize it, the choice is kept, and a fitted page re-fits when the chat panel or the window changes size, with Cellar's layer mounted into every rendered page. Tools: select, highlighter (select text and it is highlighted), pen, marker, typing on the page, sticky notes, eraser (stroke by stroke), colours, undo/redo, keyboard letters for each. Selecting text offers Highlight, Ask and Explain. Page citations in replies — "(p. 12)", "pp. 45–48", "sayfa 12" — are links that turn the page; when the tutor writes somewhere you are not looking, a pill says where.
- **Pictures for vision models**: the viewer draws the page with the annotations on it and sends it — automatically when the page is scanned or has handwriting, always, or never (a setting in the picker). `look_at_page` asks an open viewer for a page over IPC, so no second renderer ships in main.
- **Export**: pdf-lib draws highlights, typed text (Segoe UI embedded, so Turkish letters work), handwriting and marks into a copy, and notes become real PDF comments that open in any viewer.

Tests: 412 unit tests (2 new files) and 22 Playwright tests (1 new). `tests/unit/study.test.ts` covers page lists and scopes, line grouping, finding questions (numbers, Turkish, paraphrases), every placement path, notes and marks, annotation checking and the page text the model reads. `tests/unit/study-session.test.ts` imports a real PDF drawn with pdf-lib and runs a scripted tutor through the agent loop in both modes (tools offered, marks after the user's answer, the refusal to write in Tutor mode, the blank found exactly), save conflicts, exporting and removing a book, plus a Segoe UI blank measured to within 0.1 pt. The Playwright test imports a worksheet, types an answer on the page, has a scripted tutor highlight, mark and leave a note, follows a page link, fills a blank in Solve mode, draws and undoes a pen stroke, sends two pages as context and exports.

Real software (throwaway profile, Ollama qwen3.5:9b on the RTX 5060, `scripts/study-smoke.mjs`): a generated Turkish science chapter with the student's answers already on page 3 (one right, two wrong, one left empty).
- **"Cevaplarımı kontrol eder misin?"** — three `mark_answer` calls straight away (✓ for 1, ✗ for 2 and 4 with "150÷3=50, 45 yanlış"), a short summary, and question 3 left for the student. 36 s.
- **Whole book: "Fotosentez nerede gerçekleşir…"** — answered from page 1 with a clickable (p. 1), and turned the viewer to that page itself (`go_to_page`). 18 s.
- **Solve: "3. sorudaki boşluğu doldur."** — "oksijen" written exactly on the blank. 22 s.
- **Export**: the copy with the notes, rendered with pdfium, shows the typed answers, the ✓/✗ marks and comments, and the filled blank, with Turkish letters intact.
- The first runs are why several rules exist: the model asked "should I mark them?" instead of marking (the prompt now says checking *is* marking), gave away question 3's answer (each page now states which questions are answered), marked its own answer (refused, with a message that ends the loop), and wrote "doğru ✓" as a comment next to its own ✓ (symbols and verdict-only comments are dropped). Answers first landed on the word before the blank — see the Segoe UI note below.

### Known gaps and follow-ups from M9
- **Form fields** in a PDF (AcroForm) are shown but cannot be filled in and saved; type on the page instead.
- **Blanks drawn as lines** (a vector rule rather than underscores or dots) are not detected as blanks; the answer goes under the question instead of on the line.
- **Scanned books** have no text to search or place against: the tutor reads them through page pictures (vision models only), and notes go in the margin. OCR on import would fix both.
- **Handwriting** is read only as a picture by a vision model; answer checking is reliable for typed answers.
- **Highlights the model makes** use estimated character widths inside a line (Arial metrics), so their ends can be half a character off in narrow or wide fonts; blanks are exact.
- **EPUB and other formats** are not books yet — only PDF.

### Technical notes learned in M9
- **pdf.js cannot fetch its own data files from `file://`.** Character maps, standard fonts and the JPEG 2000/JBIG2 decoders are loaded by URL, which fails for an app served from a file. pdf.js 6 takes a `BinaryDataFactory` (`fetch({ kind, filename })` → bytes) with `useWorkerFetch: false`, so the viewer asks the main process over IPC (`study:pdfAsset`), which reads them from `node_modules/pdfjs-dist`. That is why pdfjs-dist is a runtime dependency; `electron-builder.yml` drops its builds, types and legacy code, leaving about 4 MB.
- **`pdf_viewer.mjs` reads the library from `globalThis.pdfjsLib`.** Set it before importing the viewer module, and load the worker with Vite's `?worker` like Monaco's.
- **pdf.js clears unknown children of a page's div whenever it re-renders it** (`PDFPageView.reset`), so the annotation layer is re-attached on every `pagerendered` event and rendered through a React portal into that host.
- **Character widths differ too much between fonts to find a blank by counting.** An underscore is 0.415 em in Segoe UI and 0.556 em in Arial; with Helvetica metrics the blank in "…verilen gaz __________ gazıdır." came out 9 pt early and the answer covered "gaz". No single table fixes every font (tried: the best compromise was still 1.1 em off in Georgia). The exact fix replays the page's text operators from `getOperatorList()` — font size, character and word spacing, horizontal scaling, TJ adjustments, the text and transformation matrices, form XObjects — using each glyph's real advance, which pdf.js already puts in the `showText` arguments. It is done only for the page being written on, when an answer is placed, so importing stays fast.
- **A 9B model follows "do X" better than "don't ask before X", and follows facts better than rules.** Saying which questions are answered, as a line on each page, stopped the answer leaks that the rule alone did not.
- **Test mocks drift with prompts.** The memory rewrite before this milestone changed the memory pass's system prompt (and moved the transcript into it), which quietly broke the skills/memory e2e test's mock; it now recognises both prompts and reads only the conversation part.

## M10 Computer use — built (2026-09-23, not released yet)

The user asked for "Cellar Computer Use, like ChatGPT's". The model sees the Windows desktop and
works the real mouse and keyboard in the user's own apps, from Chat, Cowork and Code (not Math,
Design or Study, which have their own canvas). Off by default: Settings → Computer use, or "Use the
computer" in the composer's tools menu.

The M6 rule carries over: **a local model never guesses pixels when Cellar can find the thing.**
Windows UI Automation lists the buttons, fields, links and list items on screen; Cellar numbers them
on the screenshot (Set-of-Mark) and in a text list, and the model says `element=12`. x/y is the
fallback for canvases and games, in whichever space the model was trained on.

- **Helper** (`src/main/computer/helper.cs`): C# compiled on first use with the `csc.exe` every
  Windows ships (.NET Framework 4, C# 5 syntax), cached as `~/.cellar/computer/cellar-computer-<hash>.exe`,
  and spoken to over stdio (one JSON line each way; `helper.ts`). No native Node module, nothing to
  download, nothing in the installer. Per-monitor DPI aware, so every coordinate is a physical pixel.
  - `observe`: the display (or a zoomed region, up to 2×) captured with GDI, scaled to the screenshot
    size (1280 by default), numbered boxes drawn with System.Drawing, JPEG; plus the foreground window,
    popups and menus above it, their controls (one cached `FindAll`, 3.5 s budget on its own thread),
    the static text on screen (a calculator's display, a dialog's message: "Text on screen: …"), the
    open windows (Alt+Tab rules) and the pointer. About 250 ms on the dev machine.
  - Input with `SendInput`: eased pointer glides (hover effects fire, the user can follow it), clicks,
    double clicks, drags, wheel notches, Unicode typing, shortcuts. `{ch}` keys go through
    `VkKeyScanEx` with the foreground window's layout, so "ctrl+." works on a Turkish keyboard.
  - Window focus (a harmless injected key-up lifts the foreground lock, `AttachThreadInput` as the
    fallback), `shell:AppsFolder` for the Start menu's app list, `TextPattern` visible ranges for reading.
  - A low-level mouse hook counts only events Windows did not flag as injected: that is how Cellar
    knows the *user* moved the mouse.
- **Tools** (`agent/tools/computer.ts`, category `computer`): `computer_screenshot` (`wait`, `zoom`),
  `computer_click` (element or x/y, right/double, held modifiers), `computer_type` (focus an element
  first, `clear`, `enter`), `computer_key`, `computer_scroll`, `computer_drag`, `computer_move`,
  `computer_open_app` (Start-menu name with aliases — "calculator" finds "Hesap Makinesi" — a URL, or
  a path; waits for the new window and focuses it), `computer_windows` (1 is always the active window),
  `computer_read`, `computer_hand_over`. Every action returns what it did plus a fresh look, so the
  model checks each step without an extra round. Anthropic-style arguments (`coordinate: [x, y]`,
  `start_coordinate`), `"[12]"`, key arrays and xdotool names ("Return", "Page_Down") are accepted.
  Plan and Ask modes keep only the screenshot and read tools. Text-only models get no image and work
  from the list, the screen text and the keyboard.
- **Controller** (`computer/controller.ts`): one run at a time has the screen. Its first step minimizes
  Cellar (restored when the reply ends), shows the overlay and registers Ctrl+Alt+Esc. Before each step:
  did the user take over (real mouse events since the last step, or Cellar's window brought back)? Then
  wait for Resume on the bar and report that the step was not done. Guards: never Cellar's own windows
  (clicks, typing, focus), never an app on the blocked list (password managers by default; the model
  gets no pixels of it either), never typing into a UI Automation password field.
- **Approvals**: the first step of a task (or chat reply) asks once — "Let Cellar use your computer",
  with **Allow until done** — and anything that sends, pays, deletes, publishes, signs out, confirms,
  closes a window, presses Shift+Delete / Ctrl+Enter / Alt+F4 or types what looks like a card number
  or IBAN asks every time (English and Turkish words; `shared/computer.ts` `riskOf`). While Cellar's
  window is out of the way the bar shows the same Allow / Deny. The global Manual / Auto / Bypass mode
  applies as for every other tool.
- **Overlay** (`computer/overlay.ts`, `pages/ComputerPill.tsx`): a click-through glow around the screen
  with a ripple at each click, and a bar at the top (what it is doing, Stop; Resume after a takeover;
  Done after a hand-over; Allow / Deny). Both windows are non-focusable and excluded from capture
  (`setContentProtection`), so the model never sees them; a click aimed under the bar hides it for
  that moment.
- **Context** (`agent/history.ts`): only the latest looks keep their screenshot and element list (two
  on a 16K window, three from 24K); older ones shrink to what the step did. They are cut in batches —
  the window grows 1, 2, 3 and starts again at 1 — so two steps out of three the local server reuses
  its prompt cache and only processes the new screenshot. Element lists are capped at 80 lines below
  24K. `computer_read` returns at most half the usual tool budget.
- **Transcript and Settings**: steps say "Clicked element 12", "Typed …", "Opened Calculator", with the
  screenshot the model saw when expanded. Settings → Computer use: numbered boxes, screenshot size,
  how the model points (Auto / pixels / 0–1000), display, move Cellar out of the way, pause on mouse,
  step limit (60), blocked apps, and **Take a look**, which shows exactly what a vision model gets.

Tests: 438 unit tests (`tests/unit/computer.test.ts`: coordinates in both spaces on an offset
display, key parsing, risk words in English and Turkish, card numbers and IBANs, blocked apps, the
screen description, Start-menu matching with Turkish names, argument shapes, batched history cuts,
approvals, the tools in the agent loop with a scripted model — offered and described, asking first,
plan mode looking but not touching, a clear error when off — and the real helper compiled with csc,
taking a marked screenshot without touching anything, with the mouse hook on). 23 Playwright tests:
the new one takes a look from Settings, has a scripted vision model ask, look with the bar on screen,
receive the screenshot, and then try Shift+Delete, which is denied on the bar (nothing is pressed).

Real software (`scripts/computer-smoke.mjs`, throwaway profile, Ollama qwen3.5:9b on the RTX 5060,
16K context, Turkish Windows 11):
- **"Open the Calculator app and work out 1234 × 5678"** — `computer_open_app("Calculator")` found
  "Hesap Makinesi", `computer_type("1234*5678=")`, read "Ekran değeri 7.006.652" from the screen text
  and answered 7,006,652. 61 s, 2 steps. Later runs of the same prompt split the numbers or "typed"
  button labels; they still ended at the right answer, and typing a visible button's exact label now
  presses it.
- **"Open Windows Settings, go to System and then About…"** — Ayarlar opened, Sistem clicked by
  number, scrolled, Sistem bilgisi clicked, "Windows 11 Pro, 25H2" read from the page. 81 s, 4 steps
  (158 s and 6 steps before the batched cuts and the window-numbering fix).

### Known gaps and follow-ups from M10
- **Windows only.** The helper is Win32 and .NET Framework; macOS and Linux need their own.
- **One display at a time** (Settings picks which). Windows on another display are listed but not seen.
- **UI Automation coverage varies**: games, remote desktops, some Electron and Java apps expose little
  or nothing; the model falls back to x/y from the screenshot, which a 9B model does far less reliably.
- **Keyboard takeover is not detected**, only the mouse (a keyboard hook looks too much like a
  keylogger for an unsigned, locally compiled helper).
- **Risk detection reads labels**, so an icon-only "send" button or a form submitted with Enter does not
  ask; the prompt tells the model to confirm such steps are what the user asked for.
- **Chats ask again every reply** (their task state is not saved); Cowork and Code ask once per task.
- **Small models wander**: the same prompt can take 2 steps or 12. The step cap (60) and the repeated-
  call guard stop a model that is stuck.

### Technical notes learned in M10
- **Comparing pointer positions is the wrong takeover test.** A run with nobody at the machine paused
  itself: something between two steps moved the pointer. A `WH_MOUSE_LL` hook that ignores
  `LLMHF_INJECTED` events counts only a real mouse, is immune to programmatic pointer moves, and does
  not see Cellar's own `SendInput`. `SetCursorPos` does not reach low-level hooks at all.
- **Cut old screenshots in batches, not one per step.** Trimming the look from two steps ago changes
  the prompt just before the two newest screenshots, so a local server re-encodes both every step.
  Growing the window 1→2→3 and then resetting keeps the prefix stable two steps out of three; steps
  went from 25–45 s to about 17 s on qwen3.5:9b.
- **Number windows the way a model reads them.** With "Other windows: 1. …", qwen3.5 passed
  `window: 1` meaning the active window, read a different app's whole text into a 16K context and
  forced a compaction. The active window is window 1 now.
- **Static text matters as much as controls.** A calculator's display and a dialog's message are UI
  Automation `Text` elements, not controls; without the "Text on screen" line the model clicked keys
  without knowing what it had entered.
- **WDA_EXCLUDEFROMCAPTURE hides a window from every capture path**, including GDI `BitBlt` — which is
  what keeps the bar out of the model's screenshots, and also why the bar cannot be verified from a
  screenshot of the desktop; the e2e test checks it through its own window instead.
- **csc.exe is C# 5**: no string interpolation, `?.`, expression-bodied members or `out var`. Git Bash
  turns `/flag` arguments into paths (use `-flag`, or `MSYS_NO_PATHCONV=1`).
- **The main process can import text with `?raw`** (electron-vite passes it through); the node
  tsconfig needs a `declare module '*.cs?raw'` for it.


## Computer use with a decision model — built (2026-11-28); Kev-4B measured on made-up screens

Idea (the user's): a small chat model plus an open-weight "System One" decision model (as in TypeSafe's Jev, but local) should do computer use faster than the chat model alone.

- **Setting** `computerDecisionMode`: `llm` (default) | `hybrid` (the chat model gets `computer_auto(goal, texts, max_steps)`) | `decision` (no chat model: the message is the goal, quoted text may be typed; no auto title or follow-ups).
- **Code:** `shared/decision.ts` (options, questions of at most 40 with a final round), `main/computer/quick.ts` (the loop), `main/computer/decision-server.ts` (its own llama-server, `POST /v1/systemone`, idle stop after 5 minutes). Decision models are recognised by the GGUF key `{arch}.decision.type` and hidden from chat model lists.
- **Stops** when under the confidence threshold (default 40%), when a step changes nothing, before a click whose name looks like sending, paying or deleting, and in a blocked app. Unnamed, disabled and password controls are never offered.
- **Kev-4B Q4_K_M on b12588-mix, CPU only (2026-11-28):** the request and reply shapes match; it accepted 255 options in one question. On 18 made-up screens through `decide()` it picked right 14 times (3 misses handed back, 1 wrong click); at the 40% default it clicked no wrong control and 12 right ones. The two goal-reached screens scored 0.86 and 0.99, unreached ones at most 0.46. CPU time per decision: about 3-5 s at 10-18 controls, 8 s at 33, 31 s at 113, so the CPU setting is too slow for real use.
- **GPU (RTX 5060 8 GB, same screens and picks):** about 0.13-0.2 s per decision at 10-18 controls, 0.3 s at 33, 0.8-1 s at 113; a worst case of 150 long-named controls took 6.3 s. The first settings (`-c 16384 -ub 4096`) took 6.5 GB; now `-c 8192 -b 2048 -ub 1024 -np 1` takes 4.4 GB, and questions are cut at 2000 characters of options so each fits the micro-batch.
- **Still to verify:** a run that clicks in a real app, accuracy on real screens, the Settings page by eye, and sharing the card with a chat model (about 2.5 GB is left; the decision server is not counted by `maxLoadedModels` or the fit logic).
- **Not built:** screenshots for the decision model (text only), a YOLO detector for canvases, a benchmark comparing the three modes.

## M11 Image — built (2026-09-25, not released yet)

The user found Qwen Image 2.1 in Model Hub search, downloaded it, and asked for a place to use it. Their sketch: reference images on the left, the image in the middle where you can draw on it to point at what to change ("remove the bracelet I circled in red, make the thing in yellow bigger"), model settings on the right, and Design able to use it.

**Model.** Qwen Image 2.1: a 7B single-stream DiT that both generates and edits, up to 10 reference images, trained to follow edits marked with circles, painted annotations or masks, RGBA output with the prefix "This is an RGBA image with transparency." Three files:
- denoiser `unsloth/Qwen-Image-2.1-GGUF` (the user has `qwen-image-2.1-Q5_K_S.gguf`, 4.5 GB),
- text encoder `unsloth/Qwen3-VL-8B-Instruct-GGUF` `Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf` (5.1 GB),
- VAE `unsloth/Qwen-Image-2.1-FP8` `vae/qwen_image_2.1_vae_bf16.safetensors` (0.7 GB).

Unsloth's suggested settings: 20 steps, cfg 6.0, euler, 1024×1024; aspect ratios 1:1, 4:3, 3:4, 3:2, 2:3, 16:9, 9:16 up to 2752×1536. References are named in the prompt as `<image1>`, `<image2>`…, image 1 being the one edited; good edit prompts give each image one role and say what must stay unchanged before the change.

**Runtime.** Cellar downloads and runs **stable-diffusion.cpp** (leejet/stable-diffusion.cpp, Windows CUDA 12 build + its cudart zip) the way it runs whisper.cpp: a release picked from GitHub, kept under `~/.cellar/runtimes`, no Python. ComfyUI is not required.

**VRAM on 8 GB.** Denoiser 4.5 GB + encoder 5.1 GB do not both fit next to a chat model. Plan: unload the chat model before a generation (reload after), run the encoder first or on the CPU, and let sd.cpp offload what it must.

**Surface.** A new sidebar mode, **Image**:
- Left: numbered reference slots (up to 10) — drop, paste, attachments, earlier results.
- Middle: the canvas with markup tools (brush, circle, arrow, text) in a few colors; the marked image goes to the model as image 1, since the model is trained on marked edits (keep the clean copy per version; fall back to clean + marked as two images only if marks leak into results). A version strip under it; branch from any version. The prompt box sits under the canvas.
- Right: aspect, size, variations, seed lock; steps, cfg, sampler under Advanced; model files.
- **Improve prompt**: an optional button that rewrites the prompt with a small chat model on the CPU (gemma-4-E2B does 20–30 tok/s there), so the GPU stays free for the image model.

**Elsewhere.** `generate_image` and `edit_image(prompt, images[])` tools for Design, Chat and Cowork, returning an `attachment:<id>`; "Open in Image" on a Design image, and back to the artboard.

**Order.** 1) sd.cpp runtime + one real image from the CLI on this GPU; 2) main-side service (queue, VRAM handoff, progress); 3) the Image page; 4) markup + edits; 5) tools for Design/Chat/Cowork.

### Delivered
- `src/main/image/runtime.ts`: installs the newest leejet/stable-diffusion.cpp Windows build that has the chosen variant (CUDA 12 + its cudart zip for NVIDIA, Vulkan, CPU) into `~/.cellar/runtimes/stable-diffusion.cpp/<variant>`; finds the model files anywhere in the models folder by name and downloads missing ones from Hugging Face under `<publisher>/<repo>` like Model Hub (the vision part goes next to its encoder). Image GGUFs carry no metadata (only `model.diffusion_model.*` tensors), so the llama.cpp model list leaves them out by file name.
- `engine.ts`: one job at a time through `sd-cli` (`--offload-to-cpu --diffusion-fa`, euler, `-r` per input picture, `--llm_vision` for edits, `--backend vae=cpu` for Clean decode); unloads chat models that hold graphics memory first (not ones loaded wholly in RAM); follows the log for stage and step (the tensor-loading bars count GB/s and are not steps); variations are consecutive seeds. `runOne` waits for a job, for the tools.
- `store.ts`: `image_projects` (migration 13) with references, versions (parent, prompt, seed, size, time, marked) and settings as JSON; every picture is an attachment, so the orphan sweep skips ones a project uses.
- The Image page (`pages/ImagePage.tsx`, `components/image/Markup.tsx`): home with setup (engine + four files, live download progress), a prompt box, "Edit a photo" and projects; the editor as planned. Marks are composited onto the picture in the renderer (the picture's bytes come over IPC as a blob URL: `cellar-attachment://` is another origin and would taint the canvas), and the prompt gets a note that the marks are pointers to remove. Improve prompt runs the chosen chat model with `gpuLayers: 0`.
- `generate_image` / `edit_image` (`tools.ts`) in chats, Cowork tasks and Design when Image is ready (not Code, Math, Study or incognito); each call lands in an Image project (an edit continues its picture's project) and the picture shows under the tool step. The Design prompt mentions them. Design's inspector has **Edit in Image…** and, once a newer version exists there, **Use the latest from Image**.
- Measured on the RTX 5060 8 GB with the Q5_K_S model: 1024×1024 at 20 steps in about 60 s (cfg 1.0; cfg 6.0 takes ~104 s), a marked edit in about 110–130 s, Improve prompt with gemma-4-E2B on the CPU in ~5 s. `node scripts/image-smoke.mjs` drives all of it through the UI.

### Follow-ups (2026-09-25)
- **Sharing the GPU with chat** (`src/main/system/gpu-gate.ts`): from its first job until the queue is empty, Image holds a gate; llama.cpp and Ollama chat requests that would use the GPU wait at it ("Waiting for Image to finish…") instead of loading next to sd-cli. Requests with no GPU layers (the prompt helper) never wait. Before unloading, a job lets replies that are already streaming finish (up to 2 minutes, "Waiting for a chat reply to finish…"). When the queue empties, the unloaded chat models load again, unless a waiting chat already took the GPU. `node scripts/image-gate-smoke.mjs` checks both on real models (Qwen3.5-9B: back on the GPU 8 s after the picture; a chat sent mid-picture answers once it is done).
- **References** are taken when a job is queued, so changing them does not alter variations already waiting; `edit_image` passes its references with the request instead of replacing the project's.
- **Engine updates:** the Image settings show "Update to <tag>" when a newer build exists (checked hourly); installing unpacks next to the working build and swaps it in only when complete, and refuses while a picture is being made.
- **Save As… and Edit in Image… names:** two regexes had lost their backslashes (every letter except "w" became "-"; "arrow" lost "ow").
- Engine `master-919-19bbbca` measured: 1024×1024 at 20 steps in 68 s, a marked edit in 116 s, GPU decode clean.

### Follow-ups (2026-10-13)
- **Text encoder is a choice:** Image settings have a **Text encoder** picker (`imageEncoder`) listing every Qwen3-VL GGUF in the models folder; the default is still Unsloth's. Edits take the vision part from the chosen encoder's own folder.
- **Picture models are told apart by content:** a GGUF with `general.architecture` (a language or vision model) is never offered as the picture model; picture files have none (`parseGgufArchitecture`, cached per file version). AtomicChat's `Qwen-Image-2.1-Turbo-Uncensored-GGUF` is an abliterated Qwen3-VL **text encoder** with its mmproj, not a denoiser; before this it was offered as one, and as the default when no model was picked.
- `tests/unit/image.test.ts` covers the header parser and discovery on a temporary models folder. Not yet run through sd-cli with a Turbo denoiser (that needs the Turbo denoiser file and a newer engine build).

### Known gaps
- The CUDA VAE decode left a white block on the brightest highlight (CPU decode was clean). Reported as leejet/stable-diffusion.cpp#2050 and fixed upstream by #2054 in `master-914`; the issue's repro on `master-919-19bbbca` (RTX 5060) now has 0 white pixels under the lantern (497 before). **Clean decode** stays for older builds.
- At 1024×1024 the GPU VAE decode first runs out of memory and retries tiled (256×256); the picture is fine, the log shows an error first.
- The GPU gate covers llama.cpp and Ollama; LM Studio, Unsloth Studio and other servers load models on their own and are not held back.
- One model family (Qwen Image 2.1). Other sd.cpp models (Z-Image, Flux) would need their own file sets and defaults.
- No inpainting masks (the marks go to the model as drawing, which it follows well), no upscaling, no reordering of references by drag, no negative prompt.

---

## M12 Benchmark — planned (2026-09-25)

The user compared two local models by hand (Qwen3.8-35B-A3B-Distill against Qwen3.6-35B-A3B-MTP, after the Distill model reviewed Cellar's code and "confirmed" four bugs that were not real) and asked for a benchmark inside Cellar — not only questions: can a model use tools, carry a long task, make something meaningful with tools, find bugs in Cellar's code, reason, "and the list goes on". Decisions (2026-09-25): its own sidebar mode **Benchmark**; a **local judge model** is allowed, only where code checks cannot decide, and its score is shown apart from the objective ones; the first version ships **all suites**.

**Principles.**
- Graded by code wherever possible; the same benchmark version gives every model the same tasks (seeded), so scores compare across models and across runs.
- Tasks a model cannot have memorised: Cellar's own code and git history, problems generated by the M6 solvers.
- Repeats (default 3) show consistency as well as accuracy: the manual test above had a model right 2 times in 3.
- Every result keeps its transcript, so a failure shows *why*.
- One model at a time, loaded with the user's own preset; runs are fixed on temperature, thinking and context, which are shown with the result.

**Suites.**
| Suite | What it asks | Graded by |
|---|---|---|
| Reasoning | Multi-step maths and logic | `generateQuiz` (seeded, exact answers from the M6 solvers); answers compared with `calculate`, so equivalent forms count |
| Instructions | Format, length, language, "only JSON", word limits | Checks in code |
| Tool use | One request, a set of tools: right tool, right arguments, no invented tools, no call when none is needed | The calls compared with the expected ones (no tool is run) |
| Coding | Write a JavaScript function from a precise spec (Roman numerals, CSV with quotes, semver precedence, an LRU cache, topological order, …) | Hidden tests (edge cases included) in a sandboxed process under Node's permission model; every problem's tests are checked against a reference solution in the unit tests |
| Bug hunting | Real bugs from Cellar's git history ("which line, what goes wrong"), clean snippets that must be left alone, and confident wrong claims to reject | Line range + verdict; false positives cost points |
| Long tasks | 15–40 steps in a scratch folder with the real Cowork agent (files, commands, a plan) | A checker reads the folder at the end: files, contents, `node` tests passing |
| Make something | Build a spreadsheet with working formulas, a small web page, a document from notes | Code checks first (the file opens, the formulas compute, the page has what was asked); then the judge scores a rubric, shown as "judged" |
| Speed | Measured on every request, plus a fixed probe | Prompt tok/s, generation tok/s, time to first token, load time, graphics memory |

**Surface.** Sidebar **Benchmark**: a leaderboard (models × suites, speed beside each score, how many repeats), **New run** (models to test, suites, repeats, thinking, fresh seed or the fixed benchmark version; several models run one after another), a run page with live progress and every task's pass/fail and transcript, and a compare view for two runs. Long runs can be scheduled overnight through Scheduled.

**Charts (asked for 2026-09-26, after Artificial Analysis's pages; later).** From data each result already keeps (seconds, completion tokens, tok/s, the reasoning text):
- *Intelligence* — the overall score as a ranked bar chart; *Speed* — tok/s as its twin.
- *Tokens per task*, split into reasoning and answer — the loop finding in numbers (Qwen3.5-9B spent 13,147 tokens on √196). llama.cpp reports one completion count, so the split needs its `/tokenize` endpoint on the reasoning text, or a character-ratio estimate marked as such.
- *Score vs speed* (the local version of their intelligence-vs-cost scatter): score against time per task or tok/s, with the Pareto line and a "best trade-off" corner.
- *Time per task* — median minutes per task, the number that decides whether a model is usable day to day.

**Build order.** 1) runner core, store, Speed + Reasoning + Instructions, leaderboard; 2) Tool use; 3) Bug hunting from git history; 4) Long tasks + Make something on the Cowork agent with folder checkers; 5) judge model; 6) compare view and scheduled runs.

**More questions rather than repeats (2026-09-26).** The user pointed out that repeating the same questions mostly repeats the answers; with two strong models both at 94% on Quick, the benchmark needs more and harder questions to tell them apart. Added: **Coding** (14 problems, 6 in Quick) and **Tool use** (12 cases, 6 in Quick: two lookups in one turn, acting on a search result, recovering from a tool error, a draft that must not be sent, listing before deleting, keeping a JSON file intact but for one value, searching instead of guessing). Models without native tool calling skip Tool use rather than score 0. Then **Bug hunting** (18 cases, 6 in Quick): ten real bugs, five of them from Cellar's own history (the Save As regex without backslashes, the left-to-right fraction division, the scheduler's stale rows, the viz fence that rejected `title="…"`, the benchmark's stale model list) and five classic ones (`forEach(async …)`, an off-by-one slice, rounding before scaling, a `/g` regex with `.test`, `Date` months); four correct snippets that must be left alone, including the `serial()` queue a local model wrongly flagged; and four reviewer claims, two wrong (from that review) and two right. The unit tests run every snippet to prove each bug misbehaves and each correct one works. Next: harder puzzles, long agent tasks.

**Found along the way (2026-09-26).**
- *Multi-token prediction.* Qwen3.5/3.6/3.8 GGUFs from the MTP repos carry their own draft layers (`<arch>.nextn_predict_layers = 1`), but Cellar never passed `--spec-type draft-mtp`, so they ran at plain speed. It now does, when the file has the layers and llama.cpp is b10685 or newer (a Load settings switch, on by default; a draft model or the user's own `--spec-type` wins). GGUF summaries carry a version so cached ones are read again. Measured with the Quick benchmark on Qwen3.6-35B-A3B-MTP: 39.7 → 49.9 tok/s, the same 94%.
- *Separate MTP drafters (2026-09-30).* Gemma 4 ships its MTP head as its own file (`mtp-gemma-4-*.gguf`, ~250 MB, beside the quant or in an `MTP/` folder), so the model file has no `nextn_predict_layers` and the switch never showed (reported on Gemma4-26B-A4B-QAT-Uncensored-HauhauCS-Balanced-MTP). Downloads now bring the drafter along; the library links it to the model in the same folder (or the parent of `MTP/`, schema 15 `local_models.mtp_path`); the switch shows for it and loads with `-md <drafter> --spec-type draft-mtp`; the memory estimate counts its weights on the GPU. Deleting the model removes the drafter unless another model uses it. Speed not yet measured.
- *First Quick results (thinking on, the user's preset):* Qwen3.6-35B-A3B-MTP 94% in ~12 min (~26K tokens); Qwen3.8-35B-A3B-Distill 94% in 4.4 min (8.6K tokens, reasoning in a few hundred characters where Qwen3.5-9B spent 40,000 on √196). Single runs: each model failed a different task than on its previous run, which is what repeats are for.
- *Full results, 2026-09-26 (thinking on, the user's preset, MTP on, one pass each):*

  | | Qwen3.6-35B-A3B-MTP | Qwen3.8-35B-A3B-Distill |
  |---|---|---|
  | Coding (14) | **14/14** | 10/14 — CSV kept the quotes, semver said 1.0.0 = 2.0.0, a double space in number words, slug ignored the "ı → i" rule |
  | Tool use (12) | **12/12** | **12/12** |
  | Bug hunting (18) | 15/18 — two answers ran past 16,384 tokens (the scheduler's stale rows, the `/g` regex); missed the stale model list | 16/18 — found the regex bug but left out the ANSWER line; missed the stale model list |
  | Time for these three suites | ~56 min | ~20 min |

  Both rejected the wrong claims from the review that started all this (the Distill model's own). Both missed the stale-model-list bug (`modelList.cached()` after waiting for the header). Qwen3.6 is the stronger coder; the Distill model is about three times faster at a similar level elsewhere.

**Strata and Qwen3.8-Flash-Next (2026-10-07).** Strata (an inference engine for the 125B Qwen3.8-Flash-Next-Coder on a consumer GPU, IQ1_M, 32K context, MTP) serves an OpenAI-compatible API on `http://127.0.0.1:8080/v1`, so it works as a custom connection with no new provider. Native tool calls and `reasoning_content` come through unchanged. A Cowork task (read notes, write `summary.md`, build an `.xlsx`) finished in 92 s. RTX 5060 8 GB, 32 GB RAM (about 30 GB used): 24–32 tok/s, faster on code.
- *Thinking levels.* Strata takes `reasoning_effort` low / medium / high and `enable_thinking: false`. Cellar guessed `toggle` from the name, so only On/Off showed. A new `effort-off` style (picked for model ids containing `flash-next`) offers Off / Low / Medium / High: Off sends `enable_thinking: false`, the rest send `reasoning_effort` ("on" in the benchmark means medium).
- *Loop guard.* At high thinking the model fell into repetition loops (one line repeated 250–770 times until the 16,384-token cap, 450–690 s per task). The benchmark now stops a task whose reasoning repeats one line of 20+ characters 30 times and marks it failed ("Stuck in a loop…"), then moves on. It only watches reasoning, not the final answer.
- *Results (Full, one pass each, Strata's own sampling defaults unless noted):*

  | | Coding (14) | Time | Tool use (12) |
  |---|---|---|---|
  | High, no penalties | 10/14 — four loops hit the token cap | 50 min | 10/12 |
  | Medium, no penalties | – | – | 10/12 |
  | Off, temp 0.6 / top-p 0.95 / min-p 0.05 / presence 1 / repeat 1.05 | 12/14 — CSV `","` edge case, sliding window | 3 min | 10/12 (picked a wrong tool once) |
  | Low, same sampling | **13/14** — a `const` reassigned in the duration parser | 19 min | 11/12 |

  The Tool use misses are the same every time: it translates "Good morning" as "Good Morgen" (probably the 1-bit quant) and sometimes searches twice where the grader wants one. With the sampling above no loop appeared (most repeats of one line: 7), and the loop guard never fired. Compared with the 35B models: Qwen3.6 14/14 and Distill 10/14 on Coding, both 12/12 on Tool use.
- *Where the sampling lives.* It is in Strata's run config (`sampling` block), because for a custom connection Cellar sends only temperature, top-p, max tokens, seed, presence and frequency penalty. Top-k, min-p and repeat penalty are not sent (Strata names the last `repetition_penalty`). Sending them to custom connections is not done yet.
- *Not done:* Bug hunting on Strata, images (Strata's vision is off in this setup, and Cellar's name guess says no vision), and the Design page with this model.

**Qwen3.6-35B-A3B tuned for this PC (2026-11-03).** The user asked for the 35B "at fullest capabilities" on the RTX 5060 8 GB (PCIe 4.0 x8), Ryzen 5 7500F (6 cores / 12 threads, AVX-512), 32 GB DDR5-6000, llama.cpp b12052. The file is Unsloth's UD-Q4_K_M (21.1 GB: 18.7 GB of experts, 0.46 GB per layer; 2.4 GB of everything else; layer 40 is the MTP layer). Measured with a scratch llama-server and a client that runs a code, a prose and a thinking chat plus an 8K-token prompt, with the user's sampling (temp 0.6, top-p 0.95, min-p 0.05, presence 1, repeat 1.05) or greedy for A/B runs:

| | Writes (user's sampling) | Reads an 8K prompt |
|---|---|---|
| The user's preset (32K, q8_0 KV, fit, MTP off) | 41.9 tok/s | 478 tok/s (16.6 s) |
| Tuned, 32K | **56.5 tok/s** (code 60, prose 49, thinking 61) | **1,105 tok/s** (7.1 s) |
| Tuned, 128K (vision on the CPU possible: 54.9 greedy) | **52.6 tok/s** | 395 tok/s |
| 262K, q4_0 KV (greedy) | 38.7 tok/s | 349 tok/s |

What changed, and why:
- *MTP crashed at warm-up.* `--fit` sizes the model before the MTP draft context exists, so the draft's KV and compute buffers (~440 MiB at 32K, up to ~1.1 GB at 262K) are never counted. With the default 1,024 MiB margin the load ran out of VRAM at warm-up (`CUDA error: out of memory` in `ggml_backend_cuda_synchronize`) depending on how much VRAM DWM held at that moment (2.5 GB "dedicated" at night, which nvidia-smi does not show). The user's own log shows MTP switched off two minutes after the first try on 2026-10-13. Cellar now adds `mtpFitExtraMiB(context)` to the fit margin (512 MiB + 3 KiB per token past 32K) and gives the draft context the model's KV types (`-ctkd`/`-ctvd`; f16 by default, 256 MiB instead of 136 at 128K).
- *Draft length 2 when experts spill into RAM.* Every token the model checks reads its own 8 experts from RAM, so a rejected guess costs almost a whole token. With llama.cpp's default of 3, prose at the user's temperature kept 45% of the drafts and ran slower than no drafting (39 vs 42 tok/s); 2 was best everywhere (prose 46, code 55, thinking 59). A confidence cut-off (`--spec-draft-p-min 0.5/0.75`) and probabilistic draft sampling did not help.
- *Bigger prompt batches, smaller as the context grows.* The GPU reads a prompt by streaming the RAM experts (16 GB) over PCIe once per batch: at the default 512 that is 1.2 s per 512 tokens, exactly the 478 tok/s seen. 2048 reads at 1,105 tok/s; 4096 needs a 1.3 GB compute buffer and ran out of memory. The compute buffer grows with batch × context (the attention mask, and flash attention's f16 copies of a quantized KV), so 1024 at 128K pushed attention layers to the CPU (45 tok/s; 512: 54). `moeSpillBatch(context)`: 2048 up to 32K, 1024 up to 64K (56.2 tok/s, 688 tok/s reading), llama.cpp's 512 beyond.
- *Where it applies.* `ServerLaunch.moeSpill` is set when a model has experts and either the user keeps experts on the CPU or the file is bigger than the VRAM budget. The user's own batch, ubatch and `--spec-draft-n-max` always win.
- *The user's preset.* Switched on MTP and set Threads to 10 for this model (Cellar was closed; backup `%APPDATA%\Cellar\cellar-before-qwen-tuning-2026-11-03.db`); context left at 32K. Cellar then builds exactly the measured 32K command: `-c 32768 --fit on --fit-target 1536 -fa on -ctk q8_0 -ctv q8_0 -t 10 -b 2048 -ub 2048 --load-mode mlock -np 1 --spec-type draft-mtp -ctkd q8_0 -ctvd q8_0 --spec-draft-n-max 2`. For 128K (all capabilities, vision included, 52.6 tok/s) only Context length needs changing.

Tried and not adopted:
- *llama.cpp's expert cache* (`--moe-cache-mib`, b12052's `llama-moe-cache.cpp`, the Strata idea of a VRAM cache of hot experts). Strata's layout (all experts in RAM, 3 GB cache): 43 tok/s, below 56 for the same VRAM as fixed expert layers. With `--fit` the cache confuses the fit, which then moves whole layers off the GPU (24 tok/s).
- *Threads.* 6 (the default) 55.4, 8 58.6, 10 **59.4**, 12 59.2 (greedy). SMT helps this CPU by ~7%; not made a default, since it depends on the CPU (hybrid Intel cores may lose). Set Threads to 10 in Load settings on this PC.
- *`--no-host`* (lets llama.cpp repack the RAM experts for AVX-512): +1% writing, but prompts fell to 327 tok/s because the experts are no longer in pinned memory. `--prio 2` and `--poll 100`: no change. `--spec-draft-n-ubatch 512`: reserved the draft's buffer twice and ran out of memory.
- *262K.* Possible with q4_0 KV at 39 tok/s (and 350 tok/s reading, so a full 262K prompt takes ~12 min); with q8_0 the KV and pinned experts exceed the RAM (`VirtualLock` failed). 128K is the practical "everything on" setting.
- *Smaller weights for the experts in RAM.* An importance matrix from 33K tokens of other text (Strata docs, Cellar code; `llama-imatrix`, 85 s), then `llama-quantize --allow-requantize --tensor-type-file` on layers 0-35 only (the ones fit keeps in RAM); layers 36-40 and every non-expert tensor keep their exact bytes (same type = copied). Quality is KL divergence against the original on 8 × 2048 tokens of held-out text (ROADMAP prose):

  | Experts in RAM | File | Writes (greedy / user's sampling) | Reads | Same top token | Mean KLD | PPL |
  |---|---|---|---|---|---|---|
  | Q4_K / Q5_K (the original) | 21.1 GB | **59.4 / 56.5** | 1,105 | – | – | 13.51 |
  | IQ3_S gate/up, IQ4_XS down | 17.3 GB | 45.1 / 42.9 | 1,303 | 91.2% | 0.031 | 13.74 (+1.7%) |
  | Q3_K gate/up, Q4_K down | 17.6 GB | **63.7 / 59.6** | 1,269 | 91.1% | 0.031 | 13.53 (+0.15%) |

  The i-quants' CPU dot products (grid lookups) cost more than the bandwidth they save, so IQ3_S wrote 24% slower: with experts in RAM, the CPU path is compute-bound for i-quants. K-quants have cheap CPU kernels, so Q3_K turned the 22% fewer bytes into +5-7% writing, +15% prompt reading and 3.2 GB less RAM, at the same perplexity but with about 9% of next-token choices changed. For "fullest capabilities" the original stays the default; the Q3_K file is the opt-in speed variant. To rebuild it: the imatrix command above, then `llama-quantize --allow-requantize --imatrix imatrix.gguf --tensor-type-file types.txt --leave-output-tensor --token-embedding-type q8_0 <UD-Q4_K_M.gguf> <out.gguf> Q8_0 10` with `types.txt` setting `blk\.([0-9]|[12][0-9]|3[0-5])\.ffn_(gate|up)_exps=q3_k`, the same layers' `ffn_down_exps=q4_k`, layers 36-40 to their original types (gate/up `q4_k`; down `q5_k`, `q6_k` on 38-39) and `ssm_alpha|ssm_beta|ssm_conv1d=f32` (5.5 min).
**Gemma 4 26B-A4B and GPT-OSS 20B on the same PC (2026-11-03, a quick pass).** Same scratch server and client (user's Qwen sampling, three chats and the 8K prompt), the user's contexts kept. Draft tokens (`LoadConfig.draftMax`, Auto = 2 when experts spill) was added to Load settings the same day.

| | Writes | Reads an 8K prompt |
|---|---|---|
| Gemma 4 26B UD-Q4_K_XL + MTP drafter, 64K q8_0, user's preset | 51.1 tok/s | 601 tok/s |
| Gemma, Cellar's spill defaults with the MTP fit margin (draft 2, ub 1024) | 48.3 | 944 |
| Gemma, same + 10 threads | 52.4 | 947 |
| **Gemma, no MTP fit margin, draft 2, ub 1024, 10 threads** | **55.9** (code 58, prose 49, thinking 61) | **980** |
| Gemma, same with draft 3 (llama.cpp's default) | 52.8 | 960 |
| Gemma without MTP | 43.7 | 1,053 |
| GPT-OSS 20B (MXFP4 experts, F16 rest), 128K f16 KV, user's preset | 26.9 | 685 |
| GPT-OSS, 128K q8_0 KV | 29.5 | 780 |
| **GPT-OSS, 128K q8_0 KV, ub 1024, 10 threads** | **30.1** | **1,241** |
| GPT-OSS, 64K q8_0 KV, ub 1024 | 32.8 | 1,399 |
| GPT-OSS, 32K q8_0 KV, ub 2048 | 33.0 | 2,035 |

- *The MTP fit margin is only for MTP layers inside the model.* Gemma's drafter is a separate file (`-md`), which `--fit` loads and counts like any draft model; the extra 608 MiB at 64K only pushed experts to RAM (52.4 → 55.9 without it). `buildServerArgs` now adds the margin only when there is no `mtpPath`.
- *Draft 2 holds for Gemma too:* 3 helps code (54.6) but loses more on prose (41.7).
- *GPT-OSS is RAM-bound.* At 128K its f16 KV (2.8 GB on the GPU, full attention on half the layers) left 2 of 24 layers' experts on the GPU. q8_0 KV halves that. Threads 6/8/10 made no difference (26.5–26.9): each token reads ~1.4 GB of MXFP4 experts from RAM. Bigger batches read prompts faster but write ~7% slower with f16 KV at 128K (less VRAM for experts); with q8_0 KV, ub 1024 is better on both. `--no-host` kept writing speed and dropped prompt reading to 108–143 tok/s.
- *Presets changed* (backup `%APPDATA%\Cellar\cellar-before-gemma-oss-tuning-2026-11-03.db`): both Gemma 4 26B presets (unsloth and HauhauCS) Threads 10; GPT-OSS 20B flash attention on, q8_0 KV, batch/ubatch 1024, Threads 10, context left at 128K.

**Fewer re-reads between messages (2026-11-28).** The user's agent sessions waited up to 321 s for the first token. A new message dropped the previous reply's thinking from the prompt (Cellar and the chat template both did), and Qwen 3.5-class MoE is hybrid in llama.cpp, so a changed prefix is read again. For templates with `preserve_thinking` (llama.cpp provider, detected in the GGUF), earlier replies now send their thinking and the request asks the template to keep it. When the history passes the auto-compact threshold (the window itself with auto-compact off), all older thinking is dropped at once before anything is shortened or summarized, and `stats.thinkingFrom` records that point.
- *Checked:* unit tests, and the real Ornith-1.5-35B template rendered over a saved 128K coding session: at its four message boundaries the old prompts changed 55K, 63K, 1.7K and 28K estimated tokens from the end; the new ones changed none.
- *Cost:* thinking fills the window faster. In that session it would pass the threshold around the third message, which still costs a long re-read.
- *Not done:* no run against llama-server yet, so real cache reuse (`cache_n`) is unmeasured.

## M13 Voice anywhere — built (2026-10-11, not released yet)

The user asked whether Cellar could do "something like VoiceOS" (YC X25, voiceos.com): a voice layer over the whole desktop with Dictate (speak into any text field, cleaned up and formatted for the app), Edit (rewrite the selection by voice) and an Agent that uses the screen as context and acts across apps, asking before anything consequential. VoiceOS does it in the cloud for $29.99 a month; Cellar does it with whisper.cpp and local models. Decisions (2026-10-11): all three modes at once; hold **Ctrl+Win** to dictate and **Ctrl+Win+Alt** to edit or ask (both changeable); the clean-up is a choice in Settings (off, rules, or AI with a chosen model, on the processor or as loaded). Windows only, like Computer use.

**How it works.**
- *Keys* — the Computer-use helper (`computer/helper.cs`) grew a low-level keyboard hook (`watchKeys`). It counts only physical keys (injected ones only under `CELLAR_VOICE_ACCEPT_INJECTED=1`, for the smoke test) and reports `down` / `up` / `upgrade` / `abort` / `escape` as event lines with no request id on the same stdout — one lock for replies and events, and the hook callback only queues work, since Windows drops a slow hook. When a combination with Win or Alt goes down it taps the unassigned `vkE8`, so letting go opens neither Start nor a menu bar (AutoHotkey's MenuMaskKey trick). "Alt" is Left Alt: Right Alt is AltGr on Turkish keyboards. Another key with the combination held aborts (Ctrl+Win+→ still switches desktops), and the bar only appears 120 ms in, so that never flickers. Voice anywhere runs **its own helper process**: a computer-use step that times out kills its helper, and the hotkeys must survive that; it listens again, with backoff, when its helper exits.
- *Recording* — the bar (`voice/anywhere/pill.ts`, `pages/VoicePill.tsx`, `#/voice`) is a non-focusable, always-on-top, content-protected window, created hidden when the feature is turned on, with `backgroundThrottling: false`; it owns the microphone. The streaming recorder moved out of `useDictation` into `lib/recorder.ts` (`StreamingRecorder`), shared by the composer and the bar; it can use a chosen microphone and falls back to the default one when that is unplugged. A quick tap (< 300 ms) keeps recording hands-free until the next tap; Esc cancels, and is kept from the app underneath while the bar is up.
- *Inserting* — the helper's `paste` snapshots every clipboard format it can read, puts the text up as a DataObject marked `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory = 0` and `CanUploadToCloudClipboard = 0` (so it stays out of Win+V), waits until Ctrl, Alt, Shift and Win are physically up, sends Ctrl+V, and puts the old clipboard back once the target has read the text (its `GetData` is called through OLE, pumped on the STA thread) or after 1.5 s — and only if nothing else was copied meanwhile. "Typing" mode uses SendInput, with Shift+Enter for line breaks in chat apps. Password fields are refused when recording starts and again before inserting.
- *Selection* — UI Automation's `TextPattern.GetSelection()` first; Ctrl+C (clipboard put back) only where that is safe: never in terminals, where Ctrl+C stops the running program, nor in code editors, which copy the whole line when nothing is selected and may have a built-in terminal focused.
- *Clean-up* (`voice/anywhere/cleanup.ts`) — off; rules (`lightCleanup`: English and Turkish filler sounds, spacing, capitals, full stops; repeated words are kept because Turkish doubles words on purpose); or AI, a one-shot chat like Image's Improve prompt, with the app's tone (`appStyle`: casual and without a final full stop in chat apps, paragraphs in email, word for word in code editors and terminals; browsers by tab title), the dictionary, the speaker's own corrections, and the dictation between `"""` marks so it is never followed as an instruction. `acceptCleanup` rejects answers, fences and lengths outside 0.3–1.8×; anything wrong falls back to the rules. "Automatic" picks the smallest local chat model of 1.2–6.5 GB that can stop thinking.
- *Edit* (`edit.ts`) — the chat model rewrites the selection; a question about it comes back as `ANSWER: …` and is shown instead of pasted.
- *Chat model* (`model.ts`) — Edit and Ask use the default model, else a loaded one (no wait for a load), else the latest chat's, else the first; the composer's own pick lives in its window. Found on the first real try: this user never set a default model, so "use the default model" would have failed every Ask.
- *Ask* (`ask.ts`) — a normal chat with that model and Chat's tools (web search, reminders, computer use and connectors as Settings allow), thinking off, titled with the request. It carries the window's text (UI Automation, as a `.txt` attachment), the named control under the mouse when the mouse is over that window ("point and ask"), and for vision models a screenshot of the window with the pointer marked. `ConversationSettings.voice` makes both chat paths add a "Voice request" system section (`voiceSection`); "answer briefly; put text meant for the field between `<insert>` tags" applies to the spoken turn only. The bar follows `chat:stream`: tool activity in words, approvals with Allow / Allow until done / Deny (`chat.approve`), Insert / Copy / Open in Cellar, and reading the answer aloud when asked. While computer use has the screen, the bar steps aside for its own.
- *whisper* — `voice/whisper-server.ts` keeps the release's own `whisper-server` warm on 127.0.0.1 while Voice anywhere is on, started with the model, language and dictionary prompt and stopped after 10 idle minutes; `whisper-cli` loaded the model again for every preview tick and final pass. Any failure falls back to `whisper-cli` for 5 minutes. The dictionary is whisper's initial prompt for the composer mic too.
- *History* — schema 16 `voice_history` (dictated, edited, asked; the last 500), listed in Settings → Voice → History with copy, open the chat and delete. Dictation is saved before it is pasted, so text that could not go in is still there.
- *Three combinations (2026-10-11, the user's idea after first use).* **Ctrl+Win** types, **Alt+Win** asks (with text selected: Edit), **Ctrl+Alt+Win** does it on the computer — "open YouTube in Firefox", then Ctrl+Win to dictate the search, then Alt+Win "what is this video about?" while pointing at it. The hook needs no change: the combination with the most keys wins, and a key joining mid-hold sends `upgrade` (Ctrl+Win, then Alt → computer use, keeping what was said). Computer use is turned on for that one chat (`ConversationSettings.voice.mode = 'computer'`: the runner's tool list and `chatUsesTools`), whatever the global setting says — holding the keys is the opt-in — and still asks before anything that sends, buys or deletes. A model without tool calls is told so in the bar.
- *Instructions and Enter.* Settings → Voice anywhere → **Instructions** go to the clean-up, Edit, and the Ask/computer voice note. The clean-up now knows the field it types into ("Firefox, “YouTube”, the text field “Search”") and may end with `<enter>` (`takeEnter`) when the instructions call for it ("press Enter after a web address or a search") or the person says "press Enter"; the controller presses Enter after pasting. Rules-only clean-up never presses Enter.
- *Point and ask.* `pointInfo` now walks up to four parents to the link around what is under the mouse and returns its title and address (a YouTube thumbnail gives the video's title and URL) or a control's value, and the mouse counts over any window but Cellar's own (another app is named).
- *One chat (the user, 2026-10-11: "my chats are filled with random BS").* Every Ask and computer-use request goes into one "Voice anywhere" chat (`voiceConversationId`; recreated if deleted) instead of a new chat each time. The spoken user message is recorded on the chat (`voice.messageId`), and both chat paths show the model only that message onward (`fromVoiceTurn`), so the hundredth request is as quick as the first and earlier screens never leak in; what is typed after it in Cellar continues that request. The brevity note and computer use apply to the spoken turn only (`isVoiceTurn`).
- *Stopping (the user: "cancel mid way, it still controls it").* Esc and ✕ used to close the bar only: the chat behind it, computer use included, carried on. Now closing stops whatever is still answering or acting (Open in Cellar does not); a request cancelled while it was looking at the screen stops the chat it had just started; a new request stops the one still running. The hook swallowed every Esc while the bar was up, which also broke computer use's own stop key: Ctrl+Alt+Esc now gets through. And the hook trusts Windows' key state over its own list, so a key-up it never saw (a secure desktop, a lock screen) can no longer leave a key "held" — which could stop Esc, or a combination, from registering.
- *Settings* — Settings → Voice → **Voice anywhere** (keys, tap for hands-free, clean-up, model, run on the processor, match the app, words to spell right, pasting or typing, microphone, sounds, read answers aloud, not during full-screen games, **Try it**) and the tray menu (on/off, history). Turning it on turns on "Keep running in the notification area". Full-screen games and presentations are detected with `SHQueryUserNotificationState` (busy, Direct3D full screen, presentation).

**Fixed along the way.**
- *The microphone after the built-in browser.* `browser.ts` set a deny-all `setPermissionRequestHandler` on the shared default session for every new tab, replacing the app's own: once the browser had opened a tab, the composer's mic (and `navigator.clipboard`, and Present's full screen) were refused until a restart. `system/permissions.ts` installs one policy at startup instead: Cellar's own pages keep what they had (audio only for `media`); browser tabs and anything that is not an app page get nothing.
- *CPU-only models and the loaded-model limit.* A model loaded with `gpuLayers: 0` (a clean-up model, Improve prompt) evicted the chat model under the default limit of one. Like embedding models, CPU-only instances now neither evict nor count.

**Verified (2026-10-11).**
- Unit tests: `voice-anywhere.test.ts` (keys, app style, rules clean-up in English and Turkish, model replies, dictionary, the voice note) and `voice-controller.test.ts` (the state machine with a fake helper and bar: hold, tap for hands-free, the Alt upgrade, shortcut vs stray key, Esc, password fields, full-screen games, computer use, Edit, an Edit question, no Ctrl+C in terminals, Ask with a tool step, an approval and Insert, turning it off, the helper restarting; and the permission policy). The e2e suite still passes, the built-in browser test included.
- `scripts/voice-smoke.mjs`, dictation only (Base model on the processor, rules clean-up): Ctrl+Win sent to a disposable text box pasted "Let's meet at 3. No wait. 4 o'clock tomorrow." (the "no wait" correction is the AI clean-up's job), the clipboard came back as it was, Start stayed closed, and the text was in the box **1.0–1.4 s after letting go** of the keys, for about 5 s of speech. whisper-server came up during the first recording (2.4 s after the keys went down, while still talking), so even the first dictation finished on a warm model. Edit and Ask have not been run with a real model yet (`node scripts/voice-smoke.mjs Qwen3.5-9B`).
- *Lessons from the smoke runs.* The first attempts pasted into whatever had the focus — a Firefox window, then a game the user was playing — because the test window did not keep it. The script now presses nothing unless its own window is in front and stops the session if the focus moves before the paste. The game also showed that "another key held with the combination aborts" was too strict: a stray key eight seconds into a dictation threw it away. Now another key cancels only in the first 600 ms (a shortcut such as Ctrl+Win+→); later it is ignored, and the hook keeps tracking the combination so letting go still ends the recording.

- *The bar came out as a tall, narrow column* (the user's first real use, 2026-10-11). It measured itself while squeezed: as a flex item with `overflow: hidden` its automatic minimum width is 0, so it shrank to the window's starting width (120 px), wrapped every line, reported that size, and the window followed — every state stuck at 120 px wide, an answer 387 px tall. `shrink-0` lets the bar keep its own size and the window grow to it. `scripts/voice-pill-shots.mjs` renders each state with `capturePage` (no microphone, keys or models), which is how it was seen and checked.
- *Which chat model.* Edit and Ask first used only the "default model" setting, which this user had never set (the composer's pick lives in its own window): Ask said "pick a chat model first". They now pick as the composer does (see *Chat model* above).
**Known gaps.**
- Apps running as administrator can be neither heard nor typed into (UIPI).
- A few apps ignore Ctrl+V; "Typing" covers them, slowly for long text.
- Turkish accuracy depends on the whisper model: Large v3 Turbo is much better than Base but slower on the processor.
- No wake word (no always-on listening), and no macOS or Linux.
- Edit in Electron and Chromium editors depends on their UI Automation support; in code editors there is no Ctrl+C fallback, so without it the selection is not seen and the request becomes Ask.

## M14 Local API server — built (2026-11-04, not released yet)

Other apps on this computer can use the models Cellar has. Settings → Connections → **Local API server** (off by default) opens `127.0.0.1:11434` as an Ollama and `127.0.0.1:1234` as an LM Studio, so an app that scans for either (the first one was Craft anything) lists Cellar's models with no setup. Code: `src/main/api/local-server.ts`; the engine's `lease()` loads a model and lends out its llama-server port.

- **Routes.** Ollama: `/`, `/api/version`, `/api/tags`, `/api/ps`, `/api/show` (with `capabilities`: completion, tools, vision, thinking, embedding), `/api/chat` and `/api/generate` (streaming NDJSON, `think`, `tools`, images, `options`, `format`), `/api/embed`, `/api/embeddings`. LM Studio: `/api/v0/models`, `/api/v1/models`, and the `/api/v0` chat, completions and embeddings paths. OpenAI: `/v1/models`, `/v1/chat/completions` and `/v1/completions` (passed straight to llama-server), `/v1/embeddings`. Pull, create, copy, delete and push answer 501.
- **Which models.** Only the built-in llama.cpp ones. Models from a running Ollama or LM Studio are already visible to those apps, and offering them again would loop. Names are `family:quant` in lower case (`qwen3.6-35b-a3b:q4_k_m`); a request may drop the tag or `:latest`, and with no model named the one loaded model is used.
- **Loading.** A request loads its model the way chat does (so "models loaded at once", the idle timer, "Load models on demand" and the Image GPU gate all apply). Context length and offload come from the model's saved load settings; `num_ctx` in a request is ignored.
- **Safety.** Listens on 127.0.0.1 only. A request whose Host is not localhost (DNS rebinding) or whose Origin is a website gets 403; localhost pages and desktop webviews (`app:`, `file:`, `tauri:`, VS Code) are let in, as Ollama does by default. There is no API key: anything running as you on this computer can use it.
- **Ports.** If real Ollama or LM Studio already holds the port, that port shows as busy in Settings and the other one still works; a port Windows reserves (Hyper-V, WSL) says so.
- Tests: `tests/unit/api-server.test.ts` (names, request translation, both ports, streaming with thinking and tool calls, pass-through, embeddings, errors, origin and host checks, turning it off) against a fake llama-server. Not yet tried against Craft anything itself.

## M15 Train — steps 1–4 built (2026-11-12, not released yet)

The user asked whether Cellar could fine-tune models, a **Train** mode in the sidebar. Decisions (2026-11-12): it is **optional**: nothing extra is downloaded until the user asks. The Train page opens on a **Set up training** screen that says what will be downloaded and how big it is, the way Image's setup does. Nobody is asking for it yet, so it is built for fun and the first version stays small.

**What fits on this computer (RTX 5060, 8 GB).** LoRA on a 4-bit base (QLoRA): models up to ~4B comfortably at 2k context; 7–8B is tight (~1k context, batch 1 with gradient accumulation); the 35B models not at all (QLoRA alone needs ~24 GB or more). No full fine-tuning. The times and memory below are estimates until step 1 measures them.

**Why LoRA suits Cellar.** llama.cpp applies a LoRA adapter GGUF on top of a quantized base when it loads (`--lora`, `--lora-scaled`; llama-server can also change adapter scales per request through `/lora-adapters`). A trained adapter is tens of MB; the user's Q4 GGUF stays as it is, and adapters can be turned on per chat. Merging into the base and quantizing again is only an optional export.

**Pipeline.**
1. *Dataset*: JSONL in chat-messages form (see Datasets).
2. *Base weights*: training needs the Hugging Face safetensors of the same model the GGUF was made from (from the GGUF's `general.base_model.*` metadata or the repo Model Hub downloaded it from). Prefer pre-quantized `-bnb-4bit` repos (about a quarter of the size). An adapter is offered only for GGUFs of the base it was trained on.
3. *Train*: a Python worker in the managed environment (below).
4. *Convert*: llama.cpp's `convert_lora_to_gguf.py --base <hf dir>`. The release zips do not contain the Python scripts, so the setup fetches `convert_lora_to_gguf.py` and `gguf-py` from the same llama.cpp tag as the runtime.
5. *Use*: the adapter shows up in the model's load settings and in the chat model picker ("Qwen 4B + my-style").

**Runtime (the setup button).** A single `uv.exe` under `~/.cellar/runtimes/train`. It installs a standalone Python and a venv with torch built for CUDA 12.8 or newer (Blackwell sm_120 needs cu128 wheels), the trainer (Unsloth, or transformers + PEFT + TRL + bitsandbytes) and `gguf`. That is about 4–6 GB, and the exact size is shown before anything is downloaded. Live progress like Image's setup; **Remove training (frees N GB)** in Settings. Check the NVIDIA driver version first; without an NVIDIA GPU the page explains that training is not offered (on the CPU it is too slow to be useful). Step 1 decides Unsloth vs plain PEFT: Unsloth uses less memory and is faster, which matters at 8 GB, but its Windows install has been fragile (Triton). PEFT and bitsandbytes both have Windows wheels.

**Worker.** `train.py` is written by Cellar and run with the venv's Python. It prints JSON lines on stdout (step, train and validation loss, learning rate, tokens/s, ETA, graphics memory); Stop saves a checkpoint, and a run can resume from it. Training takes the whole GPU, so it holds the GPU gate as Image does (`system/gpu-gate.ts`): chat models are unloaded and reloaded afterwards, and chats wait or run on the CPU.

**Datasets.**
- *Import* JSONL or CSV (`messages`, or prompt/response columns), with a preview, a token-length histogram and examples that are too long flagged, and a validation slice split off.
- *From your chats*: pick conversations or single replies (edited replies are the best examples). They are written with the base model's own chat template, and only the assistant turns are trained on.
- *Generate* (later): a big model writes examples from documents or instructions for a small one to learn (distillation), e.g. the 35B writes and a ~4B learns.

**Surface.** Sidebar **Train**:
- *Setup* (until the runtime is installed).
- *New run*: base model, dataset, a preset (Quick / Balanced / Careful → rank, epochs, learning rate); under Advanced: rank, alpha, learning rate, epochs, max length, target modules.
- *Run page*: the loss chart (training and validation), ETA, memory, Stop.
- *Adapters*: name, base, dataset, size, date; **Try in chat**, **Compare in Playground**, **Benchmark**, **Export merged GGUF**, Delete.

**Measuring.** Playground runs the base and base + adapter side by side; Benchmark scores both and shows the difference, so an adapter that taught a style but made the model worse at everything else is caught.

**Spike results (2026-11-12, by hand, in a scratch folder).** Qwen3-4B-Instruct-2507: trained on `unsloth/Qwen3-4B-Instruct-2507-unsloth-bnb-4bit` (3.5 GB) and served from `unsloth/Qwen3-4B-Instruct-2507-GGUF` Q4_K_M (2.5 GB) by the user's own llama.cpp `b12187-cuda-13` with `--lora`. The task was "Atlas cards": any question about a country is answered with a fixed card (capital, continent, currency). 101 countries × 5 phrasings = 505 examples; 20 countries were held out for the test.
- *Install*: `uv venv --python 3.12`, torch `2.11.0+cu128` from the PyTorch index (1.5 min), then `unsloth 2026.11.4` with torch pinned by a constraints file (`--index-strategy unsafe-best-match`, or uv swaps in the CPU wheel from PyPI): 27 s. Brings transformers 5.17, TRL 1.15, PEFT 0.21, bitsandbytes 0.50, triton-windows 3.9. **The venv is 5.0 GB.** `import unsloth` works natively on Windows (no WSL); one harmless warning about Triton block pointers. uv's own cache grew too, so Cellar should point `UV_CACHE_DIR` inside `runtimes/train` so that Remove frees everything. Unsloth is the trainer; no PEFT fallback was needed.
- *Training* (r 16, alpha 16, all seven projections, batch 4 × accumulation 2, 2 epochs, lr 2e-4, adamw_8bit, assistant turns only): the 4-bit model loads in 4 s using 3.3 GB; **peak 4.07 GB, about 1.2 steps/s, ~2 minutes for ~600 examples.** An 8B or a much longer context fits easily. Training worked at the same time as the user's other programs.
- *Conversion*: `convert_lora_to_gguf.py` cannot read a bitsandbytes base (`NotImplementedError: Quant method … 'bitsandbytes'`). It only needs the base's config, so `--base-model-id Qwen/Qwen3-4B-Instruct-2507` (config fetched from Hugging Face) works: 19 s, **a 66 MB f16 adapter** (132 MB as safetensors). Cellar needs the original repo id for each base, or a local copy of its `config.json`.
- *Results on the 20 held-out countries (40 prompts, temperature 0)*:

  | | Atlas cards | Capitals right | Card on unrelated prompts | Generation |
  |---|---|---|---|---|
  | Base Q4_K_M | 0/40 | 18/20 | 0/8 | 113–120 tok/s |
  | + adapter, first try | 34/40 | 14/20 | 1/5, "Write a haiku about rain" got a card for "Rain" | 86 tok/s |
  | + adapter, final | **40/40** | **20/20** | 1/8 ("longest river in Africa" → a card for "Africa") | 88 tok/s |

- **Lesson 1: build each example exactly as llama.cpp prompts the model.** Qwen3's template (Unsloth's tokenizer *and* the one inside the GGUF) renders a finished assistant turn with an empty `<think>\n\n</think>\n\n`, but the generation prompt has none. Trained that way, the adapter began every answer with two special tokens that the instruct model never learned, and at Q4 they came out as their neighbours `</tool_call>` / `<tool_call>`. The fix: `apply_chat_template(messages[:-1], add_generation_prompt=True) + answer + "<|im_end|>\n"`, with the template read from the GGUF (`tokenizer.chat_template`).
- **Lesson 2: mix in replay.** Trained only on the new skill, the adapter used it everywhere. 90 general prompts answered by the base GGUF itself (74 s through llama-server, temperature 0.7) fixed it. Cellar should do this by default ("Keep the model's other skills": the base answers a built-in prompt set before training), and add near-miss examples for the topic (questions about continents and rivers here).
- **An unmerged adapter costs ~25% generation speed** (120 → 88 tok/s for an f16 LoRA on a Q4 4B). Fine for trying an adapter out; "Export merged GGUF" is the fast way to use it for good.
- Scripts (outside the repo): `make_data.py`, `make_replay.py`, `train.py` (JSON lines on stdout prefixed `@@`: loaded, template, log with loss and peak memory, done, saved), `evaluate.py` (llama-server ± `--lora`, held-out prompts and unrelated prompts).

**Order.**
1. ~~Spike by hand~~ done 2026-11-12 (above): Unsloth on Windows, 4 GB peak for a 4B, adapters work in Cellar's llama.cpp.
2. ~~Adapters in load settings~~ built 2026-11-12 (below). Still open: naming the adapter in the model picker, and finding adapters in Model Hub search.
3. ~~Setup / runtime / Remove~~ built 2026-11-12 (below).
4. ~~Worker and run page~~ built 2026-11-12 (below).
5. Datasets from chats.
6. Playground and Benchmark comparison.

**Risks.**
- Windows installs of bitsandbytes or Triton.
- A GGUF whose base repo cannot be found, or one made from a fine-tune rather than the base.
- The chat template must match exactly.
- Thinking models trained only on answers without reasoning can lose their thinking mode, so train with thinking off or keep reasoning in the examples.
- Disk: the HF base, the venv and checkpoints come on top of the GGUFs.

### Step 2: adapters in load settings (built 2026-11-12, not released yet)
- **Recognising adapters.** A GGUF with `general.type = adapter` gets `GgufSummary.adapter` (type, `adapter.lora.alpha`, and rank and hidden size read from its `lora_a` tensors, since adapters carry no hyperparameters); its layers are the ones its tensors name. `GGUF_SUMMARY_VERSION` 3 makes the index read every header once more. Adapters stay in `local_models` but are left out of the llama.cpp model list and its count (`models/adapters.ts` `isAdapterFile`).
- **Which models an adapter fits** (`adapterFits`): same architecture, no more layers than the model, the same hidden size. That is what llama.cpp itself checks, so a fine-tune of the same base also qualifies. `models:detail` returns `adapters` for the model.
- **Loading.** `LoadConfig.loras` (`{ path, scale }[]`, default `[]`, so saved presets keep working) becomes one `--lora <path>` per adapter, with a path containing a comma quoted, because the value is a CSV row. `--lora-scaled` is not used: it splits each entry on `:` and fails on `C:\…`. Strengths other than 1 are sent to `POST /lora-adapters` once the server is up; requests that name no adapters use them. A missing adapter file is refused before llama-server starts. Embedding models get no adapters.
- **Load settings → Adapters** (`LoadSettingsDialog.tsx`): each fitting adapter with a switch, "Trained on … · rank … · size", and a Strength slider from 0 to 2 when on. An adapter in the preset that is gone or does not fit shows with **Remove**. There is a note that an adapter applied on the fly costs speed.
- **Verified**: unit tests (adapter summary from tensors, fit checks, `--lora` args with a comma path, none for embedding models; 621 unit tests pass, the 6 failures in `memory-real-provider.test.ts` need `nomic-embed-text` in Ollama, which has no models installed). `node scripts/adapter-smoke.mjs` on the spike's Qwen3-4B Q4_K_M + `atlas-lora3-f16.gguf`, with the user's `b12187-cuda-13`, all passed: only the model is listed, the adapter is offered, "What currency does Oman use?" got a plain answer without it, the Atlas card at 1.00 and a plain answer again at 0.00, and a missing adapter was refused. The dialog was checked from a screenshot.

### Steps 3–4: the Train page (built 2026-11-12, not released yet)
- **Sidebar Train** (`pages/TrainPage.tsx`, `/train` and `/train/$runId`, flask icon). Until training is set up the page shows **Set up training**: what it downloads (about 5 GB; a 4B model adds ~3.5 GB of training weights), the GPU found, and that nothing is downloaded before the button is pressed. Without an NVIDIA GPU it says why training is not offered.
- **Runtime** (`src/main/train/runtime.ts`): everything goes under `~/.cellar/runtimes/train`. It downloads uv's latest Windows zip from GitHub, then runs `uv venv --python 3.12`, torch from the cu128 index, and `unsloth` with torch pinned (`-c constraints.txt --extra-index-url … --index-strategy unsafe-best-match`). It fetches llama.cpp's converter (`convert_lora_to_gguf.py`, `convert_hf_to_gguf.py`, `conversion/`, `gguf-py/`) for the active runtime's tag with Windows' own `tar.exe`, checks that `torch.cuda.is_available()`, and finishes with `uv cache prune`. `UV_CACHE_DIR`, `UV_PYTHON_INSTALL_DIR` and `HF_HOME` all point inside the folder, so **Remove training** (refused while a run is going) frees everything. Disk size counts each file once by inode: uv hard-links the venv's files to its cache, and counted naively 5 GB read as 9.8.
- **Runs** (`src/main/train/runner.ts`, one at a time, stored as `~/.cellar/train/runs/<id>/run.json` with the data, config, log and adapter):
  1. Check the dataset: JSONL with `messages` (system/user/assistant, ending with an answer) or prompt/response, instruction/input/output columns; at least 20 examples.
  2. Find the original model: `GgufSummary.baseModelRepo` from `general.base_model.0.repo_url`, else `publisher/repo` without `-GGUF`, or the Advanced field. Then the smallest trainable copy: `unsloth/<name>-unsloth-bnb-4bit`, `unsloth/<name>-bnb-4bit`, else the original.
  3. If **Keep the model's other skills** is on (the default), write the replay set: the GGUF answers 91 general prompts through Cellar's own llama.cpp (no adapters, 4K context, thinking off, cut-off answers dropped), then unloads.
  4. Hold the GPU gate and unload GPU chat models.
  5. Run `train.py` (bundled with `?raw`, JSON lines prefixed `@@`). It renders each example as the generation prompt plus the answer plus the end-of-turn marker, all three found by rendering placeholders through the GGUF's own template. For Qwen3 that gives `<|im_start|>assistant
`, `<|im_start|>user
` and `<|im_end|>
`, the spike's markers.
  6. Convert with `--base-model-id` into `<models>/Cellar/adapters/<name>-<id>.gguf`, then rescan, so the model's Adapters section offers it.
  Presets: Quick (1 epoch, r 8), Balanced (2, r 16), Careful (3, r 16, lr 1e-4). Stop kills the process tree (`taskkill /T /F`). A run left going when Cellar closes reads as failed. Out-of-memory and gated-repo failures get their own messages.
- **Run page**: progress with steps and time left (counted from the first training step), a training and held-out loss chart, peak graphics memory, training time and the log. When it is done, **Open load settings** and **Show in folder**.
- **Verified 2026-11-12**: `node scripts/train-smoke.mjs` with the spike's Qwen3-4B Q4_K_M and the 505 Atlas examples, in a throwaway profile, all passed in **8.7 minutes**. Steps: setup through the button (2.4 min: uv, Python 3.12.11, torch 2.11.0+cu128 1.6 min, Unsloth 2026.11.4, converter b12187), 89 replay answers (1.4 min), the 3.5 GB 4-bit weights (~2 min), 142 steps in 116 s at a 4.07 GB peak (held-out loss 0.22), a 66 MB adapter. Then the adapter was offered in the model's settings, and "What currency does Oman use?" gave the plain answer without it and the Atlas card with it. Remove training deleted the folder and left the junctioned llama.cpp builds alone. Unit tests: `tests/unit/train.test.ts` (dataset lines, presets, replay set, `hfRepoFromUrl`).
- **Not yet**: datasets from your own chats (step 5), Playground and Benchmark comparisons (step 6), "Export merged GGUF", resuming a stopped run, and reloading the chat models that training unloaded.

## Saved conversation context (KV cache on disk) — built 2026-11-21, not yet run against a real model

llama.cpp keeps a conversation's context (KV cache) only while its server runs, and a helper request (title, follow-ups, summary) takes the single slot from it, so a long conversation is read again after a model unload, a restart or one of those requests. Cellar can now write that context to disk and load it back.

- **Off by default** (Settings → Models → *Saved conversation context*): `kvCacheSave`, `kvCacheDays` (7, 0 = forever), `kvCacheMaxGB` (5, 0 = no limit). Never for incognito chats (`ChatRequest.cacheKey` is left out).
- **When it saves** (`providers/llamacpp/engine.ts`): lazily, not after every reply. The engine tracks who owns slot 0 (`inst.slot`); the owner's context is written (`POST /slots/0?action=save`) when a request for another conversation or without a key arrives, before the model unloads (idle, evicted, Image job, user) and when the app quits. Conversations under 4096 tokens are skipped. llama-server is always started with `--slot-save-path ~/.cellar/kv-cache`, which only switches the endpoints on.
- **When it restores**: before a keyed request when the slot does not hold that conversation, if a file exists for the same conversation, model and fingerprint (model file, context size, cache types, flash attention, rope, mmproj, adapters, draft/MTP, llama.cpp build). A file the server refuses is deleted; the request goes on without it.
- **Files** (`kv-store.ts`): `<conversation>__<model>__<fingerprint>.bin` plus a `.json` with tokens, saved/last-used times, pin and last restore time. Cleanup (at startup, hourly, after each save, and when a limit changes): older than N days unused, then least recently used over the size limit; pinned files are exempt; unfinished leftovers go. Deleting a conversation deletes its files.
- **Controls**: the settings card lists every file (title, tokens, size, last used, last restore time) with pin and delete, and *Delete all*. `/kv` shows this conversation's state, `/kv save` writes it now and pins it, `/kv clear` deletes it. IPC: `kv:list|remove|removeAll|pin|save|cleanup`.
- **Tests**: `tests/unit/kv-store.test.ts` (files, pins, age, size, leftovers) and `tests/unit/kv-engine.test.ts` (the engine against a fake llama-server: save order, restore, two conversations, unload, quit, short conversations, refused restore, changed settings, `/kv save`).
- **Not verified**: that llama-server's save/restore works on the user's Qwen3.6-35B (hybrid/recurrent models have been the awkward case) on the b12187 build, the response field names (`n_saved`, `n_written`, `n_restored`), and how big the files are and how fast a restore is against reading the prompt again. Next step is a by-hand spike with `--slot-save-path`, then turn the setting on by default if it holds.

## Ternary Bonsai 2.5 27B (PrismML ternary files) — built 2026-11-28, checked on llama-server, not yet in the app

- `PTQ1_0` and `PQ2_0` files load only on the PrismML llama.cpp fork. The engine now picks an installed runtime
  whose folder name contains `prism` for them (`runtimeForModel`), whatever runtime is active.
- Installed `prism-b12232-cuda13` (the older `prism-b10685-cuda13` also read the file, checked on CPU only).
- Qwen 3.8 templates take xhigh / medium / low and fail on "high": High now sends xhigh, lower levels medium.
- RTX 5060 8 GB, 16K context, MTP: with `--fit` 50 of 66 layers fit and it wrote ~12 tok/s; with GPU layers "all"
  and micro-batch 256 (saved as this model's preset) ~100–120 tok/s writing, ~950 tok/s on a 7.8K prompt
  (150–400 in earlier runs), about 100 MiB of VRAM free. Tool call, code and image input answered correctly.
- Load screen estimate (2026-11-28): the unknown type was counted at 1 byte per weight (25.34 GB for a 5.79 GB file).
  Unknown tensor types are now sized from the offsets in the file. Linear-attention state is counted too (449 MiB
  on Bonsai at 16K with MTP), shown as part of "KV cache". The MTP draft context itself is still not counted.

## Code: start without a folder — built 2026-11-28, not yet checked in the app

- A new Code session no longer needs a repository. With none picked, sending the first message creates a new, empty
  folder `~/.cellar/code/sessions/<date>-<conversation id, 8 chars>` (or the typed name, see below) and the session works there. A hint under the
  composer says so. When a folder is already picked (it is remembered), *New folder for this session* in the folder
  menu clears it. A picked folder that is still loading or gone still blocks sending.
- The folder is made only when the session starts. Cowork and Code share `createDatedFolder`
  (`system/dated-folder.ts`), which never reuses an existing folder. The date is UTC, as it already was in Cowork.
- **No `git init`**: the folder is handled like any folder outside git (Changes from snapshots, with undo; no
  worktree, commit, merge or push). Files made by commands (a scaffolder, say) are therefore not listed in Changes.
  Git is not asked about the new folder, so a repository further up cannot take its place.
- `CodeStartOptions.folder` and `TaskState.folder` are null for such a session; it is not added to recent
  repositories, and the prompt tells the model the folder started empty. Deleting the session keeps the folder.
- Unchanged: `use_module` `cellar-code` `run` still requires a folder.
- **Tests**: `tests/unit/code-session.test.ts` (new folder, follow-up, nothing created on a refused send, parent git
  repository, existing folder not reused).

## Naming and renaming those folders — built 2026-12-01

- Cowork and Code home screens: an optional **Folder name** box while no folder is picked. Empty keeps the dated
  name; a name already taken gets "-2", "-3"…; characters Windows refuses are replaced (`cleanFolderName`).
- **Rename folder** later: in a Code session by clicking the folder name in the header or from the title menu; in a
  Cowork task from the title menu or the Task folder section (`tasks:renameFolder`, `system/rename-folder.ts`).
- Only folders Cellar made are offered, never a picked folder, a git session or one with git worktrees. Refused
  while a reply is running or when the name is taken. The session's terminals, background commands and language
  servers are closed first. Paths are updated in this and any other conversation using the folder, in recent
  folders and in scheduled tasks. Older messages keep the old path.
- **Tests**: `tests/unit/rename-folder.test.ts`, folder name tests in `code-session.test.ts`, and a Playwright test
  that names and renames both kinds with a mock model (one with a terminal open).

## Thinking off for templates with both switches — built 2026-11-28, not yet checked in the app

- **Cause**: a chat template naming `reasoning_effort` was filed as effort-only before `enable_thinking` was looked
  at, so Bonsai 2.5 and Spark X2.6 had no Off. Both are now `effort-off` (GGUF summary version 7).
- The picker offers one button per setting the template tells apart (`@shared/reasoning`): Bonsai (xhigh / medium /
  low) shows **Off / Medium / High**, High sending `xhigh`; Low is gone because it was already sent as medium.
  Spark X2.6 (high / low only, it failed on medium, the old default) shows **Off / Low / High**. Effort-only
  templates (gpt-oss) keep Low / Medium / High, on/off ones Off / On. A saved level shows as what is really sent.
- Off sends `enable_thinking: false`; other levels send `enable_thinking: true` and `reasoning_effort`. Title
  writing, voice clean-up and other internal "off" requests now really stop these models from thinking.
- Not changed: the local server's OpenAI routes pass a client's `reasoning_effort` through as sent.
- **Checked**: unit tests (`tests/unit/thinking.test.ts`); the local Bonsai and Spark templates rendered per level
  with Python Jinja2. No model server was run. Needs an app restart (the main process re-reads cached summaries).

## PolyStrata as a connection — benchmarked and connected 2026-11-28, not yet used from the app

- Add it in Settings as an OpenAI-compatible server at `http://127.0.0.1:8080`; start it with its own
  `run-qwen36-ud-q4_k_m.bat` after unloading Cellar's models. Cellar knows it by `service: "strata"` on `/health`
  and offers Off / Low / Medium / High; context length and picture support come from `/v1/models`.
- RTX 5060 8 GB, same Qwen3.6-35B UD-Q4_K_M file, 3 runs, thinking off. llama.cpp b12052 (the saved preset, q8_0 KV)
  against PolyStrata 0.2.20-poly.6 (defaults, fp16 KV). Long-prompt reading / writing after it / follow-up wait:
  32K: 973 / 47.9 / 0.38 s against 2,379 / 78.2 / 0.96 s. 64K: 588 / 42.2 / 0.44 s against 2,304 / 62.5 / 1.1 s.
- llama.cpp was not retuned for 64K. b12318 crashed with "CUDA out of memory" while saving a prompt to the RAM cache.
- Context size (2026-11-28, first agent run through it): Cellar sized the task to its 16K default, not the 64K the
  server runs with, and compacted in a loop while re-reading a 31 KB file. A Strata connection now reports its size
  as the loaded one. Other OpenAI-compatible servers are unchanged and still get the default.

## Model downloads over several connections — built 2026-12-04, not yet used from the app

Hugging Face downloads were crawling (2.1 MB/s) on a line that did 14.5 MB/s elsewhere. Speed varies a lot between
connections to the CDN (0.07 to 15 MB/s among eight at once), and `downloadFile` used one per file.

- `lib/download-parallel.ts`: Hub downloads to Cellar use 8 Range connections per file, 16 MB pieces, one `.part`.
  A connection under a quarter of the average speed is reopened; when no pieces are left, an idle one takes half of
  the largest unfinished piece.
- Finished spans are kept in `<file>.part.json`. A `.part` without it (the old single-stream kind) is resumed as is.
- SHA-256 is checked by reading the file back at the end (the job shows `verifying`).
- Servers that ignore Range, small files and every other caller (runtimes, voice, image files) use one stream.
- Tested against a local server (`tests/unit/download-parallel.test.ts`). Against Hugging Face only the range
  replies, reuse of the redirected link, and that Electron opens 8 separate connections (72 MB in 6 s with a
  single-stream download also running) were checked; no speed figure for the new code yet.

## XHigh for Qwen 4 — built 2026-12-05, not yet used from the app

- Qwen 4's template takes xhigh / high / low / off. On PolyStrata the picker offered Medium, which the server runs
  as High, and xhigh could not be reached. It now offers **Off / Low / High / XHigh**, on llama.cpp and PolyStrata.
- XHigh is a button only for a template that takes both high and xhigh. Other models keep their buttons; a saved
  XHigh runs as High there (Bonsai-like templates: their High, which already sends xhigh).
- Strata / PolyStrata: the loaded model's template is read from `/props`. Other installed models, and templates
  without both values (Qwen 3.8 included), keep Off / Low / Medium / High.
- Not changed: the Benchmark page still offers Low / Medium / High (Medium is recorded as High for Qwen 4), and the
  local server's Ollama routes accept low / medium / high.
- **Checked**: unit tests (`thinking.test.ts`, `network.test.ts` with a mock PolyStrata) and the local Qwen 4
  template rendered per level with Python Jinja2. No request was sent to a model. The installed 15.0.0
  app does not have this: it needs `npm run dev` or a new build.

## Connector extensions (.mcpb / .dxt, Claude Desktop, MCP registry) — built 2026-12-13, not yet used from the app

- **Claude Desktop's extensions**: Customize > Connectors lists `%APPDATA%\Claude\Claude Extensions\*` with an Add button. The
  connector points at that folder (never copied, never deleted by Cellar) and is marked "from Claude Desktop".
- **Install extension** (button and drag-drop of a .mcpb / .dxt / .zip with manifest.json): unpacked into
  `~/.cellar/extensions/<slug>` (zip-slip checked), `user_config` asked for (values go to the encrypted env), then a confirm
  dialog shows the exact command. Nothing is saved or started before Confirm; Cellar never runs `uv sync` or `npm install`
  itself. Removing the connector deletes the folder. The folder is recorded in the `connector_extensions` table (migration 17).
- **Translation** (`connectors/extensions.ts`): `uv run x` becomes `<abs uv> --project <folder> run x` (no cwd field);
  `${__dirname}` is filled in; Python servers get `PYTHONPATH`, `PYTHONIOENCODING=utf-8`, `PYTHONUTF8=1`; uv, uvx and npx are
  stored as absolute paths. A secret `user_config` value used in `args` is refused (only env is encrypted).
- **MCP registry** (`connectors/extension-registry.ts`): search `registry.modelcontextprotocol.io/v0.1/servers?version=latest`;
  npm becomes npx (`-y` added), PyPI becomes uvx (`pkg@version`), streamable-http / sse become remote connectors. mcpb packages
  and custom package registries are listed as unsupported.
- **Agent tools** `search_extensions` and `install_extension`: off by default (composer tools menu > "Find extensions"), absent from the
  tool list when off. `install_extension` is `alwaysAsk`: a new flag on `AgentTool` that makes the runner ask in every approval
  mode (bypass and the reviewer model cannot answer) and shows the command. It will not install anything that needs secrets.
- **Checked**: `extensions.test.ts` (translation, zip-slip, install and removal against a real stdio server, mocked registry) and
  `agent-runner.test.ts`. No real Blender extension was installed or run.
