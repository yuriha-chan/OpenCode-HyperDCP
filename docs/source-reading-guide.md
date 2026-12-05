# Source reading guide: state, persistence, synchronization, and messages

This guide follows the implementation from stored conversation history to the
request sent to the model. It separates three things that are easy to confuse:

1. **Host history**: conversation records owned and persisted by OpenCode.
2. **DCP state**: compression blocks, coverage, memo, references, and transactions
   owned and persisted by this plugin.
3. **Projected context**: the message array prepared for one model request.

DCP replacing messages in projected context does not mean deleting those records
from host history. The TUI also has its own read-only presentation cache; that cache
is not the source of compression state.

Paths below are relative to the repository root. Follow named symbols rather than
line numbers, which move as implementation changes.

## 1. Suggested reading order

| Pass | Read | Question to answer |
| --- | --- | --- |
| State model | [`lib/state/types.ts`](../lib/state/types.ts) | What is a block, which IDs does it contain, and which state belongs to a transaction? |
| Storage | [`lib/paths.ts`](../lib/paths.ts), [`lib/state/persistence.ts`](../lib/state/persistence.ts), [`lib/state/state.ts`](../lib/state/state.ts) | What survives restart, and how is it restored? |
| Drafts | [`lib/housekeeping/state.ts`](../lib/housekeeping/state.ts), [`lib/state/housekeeping-draft-store.ts`](../lib/state/housekeeping-draft-store.ts), [`lib/housekeeping/tools.ts`](../lib/housekeeping/tools.ts) | How does staged work become committed state? |
| Coverage | [`lib/compress/state.ts`](../lib/compress/state.ts), [`lib/expand-block.ts`](../lib/expand-block.ts), [`lib/messages/sync.ts`](../lib/messages/sync.ts) | How are block coverage and lookup indexes kept consistent? |
| Host entry points | [`index.ts`](../index.ts), [`lib/hooks.ts`](../lib/hooks.ts), [`server.ts`](../server.ts) | Where does each host call the shared operations? |
| Conversion and projection | [`lib/v2-session.ts`](../lib/v2-session.ts), [`lib/model-context.ts`](../lib/model-context.ts), [`lib/messages/prune.ts`](../lib/messages/prune.ts) | Which representation is being read or modified? |
| Presentation | [`src/tui-state.ts`](../src/tui-state.ts), [`src/tui-cache.ts`](../src/tui-cache.ts), [`src/tui-client.ts`](../src/tui-client.ts), [`src/tui-events.ts`](../src/tui-events.ts) | Why can displayed history differ from model context? |

## 2. Data structures and identities

### The runtime aggregate

Start with `SessionState` in `lib/state/types.ts`. It contains both durable data
and process-local bookkeeping; it is **not** the on-disk schema.

Its central compression fields are:

| Field | Responsibility |
| --- | --- |
| `prune.messages.blocksById` | Block records, summaries, versions, coverage, origin, and activity metadata. |
| `prune.messages.activeBlockIds` | Set of currently active block IDs. |
| `prune.messages.activeByAnchorMessageId` | Where a block summary can be inserted in conversation order. |
| `prune.messages.byMessageId` | Per-message historical and active block membership, plus a token count. Used to decide which originals to omit. |
| `prune.tools` | Separate tool-pruning bookkeeping. Do not confuse it with whole-message block coverage. |
| `messageIds` | Mapping between raw host IDs and short model-facing references. |
| `housekeeping` / `housekeepingHistory` | Active transaction and retained transaction records. |

`CompressionBlock` deserves a separate read. In particular:

- `directMessageIds` / `directToolIds` identify directly attributed coverage;
  `effectiveMessageIds` / `effectiveToolIds` include effective combined coverage.
- `anchorMessageId` is a raw host message ID used for projection.
- `compressMessageId` and `compressCallId` identify the compression's origin.
- `startId` / `endId` are range references, not a replacement for explicit coverage.
- `activeVersionIndex`: `0` disables the summary, `1` selects the original,
  and `2+` selects a rewrite.
