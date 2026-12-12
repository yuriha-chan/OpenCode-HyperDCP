# Changelog

All notable changes to OpenCode-HyperDCP are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [102.1.0]

### Added

- Optional `role: "user" | "assistant"` filtering for `recall_compressed` searches.
  Tool outputs are searched as part of their assistant messages.
- OpenCode v2 prepared skill attachments are recognized in conversation history and
  recorded as loaded skills, without reloading an already observed attachment.

### Changed

- Summary guidance emphasizes reusable knowledge and forward value rather than
  chronological activity reports. Manual compression prompts delegate the workflow
  to housekeeping entry guidance.
- The `edit_memo` tool exposes up to three nested topic levels per call, while memo
  documents retain support for six levels.
- `/dcp edit-file` during housekeeping replaces the pending summary buffer.
  Subsequent appends use the file text, and successful leave publishes one final
  version. Outside housekeeping, file edits still save a new active version
  immediately.

### Fixed

- Compression preserves recorded housekeeping entry and leave boundaries, including
  split tool results, without retaining unrelated compressed message content.
- Housekeeping guidance counts uncovered messages rather than all source messages.
  After successful leave, re-entry requires an ordinary non-housekeeping tool
  execution or a new user message.
- V2 string-valued tool errors receive message-reference labels, with cleanup
  preventing duplicate labels on replay.
- Range compression with user-message protection preserves all nonempty text parts
  in order, including user requests following prepared skill text.
- V2 manual compression authorization expires on the next ordinary user turn while
  preserving authorization for the command-generated pass, including queued prompts.
- V2 honors `compress.maxToolOutputChars` for successful textual tool results without
  changing stored history, errors, file payloads, or housekeeping entry and receipt
  output.
- Manual memo set/clear, summary toggle, and message protect/unprotect commands save
  their changes outside housekeeping so they survive session restart.
- V1 auto-update discovers the HyperDCP package using its current npm package name.

## [102.0.1]

### Fixed

- OpenCode v2 skill loading accepts normalized content blocks and stores their text
  without passing structured content to the string-only skill recorder.

## [102.0.0]

### Added

- OpenCode v2 support alongside v1 in one package, with separate native server and
  TUI registrations sharing DCP operations. Includes housekeeping, compression,
  summary tools, memo, skill lifecycle, commands, and compression notifications.
- V2 model-request cleanup for untrusted DCP tags, with default stop sequences
  guarding DCP tag generation. Trusted context annotations are injected afterward;
  request cleanup does not rewrite the saved transcript.
- Lifecycle-based subagent protection on both hosts through
  `compress.protectSubagent`: `none`, `metadata` (default), or `full`.
    - Running executions are retained. Terminal executions are retained when their
      termination message is covered by the last summary projected in conversation
      order; coverage of the calling message alone does not qualify.
    - Steering a running child extends its execution entry; resuming after
      termination creates another entry. Full protection keeps the report delivered
      for that execution, not a later answer fetched from the child session.
- A read-only loaded-skills page (`/dcp-tui-skills`) showing `in context` for loaded
  skills not in the protected list and `injected` for loaded, protected skills.
- Scrollable block summaries with mouse-wheel and Up/Down, Page Up/Page Down,
  Home/End controls; Messages paging with `<` and `>`; Edit buttons and key hints.
- Markdown rendering for block summaries and memo documents, with distinct heading
  colors and shared formatting styles.

### Changed

- Housekeeping stores semantic staged edits and episode history, with cumulative
  checkpoints and separate application details for undo/redo. Saved transaction
  metadata is migrated when restored.
- TUI views share incremental per-session caches. Conversation changes refresh
  after assistant completion; DCP views observe committed state, including editor
  saves, while retaining valid page and summary-version selections.
- Summary editing and inspection expose document text without the compression
  header or block-reference tag. Model-context projection generates trusted
  wrappers separately; existing persisted summaries remain readable.
- Dedicated subagent protection replaces generic compression protection for
  `task` and `subagent`. Removed `task` from default `compress.protectedTools`;
  explicit and wildcard generic rules cannot restore that behavior.
  `commands.protectedTools` defaults are unchanged.
- Housekeeping source tracking uses message and tool-call identities instead of
  persisted native part IDs, with compatibility for existing saved metadata.
- Completed housekeeping entry messages retain operation counts and explain omitted
  tool calls. Passes without work qualifying for an unforced leave explicitly
  discourage retrying housekeeping, using the same criterion as the leave guard.
- Housekeeping entry guidance and the uncovered-range list explain that each listed
  range is a maximal gap that may be divided: agents may compress any contiguous
  sub-range and leave the remainder uncompressed, and splitting a range is optional.
  The leave guard likewise directs dividing an unsuitable whole range instead of
  abandoning compression.

### Fixed

- Editor terminal restoration and the memo/summary save workflow.
- Stale sidebar and page data after conversation completion or committed DCP edits.
- White-on-white TUI button labels on dark terminals.
- Missing block header and version rows when a long summary overflows its viewport.
- V2 TUI module registration and command visibility in menus and slash completion.

## [101.1.0]

### Changed

- Housekeeping entry guidance reminds agents that eligible messages are already in
  context and places a skill-unload reminder after the loaded-skill list.
- The leave guard emphasizes completing the compression plan and reserves forced
  exit for cases where compression was not planned or cannot be performed.
- Leave receipts explain that housekeeping messages, tool calls, and results are
  omitted from model context. Missing tool-call history implies neither an absence
  of compression nor automatic compression.

## [101.0.0]

### Added

