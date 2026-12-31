# Context squeeze

Turns the aged turns of a conversation into **structured checkpoints** so later model requests only read the summary. The newest turns stay verbatim, and when precise details matter the agent calls `expand_context` to read the original back. The complete transcript always stays in the session log and in the UI; it is never deleted.

## What it does

After a turn ends and the agent is idle:

1. It selects the oldest surface span **outside the retained window** (the newest 2 completed turns stay verbatim by default).
2. The cut is aligned to tool-call / tool-result pairs, so a tool call is never split.
3. It uses **its own summarization prompt** (not the Harness compact prompt) to turn that transcript into a fixed-structure checkpoint: user goals, settled decisions, key facts, files and artifacts, errors and conclusions, open items and next steps, expandable clues.
4. It replaces the span with one summary message through the public surface replacement primitive (`surfaceOp: { op: 'replace' }`) and writes a `compaction/summary` record holding the replaced token count and the summarizer usage.

Every later request is derived from the surface, so the model sees the summary plus the newest turns verbatim; the session log and the UI keep the full history.

## Cost

In the author's own tests, the average session cost was about 40% lower after context squeeze was enabled. The figure comes from the author's long sessions, not a controlled benchmark: the gain depends on conversation length, how much tool output the session produces, and how much of the history is actually outside the retained window.

## The `expand_context` tool

```
expand_context({ id?: "squeeze-…", query?: "keyword", maxChars?: 8000 })
```

- Without `id`: list the spans already squeezed in this session (id, turn range, replaced token count, first summary line).
- With `id`: return that span's original messages in order, truncated to `maxChars`.
- With `query`: only the messages mentioning the keyword — useful for finding one command, a file path, or a full error.

The summary message carries its `id`, so the model can expand it on demand.

## Configuration

The row configuration lives on the `context-squeeze` row in `cordis.patch.yml` (there is no schema; the plugin validates and clamps the values itself):

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. |
| `retainTurns` | `2` | Newest completed turns kept verbatim. |
| `maxRegionChars` | `60000` | Input cap for one squeeze; beyond it only the oldest part is squeezed and the rest waits for later turns. |
| `minRegionChars` | `1200` | Spans smaller than this are skipped (not worth an extra model call). |
| `maxSummaryTokens` | `null` | Hard summary output cap. Default `null` (also accepts `0` or `'unlimited'`) means uncapped by the plugin; the route/model default output limit applies. A positive integer sets a hard cap, clamped to `[128, 262144]`. |
| `messageChars` | `4000` | Per-message truncation while rendering the span. |
| `expandChars` | `8000` | Default budget of the expansion tool. |
| `expandMaxChars` | `24000` | Hard cap of the expansion tool. |
| `timeoutMs` | `180000` | Summarizer call timeout. |

## Limits

- **Fixed overhead is not compressed**: system prompt, tool schemas and runtime context stay complete.
- **Tail retention**: the newest `retainTurns` turns are always verbatim, and the current turn is never compressed.
- **One span per turn**: only one span is processed per idle period; a long backlog catches up turn by turn instead of blocking for a long time.
- **Unprofitable summaries are rejected**: if the summary is at least 90% of the original token count, the original is kept and no replacement is written.
- **Output length and truncation handling**: when uncapped (`maxSummaryTokens: null`, the default), the summarizer prompt gives a soft target of about 1500–2500 tokens and explicitly allows exceeding it to keep facts complete. If the provider still finishes with `max-tokens` but returns non-empty text, the summary is kept (with a warning on stderr); only empty text or an error/aborted call discards it. The same non-empty rule applies to a custom positive `maxSummaryTokens`. When uncapped, `compaction/summary` omits the `maxTokens` field.
- **Summary quality is the bottleneck**: compression loses detail; the expansion tool recovers it. If the agent expands too often, raise `retainTurns` first; if you configured a small numeric `maxSummaryTokens`, raise it or reset it to `null`.
- **Runtime logs on stdout/stderr**: plugin startup, each committed squeeze, and each summarization failure emit a `console.log` / `console.warn` line (such as `[context-squeeze] active: ...`, `[context-squeeze] squeezed session ...`, `[context-squeeze] summarization failed for session ...`) directly to the host process stdout/stderr instead of only an invisible internal logger.
- **Coexists with the built-in `/compact`**: both write standard `compaction/*` records. With the pressure kept low, the built-in automatic compaction usually does not trigger.
- **Auditable**: every summary carries `compaction/summary` with `shadowedTokenCount` (estimated tokens of the replaced original) and `usage` (tokens spent on the summarization call) — the ledger of the effect.
- **Subagent sessions are skipped** (`origin: "subagent"`).

## Verification

- 38 offline assertions over a fake session surface: span selection, retained window, tool-pair balance, character caps, summarizer call arguments, `compaction/start|summary|end` writes, the replacement message, `expand_context` list/expand/filter/unknown id, refusal of unprofitable summaries, and non-monotonic surface seq selection.
- `0.1.1` adds regression tests (`npm test`, 6 cases) covering uncapped defaults (`null`/`0`/`'unlimited'`) omitting `maxTokens`, numeric caps and clamping to `[128, 262144]`, keeping non-empty `max-tokens` summaries, rejecting empty or `error` results, and `expand_context` list/expand. Verified end-to-end against the live DeepSeek streaming API on a real session span: 1200-cap run ended with `stop_reason: max_tokens` and was discarded; uncapped run finished with `end_turn` and committed the full replacement.
- Hot reload verified through the Plugin Manager (disable/enable loads the new code from disk; no Harness restart needed).
- Installed in the `web` profile with `fiberPhase: active`; `expand_context` is registered and callable.
