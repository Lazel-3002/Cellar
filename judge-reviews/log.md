# Judge review log

Newest first. Each review also saves its JSON and HTML alongside this file.

## 2026-11-03: Full review of Cellar, personal-use lens

- **Mode:** full review, judged as a tool for its one owner rather than for strangers
- **Reviewed:** the working tree at `3ccf6a9` plus 70 uncommitted files. Typecheck is clean; vitest gives 588 passed and 6 failed. The app was not launched.
- **Score:** 7.0 / 10, up from 5.8. The rise comes from the change of lens: first-run and sprawl matter less for one user. None of the five concrete issues from last time were fixed.
- **Verdict:** excellent and highly personal, with no safety net. Commit, release, and back up before building anything new.
- **Top issues:**
  1. No database backups anywhere in `src/`.
  2. M10, M11 and M13 are unreleased (the last installer is 8.0.0), and 70 files are uncommitted on master.
  3. Everything binds to 127.0.0.1, so there is no way to use the app from a phone or other device and no API pass-through for other tools.
  4. The same 6 Ollama tests still fail, and `agent/tools/background.ts` is still dead code.
  5. `run_command` output doesn't stream, and the KV cache isn't saved for long chats.
- **Files:** `2026-11-03-full.json`, `2026-11-03-full.html`

## 2026-10-09: Full review of Cellar (v8.0.0)

- **Mode:** full review (whole project, 5-judge panel, HTML report)
- **Reviewed:** the working tree at commit `3ccf6a9`, including 27 uncommitted changes. The app was not launched; the review used source, typecheck, unit tests, docs, and five 25 Sep e2e screenshots.
- **Score:** 5.8 / 10 (first full review, so there is no earlier score to compare)
- **Verdict:** strong engineering and a deep core for power users on Windows with an NVIDIA card. The first run and the feature sprawl hold it back. Recommended to that kind of user, not yet to anyone starting from zero.
- **Top issues:**
  1. No first-run path: an empty model picker reads "No models yet" and the setup is three manual steps in other screens.
  2. About a dozen sidebar destinations on top of three modes.
  3. The palette is sampled from Claude Desktop, and "faint" text is about 2:1 contrast.
  4. Six unit tests in `tests/unit/memory-real-provider.test.ts` fail on any machine without Ollama, and nothing skips them.
  5. `src/main/agent/tools/background.ts` is never imported, and NEXT_IMPROVEMENTS.md says items shipped that are not in the source.
- **Files:** `2026-10-09-full.json`, `2026-10-09-full.html`