- Transactional housekeeping with explicit entry and leave tools, durable operation
  checkpoints, retry handling, and conversation revert/restore support.
    - Entry placeholders show compact operation counts without working details or
      recall results.
    - Leaving requires a successful compression, expansion, context toggle, or
      summary rewrite; other work requires an explicit `force=true` override.
    - Gzip entry snapshots and cumulative base-relative deltas are loaded only when
      operations or recovery need them. Required missing or corrupt checkpoints
      stop the affected request without partially publishing recovery state.
    - Entry captures a todo-status snapshot.
- Native skill lifecycle tracking: duplicate loads require `force=true`, and
  `unload_skill` marks a skill unloaded. Loaded status changes immediately;
  protected skill context changes only after a successful housekeeping leave.
  Protected calls and results are injected after the memo. Both lists start empty;
  historical skill calls are not backfilled.
- Structured memo editing.

### Changed

- Skill calls are no longer protected by default through `protectedTools`.
  Explicit configuration remains respected; lifecycle-based protection replaces
  the default blanket protection.
- Block synchronization, pruning, and compression-duration attachment use indexed
  lookups to avoid repeated matching scans.
- Memo text rendering and append inputs are simplified.

### Fixed

- Message replacement behavior during context transformation.

## [100.0.0]

First public release of the HyperDCP fork of
[opencode-dynamic-context-pruning](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning).
The fork point is upstream v3.1.12 (`0657cd2`); the version jumps to `100.0.0` to mark
divergence from upstream versioning and is published under a new package identity
(`@architectural-composition/opencode-hyperdcp`, renamed from `@tarquinen/opencode-dcp`).

### Philosophy

HyperDCP makes the OpenCode context window observable and controllable: every
compression is a visible, reviewable block, and nothing is discarded without a
deliberate decision.

### Added

- **Message review and manual control**: `/dcp view` (list and per-block detail with
  message ranges `startId→endId`) and `/dcp edit` commands; manual message protection
  via `/dcp protect` and `/dcp unprotect`, plus a `/dcp messages` review command.
- **Dynamic recall tool** (`recall_compressed`): search and retrieve the original
  messages folded into any compressed block.
- **Block revision toolkit**: `rewrite_summary` tool plus `/dcp rewrite` and
  `/dcp toggle` commands; `expand_block`, `edit_summary`, `append_summary`, and
  `save_summary` tools with auto-save of the pending edit buffer at turn end.
  A version scheme (`0`=disabled, `1`=original, `2+`=rewrites) backs this.
- **`fetch_summary_versions` tool** to inspect a block's individual summary versions.
- **`toggle_summary_version` tool and `/dcp autotoggle` command**, letting the agent
  switch or cull summary versions when enabled. Autotoggle state persists per session.
- **Persistent memo** (not present upstream): a session memo block placed after the
  last compression block, with the `edit_memo` and `read_memo` tools and the
  `/dcp memo` command, later editable via `$EDITOR`.
- **Size-based tool output pruning** (`compress.maxToolOutputChars`) to truncate
  oversized tool outputs before compression.
- **Protected tools configuration** (`compress.protectedTools`,
  `commands.protectedTools`) with rich per-consumer rules (`protect`, `truncateSize`,
  `truncateDirection`, `keepLast`).
- **`minCompressTokens` config** (default 2000, 0 disables).
- **Uncovered range detection**, injected into nudges and manual triggers so messages
  not covered by any active block are surfaced.
- **TUI sidebar** (new `src/tui.tsx`, plugin id `dcp-blocks`): a collapsible
  `DCP Blocks` sidebar mounted in the `sidebar_content` slot showing each block with
  its range, mode, active version, token cost, and topic.
- **TUI pages**: block detail with per-version tabs, messages view, and an editable
  memo view; `/dcp-tui-blocks`, `/dcp-tui-messages`, and `/dcp-tui-memo` palette
  commands.
- **Block summary editing in `$EDITOR`** via a visudo-style temp-file handoff
  (`/dcp edit-file`) with automatic on-screen refresh after an edit.
- **Memo editing in `$EDITOR`** via `/dcp memo-file`.
- **Debug dumps**: `/dcp debug on <dir>` writes each post-transform LLM query to
  `<dir>/YYYYMMDDHHMMSS.SSSS.json`; `/dcp debug off` stops it.
- **PTY-driven TUI capture harness** under `scripts/` with Playwright-style scenarios
  and PNG screenshots, used to generate the README images.

### Changed

- Package renamed to `@architectural-composition/opencode-hyperdcp`; new description and keywords;
  `docs/screenshots/` now ships in the npm tarball.
- Compression blocks are filtered to the active conversation branch.
- Block metadata (`startId`, `endId`, `topic`, `mode`) is injected as XML attributes;
  the `range='...'` block tag is compacted.
- Nudges fire based on non-compressed token counts.
- Message refs are persisted every turn when new messages appear; unknown refs render
  as `?` instead of being guessed.
- The compress prompts require a topic that reflects actual conversation content.
- `set_memo` was removed in favour of `edit_memo` for surgical memo updates.
- Removed block-consuming logic and the `(bN)` placeholder inlining; added
  no-overlap enforcement for compression ranges.
- Rewrote the README around the plugin's philosophy with screenshots.

### Fixed

- Uncovered range `endId` tracking and adjacent-block reporting.
- Block expansion overlap checks.
- `compressedTokens=0` for batched ranges; token count displays in `/dcp view`.
- `resetOnCompaction` summary safety when persisting message ids.
- Messages-list preview and compression-flag display.

### Removed

- `set_memo` tool (replaced by `edit_memo`).
- Recall-by-blockId as a bulk operation (superseded by targeted `recall_compressed`).

[101.0.0]: https://github.com/yuriha-chan/OpenCode-HyperDCP/releases/tag/v101.0.0
[100.0.0]: https://github.com/yuriha-chan/OpenCode-HyperDCP/releases/tag/v100.0.0