- `pendingEditBuffer` and `pendingExpandedMessageIds` participate in staged edits.

The block record and its indexes are related but distinct structures. Never assume
that seeing a correct block in `blocksById` proves that `byMessageId` is complete.

### IDs with different jobs

| Identity | Example / owner | Use |
| --- | --- | --- |
| Raw message ID | Host message ID | History lookup, coverage, anchors, transaction message identity. |
| Short reference | `m0001` | Model-facing selection; `messageIds.byRawId` and `byRef` translate it. |
| Block reference | `b1` | Summary identity, distinct from a message reference. |
| Tool-call ID | Host call ID | Retry identity and call/result association. |
| Part ID | SDK part field | Representation field; not persisted housekeeping source identity. |

Read [`lib/message-ids.ts`](../lib/message-ids.ts) for `assignMessageRefs` and tag
formatting. Allocation is suppressed during housekeeping. Reverse reference lookup
is reconstructed on restoration rather than serialized as a second authoritative map.

### Memo, skills, and subagents

- [`lib/memo.ts`](../lib/memo.ts): structured memo tree and text rendering.
- [`lib/skills.ts`](../lib/skills.ts): immediate `loadedSkills` changes;
  `protectedSkills` is the committed set used for context injection. Leaving
  housekeeping publishes a snapshot of loaded skills into that protected set.
- [`lib/subagents/protection.ts`](../lib/subagents/protection.ts): execution entries,
  steering, terminal reports, retention selection, and rendering.
- [`lib/subagents/observations.ts`](../lib/subagents/observations.ts): independent
  host observations feeding the shared lifecycle policy and strict publication.

Subagent execution records retain delivered reports, not a refreshed answer from
the child session. Running steering belongs to the existing execution; a resume
after termination creates another entry.

## 3. Persistence and transaction publication

### Root state versus runtime state

`PersistedSessionState` in `lib/state/persistence.ts` explicitly defines the root
JSON format. Maps and sets are serialized deliberately; the implementation does
not simply JSON-stringify `SessionState`.

`getSessionFilePath` in `lib/paths.ts` resolves:

```text
$XDG_DATA_HOME/opencode/storage/plugin/dcp/<sessionId>.json
# Without XDG_DATA_HOME: ~/.local/share/opencode/storage/plugin/dcp/<sessionId>.json
```

Read `createSessionState`, `resetSessionState`, and `initializeSessionState` in
`lib/state/state.ts` together with the restoration helpers in
[`lib/state/utils.ts`](../lib/state/utils.ts). Initialization restores persisted
state only when switching to a session not already initialized in that state object.
It also derives runtime information from supplied history.

`saveSessionState` logs write failure instead of propagating it;
`saveSessionStateStrict` propagates failure. Both advance revisions. Root writes
are queued per session and use a temporary file followed by atomic rename.
Strict stale revisions reject; non-strict stale writes are skipped.

`loadSessionState` has a tolerant read/parse boundary, but transaction, skill, and
subagent validation also have strict initialization paths. Follow the decoder and
caller before concluding that any malformed persisted value is silently ignored.

### Draft storage and commit order

`HousekeepingDraft` owns only `prune`, `stats`, `memo`, `nudges`, and
`protectedSkills`. It is not a second complete `SessionState`.

`lib/state/housekeeping-draft-store.ts` stores snapshot/delta payloads separately
under `housekeeping/<encoded-sessionId>/` inside the DCP storage directory.
The root transaction keeps `baseRef`, `draftRef`, and operation checkpoint refs.

Read these symbols in order:

1. `draftState` / `cloneDraft` / `publishDraft` in `lib/housekeeping/state.ts`.
2. `runSharedHousekeepingMutation` in the same file.
3. `enterHousekeeping` / `leaveHousekeeping` in `lib/housekeeping/tools.ts`.
4. [`withSessionCoordinator`](../lib/housekeeping/coordinator.ts).

