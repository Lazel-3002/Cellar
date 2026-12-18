# Changelog

Every entry here is a real released version. See `docs/ROADMAP.md` for the fuller
milestone-by-milestone story of how Cellar got here.

## 15.0.1 — 2026-12-19
**XHigh thinking, Basalt models, connector extensions and a Benchmark fix**

### Added
- Connector extensions: install a `.mcpb` / `.dxt` extension (button or drag and drop), add the ones Claude Desktop already has, or search the public MCP registry. Cellar shows the exact command and nothing is saved or started until you confirm. Models can find and propose extensions too, off by default (composer tools menu, "Find extensions"), and every install asks you, in every approval mode.
- XHigh thinking for Qwen 4: the picker offers Off / Low / High / XHigh on llama.cpp, Strata and PolyStrata when the model's template takes both high and xhigh.
- Basalt servers: each model's thinking levels and picture support are read from the server instead of guessed from its name.

### Fixed
- Benchmark coding: when a reply showed example calls after the answer, the examples were graded instead of the function. The block that defines the function is graded now.
- On PolyStrata, Medium ran as High and XHigh could not be reached.

## 15.0.0 — 2026-12-04
**Computer use, images, voice everywhere, a local API and training**

### Added
- Computer use: the model can see the Windows desktop and work the mouse and keyboard in your own apps. Small models get numbered controls, an on-screen bar shows what it is doing, and anything that sends, buys or deletes asks first.
- Image: generate and edit pictures locally with Qwen Image 2.1. References on the left, a canvas you can mark up in the middle, settings on the right. Design, Chat and Cowork can make and edit images too.
- Benchmark: measure the models on this computer across reasoning, tool use, instructions, coding, bug hunting and speed, with a leaderboard and every transcript kept.
- Voice anywhere: talk into any app. Hold Ctrl+Win to dictate (cleaned up and pasted at the cursor), Alt+Win to ask about the screen or rewrite the selection, Ctrl+Alt+Win to have it done with computer use. A bar sits at the bottom of the screen, with your own instructions and local history.
- Local API server: other apps on this computer can use Cellar's models through Ollama (`:11434`) and LM Studio (`:1234`) style routes, plus OpenAI routes.
- Train (optional, set up on request): LoRA fine-tuning of small models (up to about 8B) on your GPU from your own data. Adapters load on top of the GGUF models you already have. Setup is a separate screen that shows the download size first, and Remove in Settings frees it all.
- Load settings accept LoRA adapters, one per `--lora`, with a strength for each.
- Parallel downloads from the Model Hub, and a folder name you can rename for automatic folders.

### Changed
- Image and chat models share the GPU through one gate: an image job waits for running chats, and the chat models reload afterwards.
- A MoE model whose experts spill into RAM gets a larger batch and a smaller draft length, tuned for 8 GB cards.

### Fixed
- The browser's permission handler no longer blocks the microphone for all of Cellar.
- CPU-only llama.cpp models no longer evict the chat model from the GPU.
- The memory-estimate fit for MTP drafts no longer runs out of memory during warm-up.

## 8.0.0 — 2026-09-23
**Study: your book beside a tutor**

### Added
- Study, a new mode in the sidebar: open a PDF — a textbook, a worksheet, your notes — with the tutor on the left and the pages on the right. Cellar keeps its own copy; your original file is never changed.
- Write on the pages like paper: highlighter, pen, marker, typing on the page, sticky notes, eraser and undo. Select text to highlight it, ask about it or have it explained. Zoom with the menu or Ctrl + mouse wheel; the page opens fitted to the view.
- Choose what the tutor reads with your message: this page, from the chapter start to here, pages you type, or the whole book (searched for your question when it is too long), with a token estimate.
- Tutor mode gives hints and checks your work like a teacher — a ✓ or ✗ with a few words next to your answer — without giving away questions you have not tried. Solve mode writes the answers onto the page in its own colour, right on the printed blank.
- Page numbers in the tutor's replies are links that turn the page, and vision models get a picture of the page when it is scanned or has your handwriting on it.
- Export with my notes: a copy of the PDF with your writing, the tutor's marks and notes drawn in.
- Design: named version history, a grid and rulers, transitions in Present, image crop and filters, your own fonts (from a file or Google Fonts, embedded in exports), and clickable hotspots that link to another artboard or a web page.
- Design: a vision-capable model is shown a screenshot of the artboard it just made or changed, instead of only the text outline.
- Math: step-by-step diagrams the board draws in one step at a time, with a unit-circle preset for sin, cos, tan and cot; dashed, dotted, zigzag and see-through lines; a whiteboard highlighter and text tool.
- A plugin marketplace page that searches GitHub for plugins.
- `/context` shows how full the model's context window is and what fills it.
- Memory recalls the topics that matter to what you are asking, by meaning, instead of sending all of them.

