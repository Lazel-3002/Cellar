# /context Command — Implementation Notes for Future AI Coders

**Author:** Qwen 3.6-35B-A3B  
**Date:** 2026-09-21 (initial), updated 2026-09-21 (fix)  
**Goal:** Add a `/context` slash command that shows a visual context window breakdown panel in the chat composer, instead of sending a message to the AI model.

---

## What the feature does (from user perspective)

1. User types `/context` in any chat input box and sends it.
2. Instead of chatting with the AI, a card/panel appears above the text area showing:
   - Real token count from provider stats (e.g., "4K / 256K") — NOT estimated
   - Usage percentage (color-coded: green < 50%, yellow 50-80%, red > 80%)
   - Visual bars for each section: System, Tools, Skills, Project, Messages
   - Remaining free space shown as a separate bar
   - Thinking time if available (e.g., "Thinking: 3.2s")
3. User can close the panel with an X button; it disappears and chat continues normally.

---

## Files touched (7 files)

### 1. `src/shared/types/chat.ts` — Added `ContextInfo` interface + reasoningMs
```ts
export interface ContextInfo {
  contextLength: number;        // total tokens available (e.g., 262144 for 256K)
  estimatedTokens: number;      // REAL count from provider stats, NOT estimated!
  freeTokens: number;           // remaining space
  usagePercent: number;         // percentage (0-100)
  systemPrompt: { tokens: number; percent: number };
  tools: { tokens: number; percent: number };
  skills: { tokens: number; percent: number };
  projectContext: { tokens: number; percent: number };
  messages: { tokens: number; percent: number; count: number };
  reasoningMs?: number;         // thinking time in ms (from last generation)
  currentLeafId: string | null; // latest message id in active branch
}
```

### 2. `src/shared/ipc-contract.ts` — Added IPC channel definition
- Imported `ContextInfo` from chat types.
- Added handler signature: `'chat:contextInfo': Handler<[conversationId?: string], ContextInfo | null>`
- Added whitelist entry: `'chat:contextInfo': true`

### 3. `src/main/customize/commands.ts` — Registered `/context` as built-in command
```ts
{ name: 'context', description: 'Show the context window breakdown for this conversation', source: 'built-in' },
```

### 4. `src/main/chat/orchestrator.ts` — Added `contextInfo()` method (~100 lines)
**CRITICAL:** This is NOT a character-count estimate. It uses **actual provider-reported token counts**.

The method:
1. Gets the currently loaded model (or falls back to default 16K window).
2. Walks the active message branch to find the last assistant message with `stats.promptTokens`.
3. Uses `promptTokens + completionTokens` from those stats as the **ground truth** total — this is EXACTLY what ChatPage's header counter uses (`lastAssistant?.stats?.promptTokens + lastAssistant.stats.completionTokens`).
4. For the breakdown (system/tools/skills/project/messages), it builds the same system prompt and estimates proportions, then **scales them proportionally** to match the real total. This ensures the bars add up correctly.
5. Also captures `reasoningMs` from stats for display of thinking time.
6. If no assistant message has stats yet (first turn), falls back to estimation.

### 5. `src/main/ipc/handlers.ts` — Registered IPC handler
```ts
handle('chat:contextInfo', (conversationId) => chat.contextInfo(conversationId ? z.string().min(1).parse(conversationId) : undefined));
```

### 6. `src/renderer/src/components/chat/ContextInfoPanel.tsx` — Visual component (137 lines, UPDATED)
Uses `formatContext()` from utils for consistent token display ("4K", "256K"). Shows:
- Real total: `"promptTokens / contextLength"` formatted with `formatContext()`
- Per-section bars using the same formatting
- Reasoning time if available (from stats)
- Note at bottom: "Token counts from provider stats. Breakdown is a proportional estimate of what's in the prompt."

### 7. `src/renderer/src/components/composer/Composer.tsx` — Wired up `/context` handling
Same as before — intercepts `/context`, calls IPC, shows panel above textarea with close button.

---

## How it fits into existing patterns

- **Token counting:** Uses the SAME data source as ChatPage's header counter (`lastAssistant?.stats?.promptTokens + completionTokens`). This is provider-reported real data, not estimates.
- **Slash commands:** Follows `/tools`, `/remember` pattern — defined in `builtInCommands()`, matched by regex in Composer, handled before message sending.
- **IPC:** Uses established `invoke('chat:contextInfo', id)` through the preload bridge.
- **Formatting:** Uses existing `formatContext()` utility for consistent "4K", "256K" display.

---

## Potential issues / things to watch for

1. **Connector tool names:** Uses `conn.config.id ?? conn.tool.name` matching how `connectors.available()` returns them. If a connector's ID changes, displayed name should stay consistent with what the model sees.

2. **Stale data risk:** Reads from SQLite directly via `this.store(conversationId)`. If conversation is being edited while user opens `/context`, they may see slightly stale message counts. Acceptable — it's a snapshot.

3. **No model loaded:** If no model loaded at all (first launch), returns `null` → shows toast "No model loaded yet". Correct behavior — can't estimate without knowing model's window size.

4. **First turn edge case:** If user has sent messages but the assistant hasn't completed a response with stats yet, falls back to character-count estimation for total. The breakdown is still scaled proportionally. A note at bottom of panel clarifies this.

5. **Thinking tokens:** Provider doesn't report reasoning/thinking tokens separately — they're included in `completionTokens`. The panel shows thinking time (ms) if available but counts all completion as one bucket. This matches what the provider reports.

6. **Performance:** No network calls or model inference. Reads SQLite + builds system prompt string + estimates proportions. Should complete in < 50ms for any realistic conversation (< 10K messages).

---

## Verification done before finishing

- ✅ `npm run typecheck` — both node and web configs, zero errors
- ✅ `npm test` — all 305 tests pass across 22 test files
- ✅ No linting warnings introduced
- ✅ Follows existing code style (Zod validation, Tailwind classes, formatContext utility)

---

## Changelog of changes from initial version

**Problem identified:** Initial implementation used `estimateTokens()` which counts characters × 3.6 — massively underestimating actual token counts and not accounting for thinking/reasoning tokens at all. The existing ChatPage header counter (`4K/256k`) uses real provider-reported stats and was much more accurate.

**Fix applied:**
1. Changed `estimatedTokens` from character-count estimate to **actual `promptTokens + completionTokens`** from the last assistant message's provider stats (same source as ChatPage header).
2. Breakdown bars are now scaled proportionally to match the real total, rather than being independent estimates that don't add up.
3. Added `reasoningMs` field and display for thinking time.
4. Updated panel text: "Token counts from provider stats. Breakdown is a proportional estimate of what's in the prompt."
5. Uses `formatContext()` utility for consistent token formatting ("4K", "256K") matching existing UI.