The mutation path writes a draft checkpoint, strictly saves candidate transaction
metadata, and only then publishes that metadata to live memory. Retry records use
message/call identity so repeating a successful call does not apply it twice.

On leave, pending buffers are finalized, protected skills are captured, and the
candidate committed root is strictly saved **before** publishing the draft into
live state. Notifications happen after commit; their failure does not roll it back.
`contentRevision` guards against committed context changing beneath an active
transaction. The coordinator serializes operations for the same state object and
supports reentrant calls; it is not a cross-process file lock.

## 4. Synchronization is several different operations

Do not read every function named “sync” as a full history reconciliation.

### Block activity versus membership

`lib/messages/sync.ts` exposes two intentionally different operations:

- **`syncCompressionBlocks`** validates origins and on-chain coverage against
  supplied history, updates activity/anchor indexes, and rebuilds membership.
  The v1 message transform calls this full operation.
- **`syncCompressionBlockMembership`** retains existing block activity and anchors,
  sanitizes membership, and fills coverage membership for active blocks' effective
  message IDs present in the supplied history. The v2 context hook calls this
  narrower operation after initialization.

This distinction matters because v2 `session.context()` is a separate read of the
latest history window, **not** an atomic snapshot of the selected model request.
An origin missing from that read must not automatically deactivate a block during
request preparation.

A useful debugging example is expansion: `expandBlock` changes a block's effective
coverage. If the corresponding `byMessageId` membership is missing, projection can
insert the summary through the anchor index while retaining expanded originals
through the coverage index. Inspect both indexes, not just the summary record.

### Transaction reconciliation and lifecycle synchronization

- `reconcileSessionHistory` in `lib/housekeeping/state.ts` initializes state,
  handles compaction, and reconciles housekeeping records. Tool refresh paths use it.
- [`lib/housekeeping/history.ts`](../lib/housekeeping/history.ts) owns reconciliation
  and the shared housekeeping projection planner. Projection hides completed
  housekeeping work and substitutes boundary receipts; it is not compression-block
  replacement.
- `syncSubagentExecutions` merges host observations into durable execution records;
  partial history reads do not mean all absent executions should be deleted.

The native context hook initializes and performs targeted synchronization; it does
not call the tool refresh path's full transaction reconciliation.

## 5. Message conversion: two paths, not one round trip

### V1: host-shaped parts are already the shared history representation

`WithParts` in `lib/state/types.ts` is `{ info: Message, parts: Part[] }` using
the v1 SDK's types. Start at `index.ts`, then follow
`createChatMessageTransformHandler` in `lib/hooks.ts`:

```text
host WithParts[]
  → initialization / lifecycle / transaction reconciliation
  → full block synchronization
  → housekeeping-history projection
  → tag cleanup / tool truncation / reference allocation / tool caches
  → prune: committed block summaries, memo, protected skills, subagent protection
  → nudges / message-reference tags / remaining request cleanup
```

Read `filterCompressedRanges` in `lib/messages/prune.ts` for summary placement and
coverage removal. This traversal works with SDK parts, including embedded tool
states/results.

### V2: stored history normalization and model-request projection are separate

`server.ts` has two inputs with different purposes:

```text
session.context() native stored messages
  → normalizeV2History → WithParts[] for shared operations and bookkeeping

session.hook("context") request.messages
  → direct model-message projection → provider-bound request
```

`normalizeV2History` in `lib/v2-session.ts` does **not** create the outgoing
request. It converts supported stored records into shared history shapes:

- User/synthetic text becomes user parts; owned display-only synthetic text is ignored.
- Assistant text, reasoning, tool states/call IDs, and usage counters are retained.
- Text/directory attachments become decoded text; supported images/PDFs become file
  parts. Tool output normalization collects textual content.
- Completed native compaction becomes a summary marker for shared history policy.
- Unhandled native record kinds are omitted; this is not a lossless host transcript
  serializer. Generated SDK part IDs are representation fields, not native provenance.