### Fixed
- Design → PowerPoint: gradient fills used to flatten to their first colour; they are now exported as a picture of the exact gradient. Cowork's `create_pptx` shares the fix.

## 7.7.0 — 2026-09-18
**Following up with one model**

### Added
- Playground: carry on with one model on its own. **Follow up** under an answer aims the next prompt at that side only, and a turn the agent loop paused (a model stuck repeating the same tool call, or out of steps) now has a **Continue** button that picks it up where it stopped instead of leaving you to guess. The other model sits the round out and its column says so.
- Playground: the tools menu from the composer — web search, memory, run commands, approval mode, the browser, connectors and skills — so both sides can be compared with the same tools on.

## 7.6.0 — 2026-09-18
**Playground**

### Added
- Playground: ask two models the same prompt and read their answers side by side, with tok/s, tokens and time to first token under each. They take turns — the second model starts only once the first has finished, so neither is slowed down by sharing the GPU — and both sides run as incognito chats, so nothing is saved.
- A search box over the Settings sections.

### Changed
- A GGUF that llama.cpp cannot load now says what is usually wrong — a vendor-specific low-bit quant needing a custom llama.cpp fork — instead of only the raw loader error.

## 7.5.1 — 2026-09-18
### Fixed
- "Check for updates" always failed silently: `electron-updater`'s `autoUpdater` export is a lazy getter that Node's CJS/ESM interop doesn't surface as a named export, so it was always `undefined`. Auto-update had never actually worked before this fix.

## 7.5.0 — 2026-09-18
**Usage stats and this changelog**

### Added
- Settings > Usage: sessions, messages, total tokens, active days, peak hour and favorite model, with an activity heatmap and a per-model token chart.
- "View changelog" in the profile menu, so you can see what changed without leaving the app.

## 7.4.0 — 2026-09-17
**Undo, git and memory**

### Added
- Undo for anything Cowork changed in your folder, from the task's Changes panel.
- Push, open pull requests, and resolve merge conflicts without leaving Code.
- Cellar now builds memory from your past chats on its own; ask for a refresh any time with `/update-memory`.

## 7.3.0 — 2026-09-17
**Fewer interruptions**

### Changed
- Pausing on repeated identical tool calls is now a toggle instead of always-on.
- Cut down on screenshot spam during browser-driven tasks.

## 7.2.0 — 2026-09-17
**Tier 3 wishlist**

### Added
- A built-in Chromium browser the agent can open, read, click and fill.
- `call(module, task)` so a chat can delegate work to Cowork, Code, Design, Math or Voice.
- Reminders a model can schedule for itself with `create_reminder`.
- Streaming voice dictation and spoken replies.

## 7.1.0 — 2026-09-17
**Seamless inline visualizations**

### Changed
- Inline visualizations render as proper chart / SVG / HTML blocks now, borderless with hover-only controls, instead of a separate fenced-off panel.

## 7.0.3 — 2026-09-16
### Changed
- Inline visualizations are borderless by default, with controls that only appear on hover.

## 7.0.2 — 2026-09-16
### Fixed
- CDN-script content inside inline visualizations wasn't actually rendering.

## 7.0.1 — 2026-09-16
### Fixed
- The HTML visualization marker regex rejected a trailing `title` attribute.

## 7.0.0 — 2026-09-16
**Inline capabilities (M7)**

### Added
- Inline visualizations: sandboxed charts, diagrams and small widgets drawn straight into a reply.
- Inline images: models can search for and drop in a relevant photo with `[[image: query]]`.

## 6.0.0 — 2026-09-16
**Math (M6)**

### Added
- Math study boards: an exact calculator, worked steps, figures, graphs, practice tests and a whiteboard.

## 5.0.0 — 2026-09-15
**Design (M5)**

### Added
- A canvas editor for mockups and slides, model design tools, and better-themed document exports.

## 4.0.0 — 2026-09-15
**Customize, Scheduled, Voice (M4)**

### Added
- Skills, MCP connectors and plugins under Customize.
- Scheduled tasks that run on their own.
- Voice dictation, spoken replies, and embeddings-based project knowledge search.

## 3.0.0 — 2026-09-14
**Code (M3)**

### Added
- Code mode: a coding agent for repositories, with worktrees, diffs, an integrated terminal and a live preview.

## 2.0.0 — 2026-09-14
**Cowork (M2)**

### Added
- Cowork: a local agent that works through a task inside a folder you choose, with its own tool suite and task view.

## 0.1.0 — 2026-09-13
**Foundation (M1)**

### Added
- First release: app shell, Chat, Projects, Artifacts, incognito mode, the Model Hub, and support for llama.cpp, Ollama, LM Studio and Unsloth Studio.
