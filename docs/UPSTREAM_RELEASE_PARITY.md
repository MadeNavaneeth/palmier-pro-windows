# Product parity: source baseline and current release

**Target:** comparable observable editing and agent-assisted workflows in the
Windows implementation, verified end to end. This is a capability inventory,
not a percentage, release certification, or representation of the proprietary
application's internal implementation.

## Reference and evidence boundaries

| Reference | What it establishes |
|---|---|
| [Final public GPL source (last-gpl-source)](https://github.com/palmier-io/palmier-pro/tree/8805801fa4df8bc2dbc57cb0a854a1f5108f95c6) | Reproducible public source and tests for the v0.7.6-era behavior. |
| [Source retirement #578](https://github.com/palmier-io/palmier-pro/pull/578) and [binary license](https://github.com/palmier-io/palmier-pro/blob/4b4bd1d5b2446b5c9043726dd6aa2a71b0ddc444/BINARY_LICENSE.md) | Later executable releases are proprietary; do not assume their source is public or reconstruct private implementation. |
| [Current public main](https://github.com/palmier-io/palmier-pro/commit/4b4bd1d5b2446b5c9043726dd6aa2a71b0ddc444) / [appcast](https://github.com/palmier-io/palmier-pro/blob/4b4bd1d5b2446b5c9043726dd6aa2a71b0ddc444/appcast.xml) | v1.1.0, build 109, published December 22, 2026. Public main is release metadata and preserved source, not the current binary's source. |
| [Official changelog](https://www.palmier.io/changelog) and [product documentation](https://www.palmier.io/docs/what-is-palmier-pro) | Post-freeze documented feature behavior, not internal code or undocumented behavior. |
| Windows main `31d9b34b3858c1b8ee593069f503cc894886c7dc` | Candidate inventory below examines committed Windows main as of December 27, 2026. Open PRs are not implemented-on-main evidence. |

The GitHub comparison from the frozen GPL tag to current public main shows no
application-source or test-file changes. The automated issue snapshot in
[UPSTREAM_SNAPSHOT.md](./UPSTREAM_SNAPSHOT.md) remains the source of truth for
the upstream GitHub reference and open-issue inventory. The narrower
[UPSTREAM_PARITY.md](./UPSTREAM_PARITY.md) and [UPSTREAM_ISSUES.md](./UPSTREAM_ISSUES.md)
track individual issue dispositions. Closing a portable part of an issue or
classifying a Mac-specific bug as not applicable does not establish that the
entire user-facing feature has been implemented.

**Disposition:** Implemented means matched behavior plus relevant regression
evidence on committed Windows main. Partial means specific foundations exist
but end-to-end parity does not. Planned means capability absent. Unknown means
the public evidence or Windows behavior has not been established. Different by
design and N/A platform must explain the alternative or platform constraint;
they are not shortcuts for portable workflows.

## A. Remaining final-GPL feature gaps

| Priority | Observable capability and upstream evidence | Windows disposition / current foundation | First verifiable slice |
|---|---|---|---|
| P0 | Group selection moves, shared snapping and overwrite semantics ([#487](https://github.com/palmier-io/palmier-pro/pull/487), `TimelineInputController.swift`, `EditorViewModel+ClipMutations.swift`) | Partial: `EditorController.moveClip` handles a lead and linked group, but not all independent selected clips and overwrite clearing as one operation. | Atomic horizontal move of selected IDs and deduplicated linked partners with bounded common displacement, collision/source mapping, locks, cancellation, one undo; then lane and shared-edge snapping. |
| P0 | Slip edit source range without changing timeline placement ([#301](https://github.com/palmier-io/palmier-pro/pull/301)) | Planned: trim operations are not slip editing. | Source-range planner and controller command; linked limits, speed-aware rounding, undo and source bounds, then actual Trim-tool drag, preview and cancellation. |
| P0 | Accurate audio preview, stereo peak meter and audible scrub/frame step ([#293](https://github.com/palmier-io/palmier-pro/pull/293), [#357](https://github.com/palmier-io/palmier-pro/pull/357), [#418](https://github.com/palmier-io/palmier-pro/pull/418)) | Partial: `shared/audio/audio-playback.ts`, `renderer/engine/audio-preview.ts` and per-window preview exist; retimed source mapping, independent clip identity, stereo meter and real scrub grains need work. | Correct source time and media playback state/rate with tests; then bounded stereo meter and directional on-demand grains. Avoid whole-file blocking caches. |
| P0 | Multi-angle synchronized program and independent microphone tracks ([#283](https://github.com/palmier-io/palmier-pro/pull/283), [#397](https://github.com/palmier-io/palmier-pro/pull/397), [#438](https://github.com/palmier-io/palmier-pro/pull/438)) | Planned: `shared/types/project.ts` and `EditorController` lack multicam group/angle domain; ordinary trim is not multicam parity. | Persisted validated group model, known-offset coverage plan and atomic program/mic creation; then switching/render, ripple/undo, synchronization and real MCP tools. |
| P0 | Synchronize clips by waveform/timecode, consensus lag and long-take drift ([#354](https://github.com/palmier-io/palmier-pro/pull/354)) | Planned: streaming audio envelope and source-time helpers exist, no matching correlator or synchronization tool. | Bounded/cancellable synthetic correlation, signed lag/confidence, transactional placement; verify source-span drift retime independently and then timecode. |
| P1 | Source media preview documents and independent source transport (public `EditorViewModel+PreviewTabs.swift`, `PreviewContainerView.swift`) | Partial: `MediaBin.tsx` has a smaller source monitor, `Preview.tsx` is timeline-only. | Fix selection lifecycle first; open/deduplicate/close source video tabs without moving root cursor or mutating history, preserve source In/Out and isolate transports; then image/subtitle and capture-to-library. |
| P1 | Capture current composited frame to the media library ([#351](https://github.com/palmier-io/palmier-pro/pull/351)) | Planned: `inspect_frame` provides a raw-source temporary PNG, not an undoable durable full-resolution composited asset. | Snapshot-consistent full-resolution capture with current layers, validated frame bounds and destination, durable generated asset import as one undo; UI and agent share actual operation. |
| P1 | Clip-appropriate inspector tabs and expandable media search ([#526](https://github.com/palmier-io/palmier-pro/pull/526), [#548](https://github.com/palmier-io/palmier-pro/pull/548)) | Partial: actual Inspector controls and text filtering exist, not the upstream tab and pane-aware search interactions. | Accessible title Content/Animate organization and scope-correct search focus/Escape, preserve controls and keyboard actions elsewhere; rendered two-size checks. |
| P1 | Recent project discovery and reopening ([#363](https://github.com/palmier-io/palmier-pro/pull/363)) | Partial: `main/services/recent-projects.ts` persists paths, Welcome screen has placeholder. | Search/list actual recent files, validated queued read, explicit missing-file feedback, load failure retains current project; later remove vs delete with appropriate confirmation. |
| P1 | Independent sequences, timeline tabs and grouped timeline search ([#255](https://github.com/palmier-io/palmier-pro/pull/255), [#492](https://github.com/palmier-io/palmier-pro/pull/492)) | Partial: root plus compound-scoped nested timelines; no independent sequence registry/tabs. | Search reachable existing compounds through their scope path; design versioned multi-root identities, settings, undo, preview/export and agent target before exposing standalone sequence CRUD. |
| P1 | Live curve-editor histogram and visual scope behavior (public `VideoEngine.histogramYRGB`, `CurveEditorView`, [#420](https://github.com/palmier-io/palmier-pro/pull/420)) | Planned: `CurveEditor.tsx` / `HueCurveEditor.tsx` explicitly lack histogram. | Derive bounded luma/RGB histogram from latest accepted frame with stale/empty-frame gates; integrate into curve editor and test frame changes and geometry. |
| P1 | Animated visual blur with keyframe lifecycle and rendering ([#540](https://github.com/palmier-io/palmier-pro/pull/540)) | Partial: static blur, motion keyframes, preview/export present but not animated blur. | Ordinary media clips, validated track, frame-specific radius preview and actual export; then full split/move/undo/agent/layer/compound behavior. |
| P1 | Search cached source speech ([#7](https://github.com/palmier-io/palmier-pro/pull/7), [#492](https://github.com/palmier-io/palmier-pro/pull/492)) and visual semantic search ([#553](https://github.com/palmier-io/palmier-pro/pull/553)) | Partial: media library text search and transcript cache exist; no source-time speech results or visual index. Apple-specific model runtime may be N/A, portable index/search is not. | Search authorized cached source segments, bounded cancellation/debounce and source seek; visual indexing/model lifecycle separately. |
| P1 | Interchange with XMEML ([#361](https://github.com/palmier-io/palmier-pro/pull/361)) | Partial: FCPXML paths and tools exist; distinct XMEML workflow absent. | Real destination-compatible fixtures and editable time/clip data, import/export and conform checks. |
| P2 | Reference/source video generation, asset transforms and provenance ([#406](https://github.com/palmier-io/palmier-pro/pull/406), [#481](https://github.com/palmier-io/palmier-pro/pull/481)) | Partial: BYOK fal/Replicate generation and provenance foundations; not all source-guided workflows. | Verified provider capabilities and authorized asset handoff; stable generation receipt and provenance, no guessed model IDs. |

Tool coverage must track actual behavior: public frozen
[ToolDefinitions.swift](https://github.com/palmier-io/palmier-pro/blob/8805801fa4df8bc2dbc57cb0a854a1f5108f95c6/Sources/PalmierPro/Agent/Tools/ToolDefinitions.swift)
contains whole document/timeline/export and media-search/inspection contracts,
sync, beat detection and multicam tools. Windows alternate tool names may cover
part of a workflow; aliases alone do not close a gap. Build authoritative
domain operations first, then expose validated MCP/Agent and UI surfaces.

## B. Post-freeze v0.12–v1.1.0 documented behavior

The rows below are original workflow descriptions from the official changelog
and product documentation. They are not derived from proprietary binaries, and
private implementation details remain unknown.

| Priority | Documented user workflow | Windows evidence / disposition | Prerequisite or verification |
|---|---|---|---|
| P0 | v1.0 workspace: projects with multiple timelines and chat sessions, prompt-first start, duplicate projects (v1.1) | Partial: `main/sessions.ts` has one controller and agent per window, basic New/Open, per-window agent; durable project/timeline/chat registry and sidebar workflows absent. | Stable IDs, explicit agent target, one authoritative mutable owner, persistence/reload, project duplication with authorized assets; then sidebar and prompt-first UI. |
| P0 | Named timeline snapshots/history and safe save/recovery ordering | Partial: undo history and crash recovery exist, not complete named/persistent version snapshots. | Preserve authored writes and document identity; transactional named restore and test save/autosave overlap, reloading and history semantics. Current unmerged save-race candidate is not main evidence. |
| P0 | v1.1 robustness: long chats, reconnecting MCP, file identity, shared transcription, constrained layout | Partial/Unknown: existing history/transcript/cache and MCP bridge; specific workflows require matching tests, a release note alone is not proof of a Windows bug or fix. | Reproduce each observed behavior in current Windows; ensure credentials, session isolation, cancellation, data boundaries and UI remain safe. |
| P0 | Current [Agent/MCP workflow documentation](https://www.palmier.io/docs/agent-and-mcp): explicit project and timeline selection, snapshots, targeted undo, asset and comment management | Partial: one controller/session and existing validated commands; no full durable multi-document/tool identity contract or named snapshot tool. | Explicit project/timeline IDs for new scoped operations, safe headless open/show, snapshots and targeted undo refusing stale edits, only after model identity and domain tests. |
| P1 | v1.0 threaded project comments; v1.1 team/public review links, browser feedback reflected in the timeline and agent, revision replacement | Partial locally / Planned hosted: `shared/editor/markers.ts` supports individual comments/status, not threaded revision-addressed review. No external collaboration backend integration. | Local threaded comment data first, new local comments private until explicitly published; replies to already shared comments follow the published review contract per [Review documentation](https://www.palmier.io/docs/review); any independent hosted service requires explicit product design, authorized sharing, access control, revocation, version identity and idempotent comment reconciliation. No proprietary service imitation or assumed access. |
| P1 | Documented agent file-access profiles and portable project packaging/privacy distinctions | Partial / Unknown: local BYOK and restricted read-only Codex bridge, normal project schema does not embed chat history. | Keep ordinary save privacy separate from explicit self-contained export; verify authorized project packaging and the documented file-access profiles with least privilege, visible user controls and actual permission tests. |
| P1 | Timeline-specific proxies, custom keyboard shortcuts, media/workspace search, project templates | Partial: global proxy modes, bundled skills and preset keys; no complete independent per-timeline policy, user binding or reusable project template workflow. | Durable scope IDs, validated proxy/source selection, shortcut conflicts/accessibility, authorized asset references and reproducible template behavior. |
| P1 | Advanced visual work: tracking-based masking, per-line title backgrounds, curved text, tilt, speed ramps, color-managed workspace | Partial/Planned: existing static title backgrounds, static scalar speed, grading and delivery HDR, but these are not equivalent features. | True per-frame/render semantics, persisted animation/mask geometry, range/copy/split/undo, preview + real export. High-precision working space and color metadata before claiming color-managed parity. |
| P1 | Editable interchange titles and additional sound workflows, including WAV and stem separation | Partial: FCPXML and existing audio filters; XMEML workflow and separation not established here. | Source-era interchange first; [Export documentation](https://www.palmier.io/docs/export) specifies PCM WAV 16/24/f32, stereo 48 kHz. XMEML text-overlay claims differ across current docs/changelog: mark that behavior Unknown until authoritative clarification or a real destination round trip. Test actual media output and authorized provider capabilities. |
| P2 | Remix/template authoring, richer media understanding, model/provider and external-agent workflows | Partial: bundled skills and BYOK providers, local histories and restricted read-only Codex bridge; many documented provider/product workflows absent or unknown. | Durable scope/history, explicit user authorization and provider capability tests; do not guess model IDs, proprietary endpoints or backend behavior. |
| Designed difference | Upstream centralized billing/team subscriptions/service administration | Different by design for this port's local/BYOK architecture until a separate product decision is made. | Equivalent editor behaviors do not require reproducing a proprietary commercial backend. |

## Implementation order and acceptance

1. Protect correctness and recoverability of the current editing workflow:
   atomic edits, previews aligned to source time, valid render graphs, save
   identity/recovery, and actual native CI.
2. Close practical public-source editor gaps in bounded, independently
   reviewable slices; useful foundational commands should not be presented as
   complete UI features.
3. Build shared prerequisite models (document/sequence/chat identities,
   multicam/time mapping, searchable media data, application-level history)
   before depending on them in a sidebar, synchronizer, template or agent tool.
4. Implement the post-freeze documented user-visible workflows independently.
   Separate local functionality from authorized hosted services; explicitly
   retain unknowns where documentation does not establish behavior.

For each slice, identify the exact upstream source/test or public documentation,
reproduce the gap, add failing regression coverage, implement the smallest
coherent behavior with actual Windows ownership, and run independent review plus
retest. Required gates include type/lint/build, relevant full tests, actual
media/IPC/native checks when applicable, and rendered UI validation when the
interface changes. Native platform differences must have a concrete contract.
No parity claim is promoted on the strength of an unmerged draft, matching
screenshot, or issue count alone.

Update this ledger on documented release changes and validated Windows behavior;
keep the machine-generated snapshot separate. Record remaining sub-slices rather
than treating a label or a tool name as proof of parity.