For outgoing context, read the actual hook order in `server.ts`:

1. Initialize state; repair membership; synchronize subagent observations.
2. Resolve model limit and effective permissions; render system guidance.
3. `prepareModelContext`: remove owned display-only output, strip untrusted DCP
   markup, project housekeeping history, and add DCP stop sequences.
4. Select normalized sources by request message IDs and allocate references.
5. `projectContextBlocks`: remove covered originals and insert committed summaries.
6. Inject committed memo, protected skills, and selected subagent protection.
7. Inject nudges and message-reference annotations.

Steps 3–7 are implemented in `lib/model-context.ts`; system policy is in
[`lib/prompts/system-guidance.ts`](../lib/prompts/system-guidance.ts). Trusted content
is injected after untrusted-tag cleanup. Draft edits are not substituted for the
committed model-context summary.

V2 model messages can split an assistant call from an ID-less tool-result message.
Projection associates results by **call ID**, not message ID or SDK part ID. Repeated
ambiguous call IDs are handled conservatively rather than assuming global uniqueness.

### Summary documents versus context wrappers

Read [`lib/summary-text.ts`](../lib/summary-text.ts) and
[`lib/messages/block-summary.ts`](../lib/messages/block-summary.ts) together.
`summaryDocument` removes generated wrappers from editable text;
`contextBlockSummary` selects the committed version and regenerates trusted wrappers
from the actual block identity. Stored originals may already contain wrappers, while
rewrites can be plain documents. Do not infer the editable document format from one
persisted `summary` string alone.

## 6. TUI synchronization is observation, not model projection

The TUI reads two sources:

- `src/tui-client.ts`: host conversation history for the Messages page, with initial
  reads and targeted single-message reads through separate native host endpoints.
- `src/tui-state.ts`: committed DCP root file projected into display records. File
  stamps avoid reparsing unchanged files; it does not load transaction draft payloads.

`src/tui-cache.ts` combines them per session. Streaming changes queue IDs; completion
makes them ready for targeted refresh. `src/tui-events.ts` supplies native host
events and disposal. Active observers also trigger lightweight committed-file checks.
An editor save refreshes this same cache rather than creating another refresh owner.

Consequently, seeing an original in the Messages viewer is not proof that it remains
in the model request. Likewise, a host context meter based on the last assistant's
usage is not a measurement of the next projected request. Read
[`lib/token-utils.ts`](../lib/token-utils.ts) and
[`lib/commands/context.ts`](../lib/commands/context.ts) separately when investigating
reported usage; counters, text estimates, and provider usage are different quantities.

## 7. Tests to read beside the implementation

| Concern | Focused source examples |
| --- | --- |
| Initialization, persistence, transaction behavior | `tests/housekeeping.test.ts`, `tests/housekeeping-draft-store.test.ts`, `tests/skill-state.test.ts` |
| Block synchronization and replacement | `tests/messages-sync.test.ts`, `tests/messages-prune.test.ts`, `tests/expand-block.test.ts` |
| Housekeeping visibility and call identity | `tests/housekeeping-history.test.ts`, `tests/request-tag-cleanup.test.ts` |
| Actual v2 registration-to-operation connections | `tests/host-permissions.test.ts`; search test names for `v2 block projection` and `native expand_block` |
| Native content normalization | `tests/recall-compressed.test.ts`, `tests/token-usage.test.ts` |
| Subagent lifecycle, delivered reports, and persistence | `tests/subagent-protection.test.ts` |
| Presentation cache and native refresh wiring | `tests/tui-state.test.ts`, `tests/tui-cache.test.ts`, `tests/tui-client.test.ts`, `tests/tui-events.test.ts` |

When tracing a defect, first identify the representation and ownership layer. Then
follow one raw message ID through host history, block coverage, lookup membership,
and projected request. This is more decisive than comparing a summary token count
with a UI meter alone.
