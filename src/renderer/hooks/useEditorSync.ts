/**
 * useEditorSync — keeps the main-process controller mirrored to the renderer's
 * authoritative timeline controller, adopts agent/MCP edits pushed back from
 * main so they appear live in the UI, and carries the session's project file
 * path both ways so a reloaded window saves to the file it came from.
 *
 *   mount           -> pull the session's state first (project + file path) and
 *                      adopt it; push only when this window genuinely holds the
 *                      project
 *   renderer change -> push serialized project to main (debounced)
 *   main push       -> an `edit` tag is one undoable UI step; a `playhead` tag
 *                      is the cursor, adopted as a view update; a tagged path
 *                      moves the store onto the document that push belongs to
 *   sibling change  -> setProjectSilent + store refresh (no history, no push)
 *   path change     -> report the store's path to the session, so the session
 *                      still knows the file when this window reloads
 *
 * A tagged renderer-origin push uses the same IPC channel as the main push so
 * the preload bridge stays unchanged, but it is adopted through
 * setProjectSilent instead. StateMirror records the incoming snapshot after
 * the controller is replaced; because that replacement is silent, no
 * controller subscriber can schedule a renderer -> main echo. The sequence in
 * the tag lets concurrent windows converge on the main-process order.
 *
 * All of the ordering lives in `createEditorSync`, which takes its four
 * side-effecting collaborators (pull, push, listen, report) as arguments. The
 * hook is only the wiring, so the rules below are exercised without a DOM.
 */

import { useEffect } from 'react';
import { nanoid } from 'nanoid';
import { useTimelineStore } from '../store/timeline';
import { useProjectStore, type DroppedSyncConflict } from '../store/project';
import {
  hasHardMainHistoryFailure, markHardMainHistoryFailure,
  hardMainHistoryRecoveryNotice, noteHardMainHistoryRecoveryChange,
} from '../store/main-history-authority';
import { preserveHardMainHistoryRecovery } from '../lib/hard-history-recovery';
import { StateMirror } from '../../shared/editor/state-mirror';
import { asMirroredProject } from '../../shared/ui/detached-panels';
import { carriesAuthoredChange, sameProjectExceptPlayhead, type EditorController } from '../../shared/editor/controller';
import type { HistoryEntryOrigin, HistorySnapshotEntry } from '../../shared/editor/commands';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import type { Project } from '../../shared/types/project';
import { isTimecodeDocumentWitness, type TimecodeDocumentWitness } from '../../shared/editor/timecode-sync-ipc';

const PUSH_DEBOUNCE_MS = 300;

/**
 * One identity per controller, stable across mounts of it.
 *
 * A development StrictMode double-mount creates a second sync instance on the
 * SAME controller; minting a fresh identity there would look like a reload to
 * the session and disable cross-process undo. A real reload builds a new
 * controller, which is exactly when the identity must change - so the
 * controller object, not the mount, is what it is keyed by.
 */
const historyInstanceIds = new WeakMap<EditorController, string>();

function historyInstanceId(controller: EditorController): string {
  let id = historyInstanceIds.get(controller);
  if (!id) {
    id = nanoid();
    historyInstanceIds.set(controller, id);
  }
  return id;
}

interface RendererSyncMetadata {
  source: 'renderer';
  sequence: number;
  sessionFilePath?: string | null;
  sessionPathKnown?: boolean;
  documentEpoch?: number;
}

/**
 * A main-side push, carrying the kind its controller published.
 *
 * Forwarded rather than re-derived: the session's controller is the only party
 * that knows whether it published a command (the agent's `adoptProject`) or
 * only moved the cursor, and a snapshot comparison could not tell an agent
 * `set_playhead` from an agent call that changed nothing — two states the
 * undo contract treats differently.
 *
 * `filePath` is present only when the session's record of the file it holds has
 * not been announced to its windows yet — the agent's `open_project` /
 * `new_project` switching documents. The project itself cannot carry the path,
 * so without it the window's store keeps naming the file the agent replaced.
 */
interface MainSyncMetadata {
  source: 'main';
  kind: 'edit' | 'playhead';
  /**
   * The main history entry this `edit` carries. The adopted step is tagged
   * with it, so a UI undo of that step can be delegated back to main instead
   * of reversing the snapshot here.
   */
  mainEntryId?: number;
  /**
   * Every main entry a collapsed burst published, oldest first, when this
   * edit stands for a grouped turn. mainEntryId then names the top one.
   */
  mainEntryIds?: number[];
  /**
   * The main entry an undo moved to redo when that undo emptied main's undo
   * stack, so there is no destination entry to name in mainEntryId. The
   * receiver settles exactly that shadow step to its redo stack instead of
   * adopting the restored snapshot as a new local step over it.
   */
  mainUndoneEntryId?: number;
  /**
   * Present only on the one broadcast that materializes a closed window's
   * branch as a synthetic main step. An ordinary tagged echo keeps the
   * snapshot dedupe; this identity must register even when the payload was
   * already confirmed here as a sibling snapshot.
   */
  transferredBranch?: boolean;
  filePath?: string | null;
  /** The actual path paired with this snapshot, separate from the one-time announcement. */
  sessionFilePath?: string | null;
  sessionPathKnown?: boolean;
  /**
   * The session's document epoch: how many main-initiated document switches
   * (the agent's new_project / open_project) main has drawn against this
   * session. Present on every main broadcast once the first switch has been
   * drawn, absent before it. A value newer than the one this window last
   * applied is a document switch: the window clears its history and adopts
   * the snapshot entry-free, instead of stacking a replacement document on
   * top of the old document's undo entries. The same value again is an
   * ordinary edit on the current document and changes nothing here.
   */
  documentEpoch?: number;
  /**
   * The session sequence this broadcast drew from main's one counter. The
   * same counter renderer broadcasts and the undo/redo reply watermark draw
   * from, so a held push at or below the watermark predates the settled step
   * and one above it followed it.
   */
  sequence?: number;
}

interface GuardedAuthoredRetry {
  json: string;
  epoch: number;
  historyRevision: number;
  unhistoryedWrites: number;
  name: string;
  path: string | null;
}
// A settled, refused author witness may cross a hook remount of this SAME
// live controller. It is a one-shot handoff, never a durable recovery record.
const remountGuardedAuthorRetries = new WeakMap<EditorController, GuardedAuthoredRetry>();

interface PendingLocalSync {
  /** Filled when the debounce timer captures the current serialized state. */
  json: string | null;
  /** True only when every notification in this unsent batch is a cursor move. */
  cursorOnly?: boolean;
  cursorStore?: { name: string; path: string | null; epoch: number };
  /** A possible author notification or proven retry. The guarded send must also prove it. */
  authored?: true;
  guardedRetry?: GuardedAuthoredRetry;
}

function isRendererSyncMetadata(value: unknown): value is RendererSyncMetadata {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { source?: unknown; sequence?: unknown };
  return candidate.source === 'renderer'
    && typeof candidate.sequence === 'number'
    && Number.isSafeInteger(candidate.sequence)
    && candidate.sequence >= 0;
}

function isMainSyncMetadata(value: unknown): value is MainSyncMetadata {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as {
    source?: unknown;
    kind?: unknown;
    mainEntryId?: unknown;
    mainEntryIds?: unknown;
    mainUndoneEntryId?: unknown;
    filePath?: unknown;
    sequence?: unknown;
  };
  // A filePath that is neither a path nor absent is not a tag this window can
  // act on, so the whole tag is refused and the push falls back to the
  // conservative untagged default rather than adopting half of it.
  if (candidate.filePath !== undefined
    && candidate.filePath !== null
    && typeof candidate.filePath !== 'string') {
    return false;
  }
  // Same rule for the entry id: a tag naming an entry this window cannot
  // identify is refused whole, never adopted as a step with a broken origin.
  if (candidate.mainEntryId !== undefined
    && (typeof candidate.mainEntryId !== 'number'
      || !Number.isSafeInteger(candidate.mainEntryId)
      || candidate.mainEntryId < 1)) {
    return false;
  }
  if (candidate.mainUndoneEntryId !== undefined
    && (typeof candidate.mainUndoneEntryId !== 'number'
      || !Number.isSafeInteger(candidate.mainUndoneEntryId)
      || candidate.mainUndoneEntryId < 1)) {
    return false;
  }
  // Same whole-tag rule for a grouped turn: a group that cannot be enumerated
  // as at least two distinct safe ids is not a tag this window can adopt as a
  // delegable step, so the push falls back to the untagged default whole.
  if (candidate.mainEntryIds !== undefined) {
    const group = candidate.mainEntryIds;
    if (!Array.isArray(group)
      || group.length < 2
      || !group.every((id) => typeof id === 'number'
        && Number.isSafeInteger(id)
        && id >= 1)
      || new Set(group).size !== group.length) {
      return false;
    }
  }
  // The sequence is different: an invalid one is treated as absent (see
  // `mainPushSequence`), never as a reason to refuse the whole tag. Refusing
  // it would downgrade a tagged edit to the untagged default over a field this
  // window can simply do without, while the kind and entry id are still sound.
  return candidate.source === 'main'
    && (candidate.kind === 'edit' || candidate.kind === 'playhead');
}

/**
 * The sequence a main push carries, or undefined when it carries none this
 * window can act on: untagged pushes, and tags whose sequence is not a safe
 * non-negative integer, are seq-absent and keep the legacy behaviour.
 */
function mainPushSequence(metadata: unknown): number | undefined {
  if (!isMainSyncMetadata(metadata)) return undefined;
  const sequence = metadata.sequence;
  return typeof sequence === 'number'
    && Number.isSafeInteger(sequence)
    && sequence >= 0
    ? sequence
    : undefined;
}

/**
 * The document epoch a main push carries, or undefined when it carries none
 * this window can act on. Narrowed exactly like the sequence: an invalid
 * value is treated as absent (today's behaviour — no switch is inferred),
 * never as a reason to refuse the whole tag.
 */
function mainPushDocumentEpoch(metadata: unknown): number | undefined {
  if (!isMainSyncMetadata(metadata)) return undefined;
  const documentEpoch = metadata.documentEpoch;
  return typeof documentEpoch === 'number'
    && Number.isSafeInteger(documentEpoch)
    && documentEpoch >= 0
    ? documentEpoch
    : undefined;
}

/**
 * The main-history origin a push's adopted step should carry, or undefined
 * when the push names none.
 *
 * Only an `edit` can: a playhead push published no command, and an untagged
 * push is adopted as the conservative undoable default it always was, with no
 * entry to delegate to.
 */
function mainOriginOf(metadata: unknown): HistoryEntryOrigin | undefined {
  if (!isMainSyncMetadata(metadata)) return undefined;
  if (metadata.kind !== 'edit') return undefined;
  if (metadata.mainEntryIds && metadata.mainEntryIds.length >= 2) {
    return {
      origin: 'main',
      mainEntryId: metadata.mainEntryIds[metadata.mainEntryIds.length - 1],
      mainEntryIds: [...metadata.mainEntryIds],
    };
  }
  if (metadata.mainEntryId === undefined) return undefined;
  return { origin: 'main', mainEntryId: metadata.mainEntryId };
}

/**
 * What `editor:undo` / `editor:redo` answer: a controller boolean, its
 * project, the session sequence main had reached when it applied the step,
 * the session's held file path when its record has one, and a refusal reason.
 */
interface MainHistoryReply {
  success?: unknown;
  data?: unknown;
  sequence?: unknown;
  filePath?: unknown;
  /** The main entry a successful redo replayed, when the handler names it. */
  entryId?: unknown;
  error?: unknown;
}

function asMainHistoryReply(value: unknown): MainHistoryReply {
  return typeof value === 'object' && value !== null ? value as MainHistoryReply : {};
}

/**
 * The held file path a successful reply carries, or undefined when it carries
 * none this window can act on. Null is a real answer — the session holds a
 * document with no file — so only an absent or unusable value is undefined,
 * and only undefined leaves the window's own path untouched.
 */
function mainHistoryReplyFilePath(reply: MainHistoryReply): string | null | undefined {
  if (reply.filePath === null) return null;
  return typeof reply.filePath === 'string' && reply.filePath.length > 0
    ? reply.filePath
    : undefined;
}

/**
 * Point this window's store at the document the session just switched to.
 *
 * The store owns the path and the name together — `save` stamps the name into
 * the file it writes — so a switch moves both, and it moves both here rather
 * than in the adoption of the project, because the project arrives first. A
 * null path is a switch to a document that owns no file, which is what the
 * agent's `new_project` makes and what the store's own report then confirms.
 *
 * Only a window holding a project of its own follows the session: a window that
 * has none is between a reload and the pull that fills it in, and it pulls the
 * record itself. Nothing is lost by waiting, and a window that unlinked the
 * session's document on its way through would take the record with it.
 */
function adoptSessionDocument(
  project: unknown,
  filePath: string | null,
  confirmApplied: (filePath: string | null) => void,
): void {
  const store = useProjectStore.getState();
  if (!store.isLoaded) return;
  const name = (project as Project).name || 'Untitled Project';
  if (store.filePath === filePath && store.name === name) {
    // Already on this document, so the store does not change and its own
    // report never fires. This push is still the window APPLYING the path, and
    // applying it is what spends the announcement — otherwise a path this window
    // already holds rides every later push for the life of the session.
    confirmApplied(filePath);
    return;
  }
  useProjectStore.setState({ name, filePath });
}

function rendererSyncSequenceFromResponse(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as { sequence?: unknown };
  return typeof candidate.sequence === 'number'
    && Number.isSafeInteger(candidate.sequence)
    && candidate.sequence >= 0
    ? candidate.sequence
    : null;
}

function rendererSyncWasRejected(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as { success?: unknown }).success === false;
}

/** Main history identity, captured with the same authoritative state reply. */
interface MainHistoryWitness {
  undo: number[];
  redo: number[];
}

function narrowMainHistory(value: unknown): MainHistoryWitness | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { undo, redo } = value as { undo?: unknown; redo?: unknown };
  const ids = (v: unknown): v is number[] => Array.isArray(v) && v.length <= 1000
    && Array.from(v).every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0);
  if (!ids(undo) || !ids(redo)) return undefined;
  const all = [...undo, ...redo];
  if (all.length > 1000 || new Set(all).size !== all.length) return undefined;
  return { undo: [...undo], redo: [...redo] };
}

/** What one pull of the session yields: the project, and the file holding it. */
export interface SessionProjectState {
  mainHistory?: MainHistoryWitness;
  /** The session's authoritative project, or null when main has none. */
  project: Project | null;
  /** The .vproj it came from, or null when the session holds no file. */
  filePath: string | null;
  /**
   * The session's document epoch at pull time, when main reported a usable
   * one. A window seeding from the pull adopts this as the epoch it has
   * already seen, so the next ordinary push of the same document is not
   * mistaken for a switch.
   */
  documentEpoch?: number;
  sequence?: number;
  sessionPathKnown?: boolean;
}

/** Narrow the session-state reply the same way the detached windows do (#286). */
async function pullSessionState(): Promise<SessionProjectState> {
  const response: unknown = await window.palmier.editor.getState();
  const envelope = (typeof response === 'object' && response !== null)
    ? response as { filePath?: unknown; documentEpoch?: unknown; sequence?: unknown; sessionPathKnown?: unknown; mainHistory?: unknown }
    : {};
  const documentEpoch = envelope.documentEpoch;
  const sequence = envelope.sequence;
  const mainHistory = narrowMainHistory(envelope.mainHistory);
  const explicitPath = envelope.sessionPathKnown !== false
    && (envelope.filePath === null || (typeof envelope.filePath === 'string' && envelope.filePath.length > 0));
  return {
    project: asMirroredProject(response),
    ...(mainHistory ? { mainHistory } : {}),
    sessionPathKnown: envelope.sessionPathKnown === true && explicitPath,
    filePath: typeof envelope.filePath === 'string' ? envelope.filePath : null,
    ...(typeof documentEpoch === 'number'
      && Number.isSafeInteger(documentEpoch)
      && documentEpoch >= 0
      ? { documentEpoch }
      : {}),
    ...(explicitPath && typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0
      ? { sequence } : {}),
  };
}

export interface EditorSyncOptions {
  controller: EditorController;
  /** Pull the session's project and the file it is held in. */
  pullSessionState: () => Promise<SessionProjectState>;
  /**
   * Send one serialized snapshot to main and resolve its reply.
   *
   * The window's own path rides with it. The project document cannot carry its
   * own path, and the store only REPORTS a path when that path changes, so a push
   * is the one moment main learns which file the project it is being handed lives
   * in. Without it, a window whose snapshot won the session back from an agent
   * switch left main naming the agent's file over the window's project.
   *
   * `history` rides with it for the same reason: the push is the write the
   * session has to account for, and a registration that arrived separately
   * could be ordered before or after it. Sending them as one message makes
   * "this project came from these stacks" atomic.
   */
  pushSnapshot: (
    payload: string,
    filePath: string | null,
    history: HistoryRegistration,
  ) => Promise<unknown>;
  /**
   * Report the window's history alone, for steps that change the stacks but
   * no project: settling a delegated undo, for one. Absent where no session is
   * reachable, exactly like `requestMainHistory`.
   */
  reportHistory?: (registration: HistoryRegistration) => Promise<unknown>;
  /** Listen for main -> renderer pushes; returns an unsubscribe. */
  onApply: (listener: (payload: unknown, metadata?: unknown) => void) => () => void;
  /** Report the renderer's project path to the session that owns the window. */
  reportSessionPath: (filePath: string | null) => Promise<unknown>;
  /**
   * Ask the session's main-process history to undo/redo one entry.
   *
   * Present only where a session is reachable. Without it an adopted AI step
   * is undone on this window's local stack, exactly as before delegation.
   */
  requestMainHistory?: (
    direction: 'undo' | 'redo',
    mainEntryId?: number,
  ) => Promise<unknown>;
}

export interface EditorSync {
  /** Stop pushing, listening, and drain nothing further. */
  dispose: () => void;
  /**
   * Push the armed local snapshot now instead of waiting out the debounce,
   * then keep going until main holds the current snapshot: an edit made
   * while the flush waits is sent too, and an earlier refused send is
   * retried rather than left for the next edit. Resolves when main has
   * acknowledged it, or when there is nothing to send. Rejects when main
   * refuses the snapshot and its retry: a refused send is not an
   * acknowledgement, so the caller must not dispatch against the stale
   * mirror. The snapshot stays eligible for the next edit or flush.
   * Playhead-only drift after an accepted send is not a refusal: the
   * barrier resolves once main holds the current editorial snapshot.
   * Callers dispatching work that main resolves against its mirror (the
   * Index Transcribe track index, PR #185) must flush first, or main
   * silently resolves against the pre-edit timeline. A staged drag frame is
   * never sent: the gesture's closing commit re-arms the push instead.
   */
  flushPending: () => Promise<void>;
  flushForTimecode: () => Promise<TimecodeDocumentWitness>;
  /**
   * Settles when the mount-time seed and its first push have finished. The
   * hook does not need this; it exists so a caller can await one mount instead
   * of racing the initial pull.
   */
  ready: Promise<void>;
}

/**
 * The renderer half of one window's session mirror.
 *
 * Mounting, editing, and adopting all happen here so the four rules that keep
 * work from being lost are stated once:
 *
 *  1. Pull before pushing (reload). A reload re-evaluates the bundle, so the
 *     store is rebuilt around a fresh empty controller while the session in
 *     main still holds the user's project. An unconditional mount-time push
 *     replaced it with the empty default, reset the preview compositor to it,
 *     and told every sibling window to adopt it — and the pre-reload recovery
 *     snapshot `useAutosave` had written for a still-live session was then
 *     overwritten with the same empty project on the first edit. So a window
 *     that has not loaded a project of its own adopts the session's state and
 *     pushes nothing.
 *
 *  2. Never replace the controller under a pending commit. `pendingLocal` is
 *     set from the moment a mutation arms the debounce, so an inbound main
 *     push that lands inside that window would swap the controller out from
 *     under the edit about to be committed; the timer would then serialize the
 *     adopted state and push that instead, losing the edit from the window and
 *     from the session. Tagged sibling pushes are held for the same reason and
 *     drained by main's acceptance sequence.
 *
 *     A main push inside that window is therefore HELD, not adopted and not
 *     yet refused. When the local write settles, main's acknowledgement is
 *     the watermark that orders the two: a held push sequenced AFTER that
 *     acknowledgement was broadcast from a project that already includes the
 *     local edit, so it applies through the ordinary path; one at or below
 *     it predates the accepted write and is superseded by it, and a
 *     seq-absent push cannot be ordered against the write at all, so the
 *     last two are refused at drain — through the same recording the old
 *     immediate drop used, because an agent edit lost this way is invisible
 *     from the agent transcript, which still reads as a success. See
 *     `reportDroppedSync` at the drop site, and `DroppedSyncNotice` — mounted at
 *     App level, because a notice inside a panel the user has hidden, detached,
 *     or left on another tab is not a notice — for what the user is shown.
 *
 *  3. Only an EDIT is unsaved work. The playhead is the cursor, and it still
 *     travels — the compositor composites the pushed frame and sibling windows
 *     follow it — but neither a local move, a sibling's move, nor the agent's
 *     `set_playhead` may mark the project dirty or take an undo entry. Marking
 *     it made pressing Play on a saved project arm the autosave, and the
 *     snapshot that wrote then arrived on the next launch as an "Unsaved work
 *     found" prompt for a project nobody had edited. Which of the three it is
 *     comes from the tag main forwards, not from comparing snapshots: main's
 *     controller is the only party that knows it published a command.
 *
 *  4. The session remembers the file, and the window takes it back. The project
 *     document does not carry its own path, so a reloaded window that adopted
 *     the session's work could not name the file to save it over. Main keeps
 *     one path per session, fed by the file operations it performs itself and
 *     by this window's report of its own store, and the pull that restores the
 *     work restores the path with it.
 */
export function createEditorSync(options: EditorSyncOptions): EditorSync {
  const { controller, pushSnapshot, onApply } = options;
  let disposed = false;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  // When true, the next controller change came from adopting a main push and
  // must NOT be re-synced back to main.
  let adopting = false;
  // When true, this window is adopting a delegated reply's file path locally
  // only: the store change that adoption makes must not be reported back to
  // main as this window's own path (see adoptReplyFilePath).
  let adoptingReplyPath = false;
  // The highest renderer-origin snapshot order this window has accepted,
  // either from a sibling event or from the sync acknowledgement.
  let rendererSequence = 0;
  /**
   * The newest main document epoch this window has applied (or seeded from
   * the session pull at mount). A main push carrying a NEWER epoch is a
   * document switch made in main: this window's history describes the
   * replaced document, so it is cleared and the snapshot adopted
   * entry-free — mirroring a renderer-initiated loadProject, whose
   * cleared-history report then drops main's history for the old document
   * too, so undoing the switch itself dies on both sides by design. The
   * same epoch again is an ordinary edit on the current document, which is
   * what makes a replayed switch signal idempotent: it must not re-clear
   * history this window has since written on the new document.
   */
  let lastSeenDocumentEpoch = 0;
  // A local snapshot that has not yet been accepted by main. Incoming snapshots
  // are held behind it so a slow IPC response cannot make this window apply an
  // older state over the edit it is already sending.
  let pendingLocal: PendingLocalSync | null = null;
  // An incompatible witnessed main-history branch with local commands
  // cannot be trimmed or safely reasserted. Require a reload/verification,
  // not a new purportedly authored retry against that broken identity.
  const historyAuthorityFailed = () => hasHardMainHistoryFailure(controller);
  if (historyAuthorityFailed() && useTimelineStore.getState().controller === controller) {
    useProjectStore.setState({ sessionIdentityUnverified: true });
  }
  let settlingWitnessHistory = false;
  let guardedAuthoredRetry = remountGuardedAuthorRetries.get(controller) ?? null;
  remountGuardedAuthorRetries.delete(controller);
  type AuthorCounters = Pick<GuardedAuthoredRetry, 'epoch' | 'historyRevision' | 'unhistoryedWrites'>;
  const authorCounters = (): AuthorCounters => ({
    epoch: controller.getHistoryEpoch(), historyRevision: controller.getHistoryRevision(),
    unhistoryedWrites: controller.getUnhistoryedWrites(),
  });
  // On this cursor-yield path the guard is first armed with no outstanding
  // authored local changes. Consume a fresh counter transition at actual
  // transport dispatch, so a view-only notification cannot later retry it.
  let guardedAuthorBaseline: AuthorCounters | null = useProjectStore.getState().sessionIdentityUnverified
    ? authorCounters() : null;
  function armCursorIdentityGuard(): void {
    guardedAuthorBaseline ??= authorCounters();
    useProjectStore.setState({ sessionIdentityUnverified: true });
  }
  function guardedMayAuthor(pending: PendingLocalSync): boolean {
    if (historyAuthorityFailed()) return false;
    if (!useProjectStore.getState().sessionIdentityUnverified) return true;
    if (pending.authored !== true || guardedAuthorBaseline === null) return false;
    const retry = pending.guardedRetry ?? guardedAuthoredRetry;
    if (retry && retry === guardedAuthoredRetry && guardedAuthorCurrent(retry)) return true;
    const now = authorCounters(), before = guardedAuthorBaseline;
    return now.epoch !== before.epoch || now.historyRevision !== before.historyRevision
      || now.unhistoryedWrites !== before.unhistoryedWrites;
  }
  function guardedAuthorCurrent(witness: GuardedAuthoredRetry): boolean {
    const store = useProjectStore.getState();
    if (disposed || useTimelineStore.getState().controller !== controller
      || witness.epoch !== controller.getHistoryEpoch()
      || witness.historyRevision !== controller.getHistoryRevision()
      || witness.unhistoryedWrites !== controller.getUnhistoryedWrites()
      || witness.name !== store.name || witness.path !== store.filePath) return false;
    try {
      return !carriesAuthoredChange(JSON.parse(witness.json) as Project, controller.getProject());
    } catch { return false; }
  }
  if (guardedAuthoredRetry && (!useProjectStore.getState().sessionIdentityUnverified
    || historyAuthorityFailed() || !guardedAuthorCurrent(guardedAuthoredRetry))) {
    guardedAuthoredRetry = null;
  }
  /**
   * Local transmissions sent to main whose acknowledgement has not been
   * processed yet, tracked separately from pendingLocal. The two diverge
   * when an undo restores the exact snapshot main already confirmed: the
   * debounce then finds nothing to send and clears pendingLocal, while the
   * snapshot sent just before the undo is still in flight and its
   * acknowledgement sequence not yet known here. Held pushes must not drain
   * against the stale watermark in that window (see
   * reconcileLatestLocalSnapshot, which runs when this reaches zero).
   */
  let outstandingTransmissions = 0;
  /**
   * Set only while drainQueuedMainPushes applies a held push whose content
   * a higher-sequence sibling snapshot retains: the entry is published (the
   * sibling's silent adopt would otherwise lose it) but its filePath
   * announcement is not adopted, because the sibling snapshot — which
   * carries no path — is the surviving content and the window's existing
   * path belongs to it.
   */
  let suppressHeldMainFilePath = false;
  /**
   * The epoch in which a local transmission failed and its snapshot is
   * still unsent (main never confirmed it). While set for the current
   * epoch, inbound pushes are held at ingress like a pending write: applying
   * one would replace the project holding the unsent edit and lose it
   * silently. Cleared when a settle leaves main holding the current
   * snapshot; a held push then drains in sequence order on the retry.
   */
  let unsentLocalEpoch: number | undefined;
  /**
   * Canonical snapshot of a delegated reply adopted while a local
   * transmission was still outstanding. That transmission's late ack
   * overwrites the reply's confirmed snapshot in StateMirror, which would
   * make reconcile push the reply state over a held main edit broadcast
   * after the reply. Remembered so reconcile can release the held queue
   * first when the current state is still exactly this reply.
   */
  let delegatedReplySnapshot: { canonical: string; epoch: number } | undefined;
  /**
   * Transmissions are serialized on this chain: a newer snapshot is not sent
   * until the previous acknowledgement has been processed. Main accepts and
   * broadcasts a write before its reply returns here, so two concurrent
   * sends can be acknowledged out of acceptance order — the older reply
   * would then overwrite the newer confirmed snapshot in StateMirror, and a
   * later reconcile would resend the newer state as a fresh write over
   * whatever main accepted in between.
   */
  let transmissionChain: Promise<void> = Promise.resolve();
  const queuedRendererSyncs = new Map<number, { project: unknown; incoming: string; metadata: RendererSyncMetadata }>();
  /**
   * Main pushes held while a local write is outstanding, in arrival order —
   * the main-source counterpart of queuedRendererSyncs, and the mirror of
   * queuedInboundPushes below. Nothing is applied from it mid-flight: the
   * debounce serializes at fire time, so adopting one now would lose the
   * local edit exactly as rule 2 above describes. Drained when the pending
   * write settles, where the acknowledgement sequence orders each held
   * push against the local write (see drainQueuedMainPushes).
   */
  const queuedMainPushes: Array<{
    project: unknown;
    incoming: string;
    metadata?: unknown;
    /** History epoch at queue time; a held push from a replaced document must not be reported (or applied) in the new one. */
    epoch: number;
  }> = [];
  const mirror = new StateMirror();
  // Record the author counters belonging to the accepted snapshot or a
  // quiescent, exact-byte local settlement of that same snapshot. Unlike
  // notification kind, these distinguish a real undo/redo or a transaction's
  // eventual commit from review marks or scope navigation.
  let confirmedAuthorCounters: AuthorCounters | null = null;
  function noteConfirmedAuthorship(): void {
    // Called only at an accepted main/sibling adoption, its known history
    // settlement, or a quiescent exact-match local settle. A concurrently
    // outstanding author cannot be credited by it.
    confirmedAuthorCounters = mirror.lastConfirmed() === null
      || pendingLocal?.authored === true || outstandingTransmissions > 0
      ? null : authorCounters();
  }
  function confirmMirror(json: string): void {
    mirror.markConfirmed(json);
    noteConfirmedAuthorship();
  }

  // Splitting/folding a delegated main group rewrites its local representation
  // without changing any authored project bytes. Carry the counter baseline
  // through that synchronous rewrite ONLY if it was current beforehand.
  // An intervening genuine local author remains unconfirmed.
  function rewriteConfirmedMainGroup<T>(rewrite: () => T): T {
    const before = authorCounters(), confirmed = confirmedAuthorCounters;
    const result = rewrite();
    const after = authorCounters();
    if (confirmed && confirmed.epoch === before.epoch
      && confirmed.historyRevision === before.historyRevision
      && confirmed.unhistoryedWrites === before.unhistoryedWrites
      && after.epoch === before.epoch
      && after.historyRevision === before.historyRevision + 1
      && after.unhistoryedWrites === before.unhistoryedWrites) {
      confirmedAuthorCounters = after;
    }
    return result;
  }
  // The main-history step this window is delegating right now, if any. While
  // set, inbound main pushes are held: they would otherwise publish a second
  // entry on top of the one the delegation is about to settle, and the reply
  // would then describe a project older than what the push already adopted.
  let delegating: { direction: 'undo' | 'redo'; mainEntryId: number | null } | null = null;
  /** A second UI undo/redo pressed during the round trip, replayed after it. */
  let pendingHistoryAction: 'undo' | 'redo' | null = null;
  /**
   * Inbound pushes held while a delegation is in flight, in arrival order.
   * Both kinds: a main push would publish over the step the reply settles, and
   * a sibling push would be replaced by the reply's older snapshot.
   */
  const queuedInboundPushes: Array<{ project: unknown; incoming: string; metadata?: unknown }> = [];
  /**
   * A synthetic transfer identity that arrived as an echo while a local
   * write was outstanding, retained until that write settles (see the echo
   * branch in applyMainPush). The revision is the history revision at
   * retention: any transition since means the identity can no longer be
   * placed exactly where it belongs, and it is dropped rather than
   * misregistered.
   */
  let retainedTransferredEcho: {
    origin: HistoryEntryOrigin;
    project: unknown;
    revision: number;
  } | null = null;
  const instanceId = historyInstanceId(controller);
  let lastReportedRevision = -1;
  let lastReportedEpoch = -1;
  let lastReportedSignature = '';
  let historyReportInFlight: Promise<boolean> | null = null;
  // Timecode waits for all older reports before sending a strict fresh one.
  // Ordinary report scheduling/deduplication remains unchanged.
  const timecodeHistoryReports = new Set<Promise<boolean>>();
  function trackTimecodeHistoryReport(delivery: Promise<boolean>): Promise<boolean> {
    timecodeHistoryReports.add(delivery);
    const remove = () => { timecodeHistoryReports.delete(delivery); };
    void delivery.then(remove, remove);
    return delivery;
  }


  /** This window's history as identity; what the session ledger orders. */
  function historyRegistration(): HistoryRegistration {
    return {
      instanceId,
      epoch: controller.getHistoryEpoch(),
      undo: controller.getHistorySnapshot(),
      redo: controller.getHistoryRedoSnapshot(),
      unhistoryedWrites: controller.getUnhistoryedWrites(),
    };
  }

  /**
   * Tell the session what this window's stacks hold, if they changed.
   *
   * Reported on every history transition - publish, local undo/redo, adoption,
   * settlement, clear - because the ledger's answer is only as fresh as the
   * last report. Deduped by revision and epoch so a playhead notification (the
   * common case) costs nothing.
   */
  /**
   * Report now and await the delivery: a grouped delegation must know the
   * session ledger holds the singles before its first delegated call, and
   * after each settle before the next. Ordinary transitions keep the
   * fire-and-forget wrapper below.
   */
  function reportHistoryNow(): Promise<boolean> {
    // Publish the final verified stacks once, not an intermediate replay
    // or an incompatible authored branch.
    if (historyAuthorityFailed() || settlingWitnessHistory) return Promise.resolve(false);
    const report = options.reportHistory;
    if (disposed || !report) return Promise.resolve(true);
    const revision = controller.getHistoryRevision();
    const epoch = controller.getHistoryEpoch();
    if (revision === lastReportedRevision && epoch === lastReportedEpoch) {
      return historyReportInFlight ?? Promise.resolve(true);
    }
    const registration = historyRegistration();
    const signature = JSON.stringify(registration);
    if (signature === lastReportedSignature) {
      return historyReportInFlight ?? Promise.resolve(true);
    }
    const previous = {
      revision: lastReportedRevision,
      epoch: lastReportedEpoch,
      signature: lastReportedSignature,
    };
    lastReportedRevision = revision;
    lastReportedEpoch = epoch;
    lastReportedSignature = signature;
    historyReportInFlight = (async (): Promise<boolean> => {
      try {
        const response: unknown = await report(registration);
        if (typeof response === 'object' && response !== null
          && (response as { success?: unknown }).success === false) {
          throw new Error('The main process rejected the history report.');
        }
        return true;
      } catch (error) {
        console.warn(
          '[useEditorSync] Could not report this window\'s history to the main process; '
          + 'cross-process undo order may be stale until the next report.',
          error,
        );
        // Roll the attempt markers back: this registration was never
        // delivered, so the next report must resend it instead of deduping
        // it away as though main already held it.
        if (lastReportedRevision === revision && lastReportedEpoch === epoch
          && lastReportedSignature === signature) {
          lastReportedRevision = previous.revision;
          lastReportedEpoch = previous.epoch;
          lastReportedSignature = previous.signature;
        }
        return false;
      }
    })();
    return trackTimecodeHistoryReport(historyReportInFlight);
  }

  /**
   * Report until main accepts it (bounded immediate retries; a failure
   * rolls the dedup markers back, so each retry really resends). Returns
   * whether the session ledger now holds this window's stacks. A grouped
   * delegation must not issue a member undo until this is true, both for
   * the initial split report and between settled members.
   */
  async function reportHistoryWithRetry(): Promise<boolean> {
    if (await reportHistoryNow()) return true;
    if (await reportHistoryNow()) return true;
    return reportHistoryNow();
  }
  function reportHistory(): void {
    void reportHistoryNow();
  }

  function applyRendererSync(
    sequence: number,
    project: unknown,
    incoming: string,
  ): void {
    if (historyAuthorityFailed()) return;
    if (sequence <= rendererSequence || mirror.isEcho(incoming)) {
      rendererSequence = Math.max(rendererSequence, sequence);
      return;
    }
    // setProjectSilent preserves the receiving controller's history and does
    // not notify its subscribers. Refresh the Zustand mirror explicitly
    // because the silent controller update is invisible to that store's
    // subscription. A snapshot that differs from ours in nothing but the
    // playhead is the sibling's cursor, adopted without claiming unsaved work.
    adoptRendererState(
      project,
      !sameProjectExceptPlayhead(controller.getProject(), project as Project),
    );
    confirmMirror(incoming);
    rendererSequence = sequence;
  }

  function drainQueuedRendererSyncs(): void {
    // A newer local snapshot is still authoritative until main acknowledges
    // it. Once it does, the sequence numbers decide which queued peer state
    // (if any) came after the local write. An older transmission still in
    // flight means the acknowledgement watermark is not yet known, so the
    // sequence comparison below would be made against a stale gate.
    if (pendingLocal || outstandingTransmissions > 0) return;
    const queued = [...queuedRendererSyncs.entries()]
      .sort(([left], [right]) => left - right);
    queuedRendererSyncs.clear();
    for (const [sequence, update] of queued) {
      applyRendererSync(sequence, update.project, update.incoming);
    }
  }

  /** Whether either stack already shadows this main entry (a group member counts). */
  function mainEntryShadowed(origin: HistoryEntryOrigin): boolean {
    return [
      ...controller.getHistorySnapshot(),
      ...controller.getHistoryRedoSnapshot(),
    ].some((entry) => entry.kind === 'main'
      && (entry.mainEntryId === origin.mainEntryId
        || entry.mainEntryIds?.includes(origin.mainEntryId)));
  }

  /**
   * Register a retained synthetic transfer identity once the local write it
   * arrived behind has settled, preserving the latest local project. Called
   * at the head of the main-push drain, before any held push applies, so
   * the identity lands below every step that followed it. Registration is
   * refused (and the retention either kept for a later drain or dropped)
   * when the stacks have moved since retention - a newer adopted step, a
   * settle, a clear - or when an authored local entry is on top, below
   * which the synthetic belongs and no insert exists; leaving it
   * unregistered keeps main's refusal safe where registering it on top
   * would invert the undo order.
   */
  function reconcileRetainedTransferredEcho(): void {
    if (!retainedTransferredEcho || delegating) return;
    if (pendingLocal || outstandingTransmissions > 0 || hasUnsentLocalEdit()) return;
    const retained = retainedTransferredEcho;
    if (controller.getHistoryRevision() !== retained.revision) {
      retainedTransferredEcho = null;
      return;
    }
    if (mainEntryShadowed(retained.origin)) {
      retainedTransferredEcho = null;
      return;
    }
    if (controller.getHistorySnapshot().at(-1)?.kind === 'local') return;
    retainedTransferredEcho = null;
    adopting = true;
    try {
      controller.registerAdoptedMainEntry(retained.project as never, retained.origin);
    } finally {
      adopting = false;
    }
    useTimelineStore.getState().syncFromController();
  }

  /**
   * Settle the main pushes held behind a local write now that it has settled.
   *
   * The acknowledgement advanced rendererSequence to the session sequence
   * main assigned the local write, and that value — captured here, before
   * any held push advances the gate again — is the watermark ordering the
   * held pushes against the write:
   *
   *   sequence >  watermark: broadcast after main accepted the local write,
   *     so its project builds on the local edit. Apply it through the
   *     ordinary path, whose own gate re-check drops it silently if an
   *     earlier held push in this drain already advanced past it (a newer
   *     full snapshot supersedes it; nothing was lost).
   *   sequence <= watermark: broadcast before main accepted the local
   *     write. Main now holds the local snapshot instead, so adopting the
   *     held payload would restore the pre-write project over the user's
   *     edit. Superseded by the local write: refused, and reported through
   *     reportDroppedSync exactly as the former immediate drop reported it.
   *   seq-absent: no ordering against the acknowledgement is possible.
   *     Every current main broadcast carries a sequence (#131 draws one in
   *     the push timer), so this is only a legacy untagged push or a tag
   *     whose sequence is unusable — it cannot be told newer from older.
   *     The conservative legacy answer is kept: refused and reported at
   *     drain, deferred from arrival rather than changed.
   *
   * A refused push's filePath tag is refused with its payload, exactly as
   * the pre-queue drop refused it. An announcement is spent by APPLICATION,
   * so refusing leaves it pending in main for the next broadcast to carry
   * (see session-project-path.ts), while adopting the path alone here
   * would pair the surviving local project with the superseded push's
   * file — the pairing the announcement contract exists to prevent.
   *
   * Drained BEFORE the queued sibling syncs at every settle site: both
   * draw from the one session counter, so applying a held main push first
   * lets applyRendererSync gate a sibling snapshot at or below its
   * sequence as stale instead of applying it and then being overwritten.
   * While a delegation is in flight this leaves the queue untouched — the
   * delegation drain replays its own held pushes through applyInbound,
   * which queues any that land behind a still-pending write here exactly
   * once, and calls this again once it has settled its step.
   *
   * Two guards keep the drain inside the document and the session order it
   * was queued under:
   *
   *   Epoch. Each held push is stamped with the history epoch at queue time.
   *   A document switch (createNew, loadProject) clears the history — and
   *   the dropped-sync record with it — so a held push from the replaced
   *   document is dropped silently here: neither applied (it belongs to a
   *   project this window no longer holds) nor reported (the refusal is not
   *   this document's loss to announce). Same-epoch refusals report exactly
   *   as before.
   *
   * Outstanding transmissions. While an older local snapshot is still in
   * flight awaiting its acknowledgement, rendererSequence does not yet
   * include that snapshot's sequence, so the watermark comparison above
   * would be made against a stale gate — an agent push broadcast from the
   * in-flight snapshot would look newer than the local write and be applied
   * over the state its sender had already moved past (undoing an undo, for
   * one). The drain therefore waits until outstandingTransmissions reaches
   * zero; reconcileLatestLocalSnapshot then pushes the latest local state
   * first and only releases this queue once that settles.
   *
   * Cross-queue winner. Both queues draw from the one session counter and
   * carry full snapshots, so a queued sibling snapshot sequenced after a
   * held main push decides that push's fate — with one refinement. If the
   * sibling snapshot differs from the held push only in the playhead, it
   * RETAINS the main edit (the sibling applied it, then moved the cursor):
   * the main push is then applied so its undo entry is published — the
   * sibling's silent adopt would otherwise keep the content but lose the
   * entry — while its filePath announcement is suppressed, because the
   * sibling snapshot carries no path and identical content cannot tell
   * which file the surviving state belongs to. Otherwise the sibling
   * snapshot supersedes the held push entirely (it is the state main
   * accepted last) and the push is skipped here — silently, like every
   * other stale full snapshot — instead of being applied and overwritten:
   * publishing its entry would let redo resurrect a replaced document
   * under the sibling document's path.
   *
   * refuseAll is the failed-transmission settlement: no acknowledgement
   * will order the held pushes against the unsent local write, so every
   * held push is refused and reported instead of waiting indefinitely for
   * a next edit that may never come.
   */
  function drainQueuedMainPushes(refuseAll = false): void {
    if (pendingLocal || delegating || outstandingTransmissions > 0) return;
    // A synthetic identity retained behind the settled write registers
    // before any held push applies, so it lands below them in the stacks.
    if (!refuseAll) reconcileRetainedTransferredEcho();
    const watermark = refuseAll ? Number.POSITIVE_INFINITY : rendererSequence;
    const epoch = controller.getHistoryEpoch();
    let highestRenderer: { sequence: number; project: unknown } | undefined;
    if (!refuseAll) {
      for (const [sequence, update] of queuedRendererSyncs.entries()) {
        if (sequence > watermark
          && (highestRenderer === undefined || sequence > highestRenderer.sequence)) {
          highestRenderer = { sequence, project: update.project };
        }
      }
    }
    for (const held of queuedMainPushes.splice(0)) {
      // Held under a document this window has since replaced: the refusal
      // record was cleared with that document, and recreating it (or
      // applying the push) in the new document would misattribute the loss.
      if (held.epoch !== epoch) continue;
      const sequence = mainPushSequence(held.metadata);
      if (sequence !== undefined && sequence > watermark) {
        if (highestRenderer !== undefined && sequence <= highestRenderer.sequence) {
          // Retaining the entry is only sound when the sibling snapshot is
          // known to belong to the same document as this push: identical
          // content alone cannot prove that (the same project JSON can live
          // in two files). A held push announcing a different file than the
          // window currently holds is a document switch the sibling
          // snapshot supersedes, entry and all.
          const heldFilePath = isMainSyncMetadata(held.metadata)
            ? held.metadata.filePath
            : undefined;
          const sameDocument = heldFilePath === undefined
            || heldFilePath === useProjectStore.getState().filePath;
          if (!sameDocument || !sameProjectExceptPlayhead(
            held.project as Project,
            highestRenderer.project as Project,
          )) {
            continue;
          }
          suppressHeldMainFilePath = true;
          try {
            applyMainPush(held.project, held.incoming, held.metadata);
          } finally {
            suppressHeldMainFilePath = false;
          }
          continue;
        }
        applyMainPush(held.project, held.incoming, held.metadata);
        continue;
      }
      reportDroppedSync(isMainSyncMetadata(held.metadata) ? held.metadata.kind : 'edit');
    }
  }

  /** Whether a failed transmission left this epoch's snapshot unsent. */
  function hasUnsentLocalEdit(): boolean {
    return unsentLocalEpoch !== undefined
      && unsentLocalEpoch === controller.getHistoryEpoch();
  }

/**
 * Note a refused inbound push, and nothing else.
 *
 * Deliberately no user-facing wording here. The conflict record is the whole
 * contract between this module and the window: `DroppedSyncNotice` renders it,
 * and rendering it from the record rather than from a string set here is what
 * keeps the notice honest. A sentence written at the drop site would have to be
 * re-derived by anything that displayed it, and would survive the record that
 * says whether there is anything to display.
 */
function reportDroppedSync(kind: DroppedSyncConflict['kind']): void {
  useProjectStore.getState().recordDroppedSync(kind);
}

  /**
   * Mirror one snapshot to main.
   *
   * StateMirror records the snapshot only once main confirms it, so a
   * transient IPC failure leaves the state eligible for retry on the next
   * edit rather than being marked delivered. The acknowledgement sequence is
   * recorded here as well: a sender must know that its own concurrent write
   * won before it can ignore an older sibling event.
   */
  async function pushToMain(json: string, pending: PendingLocalSync): Promise<void> {
    // Captured with the snapshot, at queue time: while this transmission
    // waits on the chain the user may switch documents, and reading the
    // then-current path/history at send time would send this snapshot under
    // the new document's metadata. The epoch check in transmitToMain
    // refuses a snapshot whose document was replaced meanwhile.
    const captured = {
      filePath: useProjectStore.getState().filePath,
      name: useProjectStore.getState().name,
      history: historyRegistration(),
      epoch: controller.getHistoryEpoch(),
      historyRevision: controller.getHistoryRevision(),
    };
    const run = transmissionChain.then(() => transmitToMain(json, pending, captured));
    transmissionChain = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  async function transmitToMain(
    json: string,
    pending: PendingLocalSync,
    captured: { filePath: string | null; name: string; history: HistoryRegistration; epoch: number; historyRevision: number },
  ): Promise<void> {
    if (disposed || historyAuthorityFailed()) return;
    if (captured.epoch !== controller.getHistoryEpoch()) {
      // The document this snapshot belongs to was replaced while it waited
      // on the chain; its own replacement write is pending behind it and
      // settles the queues. Never send it under the new document's metadata.
      if (pendingLocal === pending && pending.json === json) {
        pendingLocal = null;
        drainQueuedMainPushes();
        drainQueuedRendererSyncs();
        if (outstandingTransmissions === 0) dispatchQueuedHistoryAction();
      }
      return;
    }
    // A snapshot superseded while it waited on the chain must not send at
    // all: pendingLocal has moved on (a newer edit, a needsPush settle back
    // to the confirmed snapshot, or a delegated history step that settled
    // over it). Sending it would revert that newer state in main with a
    // history registration main can no longer line up, diverging the
    // merged ledger. The snapshot that owns pendingLocal now sends on its
    // own chain slot and settles the queues.
    if (pendingLocal !== pending || pending.json !== json) return;
    if (pending.guardedRetry && !guardedAuthorCurrent(pending.guardedRetry)) {
      // Recheck at the actual serialized chain slot, not only when armed.
      if (guardedAuthoredRetry === pending.guardedRetry) guardedAuthoredRetry = null;
      pendingLocal = null;
      drainQueuedMainPushes(true);
      queuedRendererSyncs.clear();
      return;
    }
    const guardedDispatch = useProjectStore.getState().sessionIdentityUnverified;
    if (guardedDispatch && (!guardedMayAuthor(pending)
      || captured.historyRevision !== controller.getHistoryRevision()
      || captured.history.unhistoryedWrites !== controller.getUnhistoryedWrites()
      || captured.filePath !== useProjectStore.getState().filePath
      || captured.name !== useProjectStore.getState().name)) return;
    const attempted: { author?: GuardedAuthoredRetry } = {};
    outstandingTransmissions += 1;
    let result: Awaited<ReturnType<typeof mirror.push>>;
    try {
      // A genuine authored batch can return to the last confirmed bytes
      // after main has accepted a different document. Only an actual new
      // acknowledgement, with its history registration, settles the guard.
      if (guardedDispatch && !mirror.needsPush(json)) {
        mirror.reset();
      }
      result = await mirror.push(json, async (payload) => {
        if (historyAuthorityFailed()) throw new Error(hardMainHistoryRecoveryNotice(controller));
        // Path is read live (the epoch guard above proves this is still
        // the captured snapshot's document): a Save that completed while
        // this waited on the chain moved the store to the saved file, and
        // sending the captured null would make main record a path change
        // to nothing over the just-saved document.
        const store = useProjectStore.getState();
        const path = store.filePath;
        if (guardedDispatch) {
          // Only an actual transport attempt spends the fresh counter proof.
          // After refusal, the exact captured witness is the only retry
          // authorization unless a new genuine edit advances the counters.
          guardedAuthorBaseline = {
            epoch: captured.epoch, historyRevision: captured.historyRevision,
            unhistoryedWrites: captured.history.unhistoryedWrites,
          };
          attempted.author = { json, ...guardedAuthorBaseline, path, name: store.name };
        }
        const response = await pushSnapshot(payload, path, captured.history);
        if (rendererSyncWasRejected(response)) {
          throw new Error('The main process rejected the renderer editor sync.');
        }
        const sequence = rendererSyncSequenceFromResponse(response);
        if (sequence !== null) {
          rendererSequence = Math.max(rendererSequence, sequence);
        }
        return response;
      });
    } finally {
      outstandingTransmissions -= 1;
    }
    if (historyAuthorityFailed()) return;
    if (result.delivered) {
      confirmedAuthorCounters = {
        epoch: captured.epoch, historyRevision: captured.historyRevision,
        unhistoryedWrites: captured.history.unhistoryedWrites,
      };
    }
    if (result.attempted && !result.delivered) {
      console.warn(
        '[useEditorSync] Failed to mirror the project to the main process. '
        + 'Agent and MCP tools may see stale state until the next edit.',
        result.error,
      );
      // A pending cleared by the needsPush settle while this transmission
      // was in flight is not retried by the next-edit path the warning
      // promises — there may be no next edit — so reconcile the latest
      // local snapshot now that nothing is outstanding. A still-pending
      // local write (pendingLocal === pending, or a newer one) keeps the
      // existing retry-on-next-edit behaviour, so this cannot loop: the
      // reconciled push fails with its own pending still set and stops here.
      unsentLocalEpoch = controller.getHistoryEpoch();
      // The refused transport may have been superseded only by review marks
      // or a cursor move. Keep its genuine author proof while all authored
      // bytes, counters and document identity still match.
      const attemptedAuthor = attempted.author;
      if (useProjectStore.getState().sessionIdentityUnverified && attemptedAuthor
        && guardedAuthorCurrent(attemptedAuthor)) guardedAuthoredRetry = attemptedAuthor;
      if (pendingLocal === pending && pending.json === json) {
        // This write is the current pending one and main refused it: no
        // acknowledgement will ever order the pushes held behind it, and
        // pendingLocal staying set would queue every later main push
        // indefinitely (retaining a full snapshot each) until some future
        // edit. Settle them now as refused — reported, never applied over
        // the unsent local edit, which stays in this window for the next
        // edit to retry. A newer pending write keeps ownership instead:
        // its own settle orders the queue.
        pendingLocal = null;
        drainQueuedMainPushes(true);
        // A press queued behind this write is settled with it, visibly: the
        // stacks it would have acted on were never decided, and leaving it
        // queued would replay it after some later press's delegation,
        // moving two steps for two presses. Cancelling through the refusal
        // notice keeps the press counted exactly once.
        if (pendingHistoryAction) {
          pendingHistoryAction = null;
          useProjectStore.getState().recordUndoRefusal(
            'Undo was cancelled: the edit before it could not be saved, '
            + 'so the history it would act on is not decided yet.',
          );
        }
      } else if (!pendingLocal) {
        reconcileLatestLocalSnapshot();
      }
      return;
    }
    if (pendingLocal === pending && pending.json === json) {
      if (result.delivered && guardedDispatch && useProjectStore.getState().sessionIdentityUnverified) {
        resetCursorIdentityGuard();
      }
      pendingLocal = null;
      // This ack confirmed the latest local snapshot, so an earlier
      // failure's unsent state is settled — clear it BEFORE the drains:
      // applyMainPush re-checks the ingress hold, and a drain that left the
      // flag set would re-queue the very pushes it is releasing.
      if (!mirror.needsPush(controller.serialize())) {
        unsentLocalEpoch = undefined;
        delegatedReplySnapshot = undefined;
      }
      drainQueuedMainPushes();
      drainQueuedRendererSyncs();
      if (!mirror.needsPush(controller.serialize())) {
        unsentLocalEpoch = undefined;
        delegatedReplySnapshot = undefined;
      }
      if (outstandingTransmissions === 0) dispatchQueuedHistoryAction();
      return;
    }
    // This transmission settled after its pending was superseded or cleared
    // (an undo back to the confirmed snapshot clears pendingLocal through
    // the needsPush settle while the earlier snapshot is still in flight).
    // Its acknowledgement is only now known, so held pushes are released
    // through the reconcile path, which pushes the latest local snapshot
    // first if main does not already hold it. A newer pendingLocal keeps
    // ownership of the settle — its own push drains the queues.
    if (outstandingTransmissions === 0 && !pendingLocal) {
      reconcileLatestLocalSnapshot();
    }
  }

  /**
   * Release held pushes only once no local transmission is outstanding, and
   * only after the latest local snapshot is the one main holds.
   *
   * The needsPush settle can clear pendingLocal while an older snapshot is
   * still in flight (undoing back to the confirmed state). When that older
   * transmission is finally acknowledged, main holds a snapshot this window
   * has already undone past, and rendererSequence only now includes its
   * sequence. Draining held main pushes against the pre-ack watermark would
   * misorder them; pushing the latest local snapshot first advances the
   * watermark past everything broadcast from the in-flight state, and its
   * own settle then drains the queues in order. When main already holds the
   * latest snapshot, the queues drain immediately.
   */
  function reconcileLatestLocalSnapshot(): void {
    if (useProjectStore.getState().sessionIdentityUnverified) return;
    if (disposed || pendingLocal || delegating || outstandingTransmissions > 0) return;
    if (useTimelineStore.getState().isGestureFrameStaged()) return;
    const json = controller.serialize();
    if (!mirror.needsPush(json)) unsentLocalEpoch = undefined;
    // A delegated reply adopted while this transmission was outstanding is
    // still the current state, but the late ack overwrote its confirmed
    // snapshot: pushing it now would stamp a fresh sequence over main edits
    // broadcast after the reply and get them refused at drain. Release the
    // held main queue first — those pushes were broadcast after the reply
    // settled, so they apply over it in session order — and only push the
    // latest snapshot afterwards if it is still unconfirmed.
    if (delegatedReplySnapshot
      && delegatedReplySnapshot.epoch === controller.getHistoryEpoch()) {
      const canonical = JSON.stringify(JSON.parse(json) as unknown);
      if (canonical === delegatedReplySnapshot.canonical
        && (queuedMainPushes.length > 0 || queuedRendererSyncs.size > 0)) {
        delegatedReplySnapshot = undefined;
        drainQueuedMainPushes();
        drainQueuedRendererSyncs();
      } else if (canonical !== delegatedReplySnapshot.canonical) {
        // Local work superseded the reply snapshot; it is no longer the
        // state a reconcile would push.
        delegatedReplySnapshot = undefined;
      }
    }
    if (pushLatestLocalSnapshotIfNeeded()) return;
    drainQueuedMainPushes();
    drainQueuedRendererSyncs();
    if (!mirror.needsPush(controller.serialize())) {
      unsentLocalEpoch = undefined;
      delegatedReplySnapshot = undefined;
    }
    dispatchQueuedHistoryAction();
  }

  /**
   * Remember the just-adopted delegated reply snapshot when its
   * confirmation can still be overwritten by an outstanding transmission's
   * late ack (see reconcileLatestLocalSnapshot).
   */
  /**
   * A successful delegated reply confirms the current snapshot itself, so
   * an earlier failed transmission's unsent state is superseded: release
   * the unsent hold and drain both queues against the reply's sequence
   * (the gate was just advanced to it). A refused reply never reaches
   * here, so the marker survives a refusal untouched.
   */
  function releaseHeldQueuesAfterDelegatedReply(): void {
    if (mirror.needsPush(controller.serialize())) return;
    unsentLocalEpoch = undefined;
    drainQueuedMainPushes();
    drainQueuedRendererSyncs();
  }

  function noteDelegatedReplySnapshot(): void {
    if (outstandingTransmissions === 0) {
      delegatedReplySnapshot = undefined;
      return;
    }
    delegatedReplySnapshot = {
      canonical: JSON.stringify(JSON.parse(controller.serialize()) as unknown),
      epoch: controller.getHistoryEpoch(),
    };
  }

  /**
   * Start pushing the latest local snapshot if main does not already hold
   * it, and report whether a push was started. Split from the drain so the
   * delegation tail can start the reconcile BEFORE replaying its held
   * pushes: those then queue behind this push (pendingLocal is set) and
   * release on its settle, in sequence order, instead of applying against
   * a watermark the missing acknowledgement would have advanced.
   */
  function pushLatestLocalSnapshotIfNeeded(): boolean {
    if (useProjectStore.getState().sessionIdentityUnverified) return false;
    if (disposed || pendingLocal || delegating || outstandingTransmissions > 0) return false;
    // Same staged-frame rule as the debounce timer: a mid-drag frame is not
    // state anyone else may hold. The gesture's closing notification arms a
    // fresh pending write whose settle releases the queues instead.
    if (useTimelineStore.getState().isGestureFrameStaged()) return false;
    const json = controller.serialize();
    if (!mirror.needsPush(json)) return false;
    const pending: PendingLocalSync = { json };
    pendingLocal = pending;
    void pushToMain(json, pending);
    return true;
  }


  function usableCursorPeer(peer: Project | null): peer is Project {
    // Only yield for structurally usable live peer snapshots. This is a
    // narrow precondition for changing settlement, not a global file validator.
    const record = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v);
    const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    const positive = (v: unknown): boolean => finite(v) && v > 0;
    const nonnegative = (v: unknown): boolean => finite(v) && v >= 0;
    const named = (v: Record<string, unknown>): boolean =>
      typeof v.id === 'string' && typeof v.name === 'string';
    const records = (v: unknown, check: (item: Record<string, unknown>) => boolean): boolean =>
      Array.isArray(v) && v.every(item => record(item) && check(item));
    const clip = (v: Record<string, unknown>): boolean =>
      typeof v.id === 'string' && typeof v.assetId === 'string'
      && typeof v.trackId === 'string' && typeof v.type === 'string'
      && nonnegative(v.startFrame) && nonnegative(v.durationFrames)
      && nonnegative(v.inPoint) && nonnegative(v.outPoint);
    const track = (v: Record<string, unknown>): boolean =>
      named(v) && typeof v.type === 'string' && finite(v.order);
    const asset = (v: Record<string, unknown>): boolean =>
      typeof v.id === 'string' && typeof v.path === 'string' && typeof v.filename === 'string'
      && typeof v.type === 'string' && nonnegative(v.duration);
    const marker = (v: Record<string, unknown>): boolean =>
      named(v) && nonnegative(v.startFrame) && nonnegative(v.durationFrames)
      && typeof v.color === 'string' && typeof v.comment === 'string';
    const timeline = (v: unknown): boolean =>
      record(v) && records(v.clips, clip) && records(v.tracks, track)
      && (v.markers === undefined || records(v.markers, marker))
      && nonnegative(v.playheadFrame);
    if (!peer || typeof peer.name !== 'string' || typeof peer.createdAt !== 'string'
      || typeof peer.updatedAt !== 'string' || !record(peer.settings)
      || !positive(peer.settings.width) || !positive(peer.settings.height)
      || !positive(peer.settings.fps) || !positive(peer.settings.sampleRate)
      || typeof peer.settings.backgroundColor !== 'string'
      || !records(peer.media, asset) || !timeline(peer.timeline)
      || (peer.mediaFolders !== undefined && !records(peer.mediaFolders, named))
      || (peer.timelines !== undefined
        && (!record(peer.timelines) || !Object.values(peer.timelines).every(timeline)))) return false;
    return true;
  }

  /** A real local edit still owns the mirror. Unsent view state must not
   * re-publish pre-edit content over a newer accepted peer authored edit.
   * Keep ordinary mark sync when the peer only moved its view cursor. */
  function shouldYieldPendingCursor(pending: PendingLocalSync): boolean {
    const cursorOnly = stillUnsentCursor(pending);
    if (!cursorOnly && !stillUnsentIdentityView(pending)) return false;
    const current = controller.getProject();

    const candidates: Array<{ project: unknown; documentSwitch: boolean }> = [];
    for (const [sequence, update] of queuedRendererSyncs) {
      if (sequence > rendererSequence) candidates.push({ project: update.project, documentSwitch: false });
    }
    for (const held of queuedMainPushes) {
      const sequence = mainPushSequence(held.metadata);
      if (held.epoch === controller.getHistoryEpoch() && sequence !== undefined && sequence > rendererSequence) {
        candidates.push({
          project: held.project, documentSwitch: pendingDocumentSwitch(held.metadata) !== undefined,
        });
      }
    }
    let yieldCursor = false;
    for (const candidate of candidates) {
      const peer = asMirroredProject({ success: true, data: candidate.project });
      if (!usableCursorPeer(peer)) return false;
      try {
        yieldCursor ||= candidate.documentSwitch || (cursorOnly
          ? !sameProjectExceptPlayhead(current, peer) : carriesAuthoredChange(current, peer));
      } catch { return false; }
    }
    return yieldCursor;
  }


  type DocumentIdentity = { filePath: string | null; documentEpoch: number };
  type YieldedSnapshot = { sequence: number; project: unknown; metadata: unknown };

  let cursorAuthorityRead: Promise<void> | null = null;
  let cursorAuthorityFailed = useProjectStore.getState().sessionIdentityUnverified;
  let cursorIdentityFloorSequence = 0;
  let cursorIdentityFloorEpoch = 0;
  // A crossed path or truncated/contradictory queue cannot prove retained
  // history belongs to the same document, even if the final path matches.
  let cursorIdentityHistoryAmbiguous = false;

  function identityOf(metadata: unknown): DocumentIdentity | null {
    if (typeof metadata !== 'object' || metadata === null) return null;
    const m = metadata as { source?: unknown; sessionFilePath?: unknown; sessionPathKnown?: unknown; filePath?: unknown; documentEpoch?: unknown };
    const authoritativePath = m.sessionPathKnown === false ? undefined : m.sessionFilePath;
    const path = authoritativePath === undefined && m.source === 'main' ? m.filePath : authoritativePath;
    const epoch = m.documentEpoch;
    if (!(path === null || (typeof path === 'string' && path.length > 0))
      || typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return null;
    return { filePath: path, documentEpoch: epoch };
  }

  function yieldedPeerPlan(): {
    latest: YieldedSnapshot | null; sensitive: boolean; epochFloor: number; tie: boolean; crossedPath: boolean;
  } {
    const localPath = useProjectStore.getState().filePath;
    const localEpoch = controller.getHistoryEpoch();
    let latest: YieldedSnapshot | null = null;
    let sensitive = false, epochFloor = Math.max(lastSeenDocumentEpoch, cursorIdentityFloorEpoch), tie = false;
    let crossedPath = false;
    const seen = new Set<number>();
    const consider = (sequence: number, project: unknown, metadata: unknown, renderer: boolean) => {
      if (sequence <= rendererSequence) return;
      if (seen.has(sequence)) { tie = true; sensitive = true; }
      seen.add(sequence);
      const identity = identityOf(metadata);
      if (identity) {
        epochFloor = Math.max(epochFloor, identity.documentEpoch);
        crossedPath ||= identity.filePath !== localPath;
        sensitive ||= crossedPath || identity.documentEpoch !== lastSeenDocumentEpoch;
      } else if (renderer) {
        sensitive = true;
      }
      if (!renderer) {
        const epoch = pendingDocumentSwitch(metadata);
        if (epoch !== undefined) { epochFloor = Math.max(epochFloor, epoch); sensitive = true; }
      }
      if (!latest || sequence > latest.sequence) latest = { sequence, project, metadata };
    };
    for (const [sequence, update] of queuedRendererSyncs) consider(sequence, update.project, update.metadata, true);
    for (const held of queuedMainPushes) {
      if (held.epoch !== localEpoch) continue;
      const sequence = mainPushSequence(held.metadata);
      if (sequence !== undefined) {
        consider(sequence, held.project, held.metadata, false);
      } else {
        // Legacy identity without an ordering watermark cannot win directly.
        const epoch = pendingDocumentSwitch(held.metadata), identity = identityOf(held.metadata);
        if (epoch !== undefined || (identity && identity.filePath !== localPath)) {
          tie = true;
          sensitive = true;
          epochFloor = Math.max(epochFloor, epoch ?? 0, identity?.documentEpoch ?? 0);
        }
      }
    }
    return { latest, sensitive, epochFloor, tie, crossedPath };
  }

  function stillUnsentCursor(pending: PendingLocalSync): boolean {
    if (disposed || pendingLocal !== pending || pending.cursorOnly !== true
      || outstandingTransmissions !== 0 || delegating || hasUnsentLocalEdit()
      || useTimelineStore.getState().isGestureFrameStaged()
      || useTimelineStore.getState().controller !== controller) return false;
    const confirmed = mirror.lastConfirmed();
    if (confirmed === null) return false;
    const current = controller.getProject(), store = useProjectStore.getState();
    if ((store.hasUnsavedChanges && store.name !== current.name)
      || (pending.cursorStore && (pending.cursorStore.name !== store.name
        || pending.cursorStore.path !== store.filePath || pending.cursorStore.epoch !== controller.getHistoryEpoch()))) return false;
    try { return sameProjectExceptPlayhead(JSON.parse(confirmed) as Project, current); }
    catch { return false; }
  }

  // Default "edit" notifications also carry review marks and scope-only
  // navigation. Such a pending view may sync normally in its own document,
  // but it cannot win a crossed document's authored contents.
  function stillUnsentIdentityView(pending: PendingLocalSync): boolean {
    if (stillUnsentCursor(pending)) return true;
    const before = confirmedAuthorCounters, confirmed = mirror.lastConfirmed();
    if (!before || confirmed === null || !pending.cursorStore
      || disposed || pendingLocal !== pending || outstandingTransmissions !== 0
      || delegating || hasUnsentLocalEdit() || useTimelineStore.getState().isGestureFrameStaged()
      || useTimelineStore.getState().controller !== controller) return false;
    const now = authorCounters(), store = useProjectStore.getState();
    if (before.epoch !== now.epoch || before.historyRevision !== now.historyRevision
      || before.unhistoryedWrites !== now.unhistoryedWrites
      || pending.cursorStore.epoch !== now.epoch || pending.cursorStore.name !== store.name
      || pending.cursorStore.path !== store.filePath
      || (store.hasUnsavedChanges && store.name !== controller.getProject().name)) return false;
    try { return !carriesAuthoredChange(JSON.parse(confirmed) as Project, controller.getProject()); }
    catch { return false; }
  }

  function observeCursorIdentity(): void {
    if (!pendingLocal || !(stillUnsentIdentityView(pendingLocal)
      || (pendingLocal.cursorOnly === true && useProjectStore.getState().sessionIdentityUnverified))) return;
    const plan = yieldedPeerPlan();
    if (!plan.sensitive && !useProjectStore.getState().sessionIdentityUnverified) return;
    armCursorIdentityGuard();
    cursorIdentityFloorEpoch = Math.max(cursorIdentityFloorEpoch, plan.epochFloor);
    cursorIdentityFloorSequence = Math.max(cursorIdentityFloorSequence, plan.latest?.sequence ?? 0);
    cursorIdentityHistoryAmbiguous ||= plan.crossedPath || plan.tie;
    // A prolonged legacy authority read cannot accumulate project-size
    // snapshots indefinitely. Keep the latest from each queue and the
    // monotonic document/sequence floor across the discarded snapshots.
    if (queuedRendererSyncs.size > 32) {
      cursorIdentityHistoryAmbiguous = true;
      const newest = Math.max(...queuedRendererSyncs.keys());
      for (const sequence of queuedRendererSyncs.keys()) {
        if (sequence !== newest) queuedRendererSyncs.delete(sequence);
      }
    }
    if (queuedMainPushes.length > 32) {
      cursorIdentityHistoryAmbiguous = true;
      const last = queuedMainPushes.reduce((best, item) =>
        (mainPushSequence(item.metadata) ?? -1) >= (mainPushSequence(best.metadata) ?? -1) ? item : best);
      queuedMainPushes.splice(0, queuedMainPushes.length, last);
    }
  }

  function resetCursorIdentityGuard(): void {
    remountGuardedAuthorRetries.delete(controller);
    if (historyAuthorityFailed()) {
      armCursorIdentityGuard();
      return;
    }
    guardedAuthoredRetry = null;
    guardedAuthorBaseline = null;
    cursorAuthorityFailed = false;
    cursorIdentityFloorSequence = 0;
    cursorIdentityFloorEpoch = 0;
    cursorIdentityHistoryAmbiguous = false;
    useProjectStore.setState({ sessionIdentityUnverified: false });
  }

  function shadowStackIds(stack: readonly HistorySnapshotEntry[], redo = false): number[] {
    return stack.flatMap(entry => {
      if (entry.kind !== 'main') return [];
      const ids = entry.mainEntryIds?.length ? [...entry.mainEntryIds] : [entry.mainEntryId];
      return redo ? ids.reverse() : ids;
    });
  }

  function sameIds(a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }

  function redoSuffixMatches(redo: readonly number[], history: MainHistoryWitness): boolean {
    return redo.length === 0 || (redo.length <= history.redo.length
      && sameIds(redo, history.redo.slice(history.redo.length - redo.length)));
  }

  function hasMainShadows(): boolean {
    return controller.getHistorySnapshot().some(entry => entry.kind === 'main')
      || controller.getHistoryRedoSnapshot().some(entry => entry.kind === 'main');
  }

  function shadowsMatchWitness(history: MainHistoryWitness): boolean {
    const undo = shadowStackIds(controller.getHistorySnapshot());
    return undo.length <= history.undo.length && sameIds(undo, history.undo.slice(0, undo.length))
      && redoSuffixMatches(shadowStackIds(controller.getHistoryRedoSnapshot(), true), history);
  }

  /** Prove both resulting stacks against the authoritative ID chain. */
  function provesRetainedPrefix(metadata: MainSyncMetadata, history: MainHistoryWitness): boolean {
    const undo = controller.getHistorySnapshot(), redo = controller.getHistoryRedoSnapshot();
    const adopted = shadowStackIds(undo), undoneIds = shadowStackIds(redo, true);
    const projected = (u: readonly number[], r: readonly number[]) =>
      sameIds(u, history.undo) && redoSuffixMatches(r, history);
    const origin = mainOriginOf(metadata);
    if (origin) {
      const carried = origin.mainEntryIds?.length ? origin.mainEntryIds : [origin.mainEntryId];
      const target = origin.mainEntryId;
      if (history.undo.at(-1) !== target || carried.at(-1) !== target) return false;
      const inUndo = adopted.lastIndexOf(target);
      if (inUndo >= 0) {
        const entryIndex = undo.findIndex(entry => entry.kind === 'main'
          && (entry.mainEntryIds ?? [entry.mainEntryId]).includes(target));
        if (entryIndex < 0 || undo.slice(entryIndex + 1).some(entry => entry.kind === 'local')) return false;
        // Main settles the suffix top first onto redo. A newer publication
        // can discard that redo tail even though the undo target is the
        // same ID, so equality of the retained undo prefix alone is unsafe.
        return projected(adopted.slice(0, inUndo + 1), [...undoneIds, ...adopted.slice(inUndo + 1).reverse()]);
      }
      if (undoneIds.includes(target)) {
        const top = redo.at(-1);
        // A group on redo exposes its first member, not its final member.
        if (top?.kind !== 'main' || (top.mainEntryIds?.[0] ?? top.mainEntryId) !== target) return false;
        return projected([...adopted, target], undoneIds.slice(0, -1));
      }
      // New publication clears the redo stack. A missing earlier main step
      // must not become an invented prefix.
      return history.redo.length === 0 && projected([...adopted, ...carried], []);
    }
    const undone = metadata.mainUndoneEntryId;
    if (undone === undefined || history.redo.at(-1) !== undone) return false;
    const single = (entry: HistorySnapshotEntry | undefined) => entry?.kind === 'main'
      && !entry.mainEntryIds?.length && entry.mainEntryId === undone;
    if (single(undo.at(-1))) return projected(adopted.slice(0, -1), [...undoneIds, undone]);
    if (single(redo.at(-1))) return projected(adopted, undoneIds);
    return false;
  }

  /**
   * A same-document authority result can retain a real main history effect,
   * even when the winning sibling was missing its identity tag. Replay the
   * latest eligible main tag through the existing adoption/reconciliation
   * path, never fabricate an entry from the authority pull itself.
   */
  function verifiedMainHistoryEffect(project: Project, identity: DocumentIdentity, sequence: number, history?: MainHistoryWitness) {
    if (!history) return;
    const plan = yieldedPeerPlan();
    if (cursorIdentityHistoryAmbiguous || plan.crossedPath || plan.tie
      || plan.epochFloor !== identity.documentEpoch) return;
    const epoch = controller.getHistoryEpoch();
    const held = queuedMainPushes.filter(item => item.epoch === epoch);
    // A newer unsequenced or otherwise unordered main push cannot establish
    // whether an older tag is still the live history effect.
    if (held.some(item => {
      const seq = mainPushSequence(item.metadata);
      return seq === undefined || seq > sequence;
    })) return;
    const ordered = held.filter(item => mainPushSequence(item.metadata)! > rendererSequence)
      .sort((a,b) => mainPushSequence(a.metadata)! - mainPushSequence(b.metadata)!);
    const latestEdit = ordered.filter(item => isMainSyncMetadata(item.metadata)
      && item.metadata.kind === 'edit').at(-1);
    if (!latestEdit || !isMainSyncMetadata(latestEdit.metadata)) return;
    const metadata = latestEdit.metadata;
    if (!provesRetainedPrefix(metadata, history)) return;
    const stamp = identityOf(metadata);
    if (!stamp || stamp.filePath !== identity.filePath || stamp.documentEpoch !== identity.documentEpoch) return;
    const origin = mainOriginOf(metadata);
    const undoneId = metadata.mainUndoneEntryId;
    // An undo tag without its corresponding known shadow must not fall
    // through to the untagged local-history adoption.
    const matchesShadow = (entry: HistoryEntryOrigin | null) =>
      undoneId !== undefined && entry !== null && !entry.mainEntryIds && entry.mainEntryId === undoneId;
    if (!origin && !matchesShadow(controller.undoOrigin()) && !matchesShadow(controller.redoOrigin())) return;

    const retainedSequence = mainPushSequence(metadata)!;
    const matches = (candidate: unknown): boolean => {
      try {
        const peer = asMirroredProject({ success:true, data:candidate });
        return usableCursorPeer(peer) && sameProjectExceptPlayhead(peer, project);
      } catch { return false; }
    };
    // Every accepted snapshot at/after the retained history effect must
    // actually contain its authored state. Final equality alone cannot
    // prove a tag survived an intervening authored replacement.
    if (!matches(latestEdit.project)) return;
    for (const item of ordered) {
      if (mainPushSequence(item.metadata)! <= retainedSequence) continue;
      const id = identityOf(item.metadata);
      if (!id || id.filePath !== identity.filePath || id.documentEpoch !== identity.documentEpoch
        || !matches(item.project)) return;
    }
    for (const [seq, update] of queuedRendererSyncs) {
      if (seq <= retainedSequence) continue;
      const id = identityOf(update.metadata);
      if (seq > sequence || (id && (id.filePath !== identity.filePath
        || id.documentEpoch !== identity.documentEpoch)) || !matches(update.project)) return;
    }
    return latestEdit;
  }

  function settleKnownIdentity(project: Project, identity: DocumentIdentity, sequence: number, history?: MainHistoryWitness): void {
    if (historyAuthorityFailed()) return;
    const historyEpoch = controller.getHistoryEpoch();
    const old = useProjectStore.getState(), before = controller.getProject();
    const replacesDocument = identity.documentEpoch > lastSeenDocumentEpoch || identity.filePath !== old.filePath;
    // A modern identity tag proves the document and sequence, not the
    // surviving undo/redo IDs. Never clear a same-document guard while
    // retaining shadows that did not pass an atomic authority witness.
    if (!replacesDocument && !history && hasMainShadows()) {
      failMainHistoryAuthority();
      return;
    }
    const retained = replacesDocument ? undefined : verifiedMainHistoryEffect(project, identity, sequence, history);
    let pruned = false;
    // When the retained tag cannot establish the witnessed transition, a
    // stale main-only shadow can be discarded without changing the author
    // history epoch or main's actual commands. Local commands must never
    // be erased, even to get back to an otherwise valid prefix.
    if (!replacesDocument && history && !retained && !shadowsMatchWitness(history)) {
      if (!controller.pruneMainShadowsToWitness(history.undo, history.redo) || !shadowsMatchWitness(history)) {
        failMainHistoryAuthority();
        return;
      }
      pruned = true;
    }
    const priorPending = pendingLocal;
    pendingLocal = null;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = null;
    // This is the accepted main-owned identity, never a local path choice.
    adoptingReplyPath = true;
    try {
      if (replacesDocument) {
        adoptDocumentSwitch(project, identity.documentEpoch);
        // A live accepted snapshot can carry transient audition state that a
        // durable-file load intentionally clears. Reset history/selection via
        // the lifecycle load, then retain the actual live accepted bytes.
        controller.setProjectSilent(project);
        useTimelineStore.getState().syncFromController();
      } else {
        if (retained) {
          const previousSuppression = suppressHeldMainFilePath;
          suppressHeldMainFilePath = true;
          settlingWitnessHistory = true;
          try {
            applyMainPush(retained.project, retained.incoming, retained.metadata);
          } finally {
            settlingWitnessHistory = false;
            suppressHeldMainFilePath = previousSuppression;
          }
        }
        // The usual reconciliation may conservatively decline an echo or
        // blocked transition. Check the actual result before publishing its
        // registration, and trim only provably stale main-only shadows.
        if (history && !shadowsMatchWitness(history)) {
          if (!controller.pruneMainShadowsToWitness(history.undo, history.redo) || !shadowsMatchWitness(history)) {
            pendingLocal = priorPending;
            failMainHistoryAuthority();
            return;
          }
          pruned = true;
        }
        adoptRendererState(project, !sameProjectExceptPlayhead(before, project));
      }
      useProjectStore.setState({
        name: replacesDocument || old.name === before.name ? project.name || 'Untitled Project' : old.name,
        filePath: identity.filePath, isLoaded: true,
      });
    } finally { adoptingReplyPath = false; }
    confirmMirror(controller.serialize());
    rendererSequence = sequence;
    queuedMainPushes.length = 0;
    queuedRendererSyncs.clear();
    retainedTransferredEcho = null;
    delegatedReplySnapshot = undefined;
    if (controller.getHistoryEpoch() !== historyEpoch && pendingHistoryAction) {
      pendingHistoryAction = null;
      useProjectStore.getState().recordUndoRefusal('History action was cancelled: the document changed before it ran.');
    }
    resetCursorIdentityGuard();
    if (retained || pruned) reportHistory();
    if (outstandingTransmissions === 0) dispatchQueuedHistoryAction();
  }

  function failMainHistoryAuthority(): void {
    remountGuardedAuthorRetries.delete(controller);
    markHardMainHistoryFailure(controller);
    failCursorAuthority();
    useProjectStore.getState().recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
    // Save the retained local branch immediately, not merely at a later
    // live-session autosave which a fresh renderer would overwrite.
    void preserveHardMainHistoryRecovery(controller);
  }

  function failCursorAuthority(): void {
    cursorAuthorityFailed = true;
    // Terminal fail-closed until a fresh reload or an acknowledged genuine
    // authored local edit. Do not keep unbounded unverified payloads or
    // replay a potentially obsolete cursor. The action fails through flush.
    queuedMainPushes.length = 0;
    queuedRendererSyncs.clear();
    queuedInboundPushes.length = 0;
    retainedTransferredEcho = null;
    armCursorIdentityGuard();
    useProjectStore.getState().recordUndoRefusal(
      'Could not verify which project the editor holds. Reload the window before saving or opening another project.',
    );
  }

  async function settleCursorAuthority(
    pending: PendingLocalSync,
    initial: ReturnType<typeof yieldedPeerPlan>,
  ): Promise<void> {
    const refuseAuthority = () => {
      // With retained shadows, an absent atomic authority reply leaves
      // their IDs unverified whether the peer tag was modern or legacy.
      // Later authorship must not reassert that potentially stale branch.
      if (hasMainShadows()) failMainHistoryAuthority();
      else failCursorAuthority();
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      let reply: SessionProjectState;
      try { reply = await options.pullSessionState(); }
      catch (error) {
        console.warn('[useEditorSync] Could not verify document identity', error);
        if (stillUnsentIdentityView(pending)) refuseAuthority();
        return;
      }
      if (!stillUnsentIdentityView(pending)) return;
      const current = yieldedPeerPlan();
      const floorSequence = Math.max(rendererSequence, cursorIdentityFloorSequence,
        initial.latest?.sequence ?? 0, current.latest?.sequence ?? 0);
      const floorEpoch = Math.max(initial.epochFloor, current.epochFloor, lastSeenDocumentEpoch);
      const seq = reply.sequence, epoch = reply.documentEpoch;
      if (!usableCursorPeer(reply.project)
        || !(reply.filePath === null || typeof reply.filePath === 'string' && reply.filePath.length > 0)
        || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < floorSequence
        || typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < floorEpoch) {
        if (attempt === 0) continue;
        refuseAuthority();
        return;
      }
      const history = narrowMainHistory(reply.mainHistory);
      const sameDocument = epoch === lastSeenDocumentEpoch && reply.filePath === useProjectStore.getState().filePath;
      if (sameDocument && !history && hasMainShadows()) {
        if (attempt === 0) continue;
        failMainHistoryAuthority();
        return;
      }
      settleKnownIdentity(reply.project, { filePath: reply.filePath, documentEpoch: epoch }, seq, history);
      return;
    }
  }

  /**
   * Send the armed pending snapshot if main does not already hold it,
   * exactly as the debounce timer does when it fires. Shared by the timer
   * and by flushPending so both paths settle the queues identically.
   */
  async function sendPending(pending: PendingLocalSync): Promise<void> {
    if (historyAuthorityFailed()) return;
    if (cursorAuthorityRead) {
      await cursorAuthorityRead;
      if (disposed || historyAuthorityFailed() || pendingLocal !== pending) return;
    }
    if (cursorAuthorityFailed && (pending.cursorOnly === true || stillUnsentIdentityView(pending))) return;
    if (stillUnsentIdentityView(pending)) {
      const plan = yieldedPeerPlan();
      if (plan.sensitive || useProjectStore.getState().sessionIdentityUnverified) {
        armCursorIdentityGuard();
        const latest = plan.latest;
        const identity = latest && identityOf(latest.metadata);
        const project = latest && asMirroredProject({ success: true, data: latest.project });
        if (!plan.tie && latest && latest.sequence >= cursorIdentityFloorSequence
          && identity && identity.documentEpoch >= plan.epochFloor && usableCursorPeer(project)) {
          const requiresHistoryWitness = identity.documentEpoch === lastSeenDocumentEpoch
            && identity.filePath === useProjectStore.getState().filePath && hasMainShadows();
          if (!requiresHistoryWitness) {
            settleKnownIdentity(project, identity, latest.sequence);
            return;
          }
        }
        const task = settleCursorAuthority(pending, plan);
        cursorAuthorityRead = task;
        try { await task; } finally { if (cursorAuthorityRead === task) cursorAuthorityRead = null; }
        return;
      }
    }
    if (!guardedMayAuthor(pending)) return;
    const json = controller.serialize();
    if (!mirror.needsPush(json) && !useProjectStore.getState().sessionIdentityUnverified) {
      // Main already holds this exact snapshot: any earlier failure's
      // unsent state no longer exists.
      unsentLocalEpoch = undefined;
      if (pendingLocal === pending) {
        pendingLocal = null;
        // A completed net-identical local history action has no snapshot
        // transport to acknowledge. Its counters are the settled baseline
        // only when the same confirmed document still has no competing
        // authority, not evidence of a future authored pending edit.
        const store = useProjectStore.getState(), view = pending.cursorStore;
        if (confirmedAuthorCounters?.epoch === controller.getHistoryEpoch()
          && view && view.epoch === controller.getHistoryEpoch()
          && view.name === store.name && view.path === store.filePath
          && useTimelineStore.getState().controller === controller
          && outstandingTransmissions === 0 && !delegating
          && queuedMainPushes.length === 0 && queuedRendererSyncs.size === 0
          && queuedInboundPushes.length === 0) noteConfirmedAuthorship();
        drainQueuedMainPushes();
        drainQueuedRendererSyncs();
        if (outstandingTransmissions === 0) dispatchQueuedHistoryAction();
      }
      return;
    }
    if (shouldYieldPendingCursor(pending)) {
      const epoch = controller.getHistoryEpoch();
      pendingLocal = null;
      drainQueuedMainPushes();
      drainQueuedRendererSyncs();
      if (controller.getHistoryEpoch() !== epoch && pendingHistoryAction) {
        pendingHistoryAction = null;
        useProjectStore.getState().recordUndoRefusal('History action was cancelled: the document changed before it ran.');
      }
      if (outstandingTransmissions === 0) dispatchQueuedHistoryAction();
      return;
    }
    pending.json = json;
    await pushToMain(json, pending);
  }

  /**
   * Whether two serialized snapshots differ only by playhead positions.
   * Playback ticks move only playheadFrame fields; editorial content is
   * everything else. Used by the flush barrier to tell post-delivery
   * playhead drift apart from a snapshot main never accepted.
   */
  function sameModuloPlayhead(aJson: string, bJson: string): boolean {
    let a: unknown;
    let b: unknown;
    try {
      a = JSON.parse(aJson) as unknown;
      b = JSON.parse(bJson) as unknown;
    } catch {
      return false;
    }
    const equal = (x: unknown, y: unknown): boolean => {
      if (x === y) return true;
      if (Array.isArray(x) || Array.isArray(y)) {
        return Array.isArray(x) && Array.isArray(y)
          && x.length === y.length
          && x.every((value, index) => equal(value, y[index]));
      }
      if (x && y && typeof x === 'object' && typeof y === 'object') {
        const xo = x as Record<string, unknown>;
        const yo = y as Record<string, unknown>;
        const keys = new Set([...Object.keys(xo), ...Object.keys(yo)]);
        for (const key of keys) {
          if (key === 'playheadFrame') continue;
          if (!equal(xo[key], yo[key])) return false;
        }
        return true;
      }
      return false;
    };
    return equal(a, b);
  }

  async function flushPending(): Promise<void> {
    if (disposed) return;
    if (historyAuthorityFailed()) {
      armCursorIdentityGuard();
      throw new Error(hardMainHistoryRecoveryNotice(controller));
    }
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    // Resolve only once main holds the snapshot the caller will read. The
    // loop waits out any send already in flight, sends what is armed, and
    // repeats when an edit lands while that send waits - otherwise the
    // caller would resolve a track against state main never received.
    let retriedUnsent = false;
    // The last snapshot this flush confirmed main accepted. A refusal and
    // post-delivery playhead drift both leave needsPush true; comparing
    // against this snapshot tells them apart (editorial content equal =>
    // only the playhead moved since acceptance).
    let deliveredJson: string | null = null;
    const rememberDelivered = (sentJson: string | null) => {
      if (sentJson && !mirror.needsPush(sentJson)) deliveredJson = sentJson;
    };
    for (;;) {
      await transmissionChain;
      if (disposed) return;
      if (historyAuthorityFailed()) {
        armCursorIdentityGuard();
        throw new Error(hardMainHistoryRecoveryNotice(controller));
      }
      const pending = pendingLocal;
      if (pending) {
        // Same staged-frame rule as the debounce timer: a frame the user
        // is still dragging towards is not state anyone may hold. The
        // gesture's closing commit re-arms the push, so resolving here
        // loses nothing.
        if (useTimelineStore.getState().isGestureFrameStaged()) {
          if (useProjectStore.getState().sessionIdentityUnverified) {
            throw new Error('Could not sync the current document identity. Reload the editor before continuing.');
          }
          return;
        }
        await sendPending(pending);
        rememberDelivered(pending.json);
        // A settled send clears its pending snapshot, or a newer edit
        // supersedes it. Still owning the same pending object means the
        // send settled without either: not an acknowledgement, and looping
        // on it would resend forever. Say so instead.
        if (pendingLocal === pending && !disposed) {
          throw new Error('Could not sync the latest edits to the main process.');
        }
        continue;
      }
      if (useProjectStore.getState().sessionIdentityUnverified) {
        const witness = guardedAuthoredRetry;
        if (!witness || retriedUnsent || !guardedAuthorCurrent(witness)
          || useTimelineStore.getState().isGestureFrameStaged()) {
          throw new Error('Could not sync the current document identity. Reload the editor before continuing.');
        }
        retriedUnsent = true;
        const json = controller.serialize();
        const retry: PendingLocalSync = { json, cursorOnly:false, authored:true, guardedRetry:witness };
        pendingLocal = retry;
        await pushToMain(json, retry);
        rememberDelivered(json);
        continue;
      }
      const json = controller.serialize();
      if (!mirror.needsPush(json)) {
        // Main already holds the current snapshot, so an earlier refusal's
        // marker no longer describes anything unsent.
        if (hasUnsentLocalEdit()) unsentLocalEpoch = undefined;
        return;
      }
      if (useTimelineStore.getState().isGestureFrameStaged()) return;
      if (deliveredJson && sameModuloPlayhead(json, deliveredJson)) {
        // Main accepted a snapshot with this exact editorial content; only
        // the playhead has moved since (playback ticks after delivery, with
        // the debounce timer still armed, never replace pendingLocal). That
        // is not a refused send, so the barrier resolves: the caller reads
        // track indices, which the playhead does not affect.
        if (hasUnsentLocalEdit()) unsentLocalEpoch = undefined;
        return;
      }
      if (retriedUnsent) {
        // The armed send and this flush's retry were both refused. A
        // refused send clears pendingLocal without confirming anything, so
        // resolving here would let the caller dispatch against the stale
        // mirror. Reject instead; the unsent marker stays set, so the next
        // edit (or a later flush) retries exactly as the debounce path does.
        throw new Error('Could not sync the latest edits to the main process.');
      }
      // Nothing is armed but main lacks this snapshot: a refused send left
      // its epoch unsent and no edit is coming to retry it. Send it now;
      // the loop above then verifies main actually holds it.
      retriedUnsent = true;
      const retry: PendingLocalSync = { json };
      pendingLocal = retry;
      await pushToMain(json, retry);
      rememberDelivered(json);
      // Loop back and verify: success settles on the needsPush check, a
      // refusal lands on the retriedUnsent throw, and a newer edit made
      // while the retry waited is sent before this flush resolves.
      continue;
    }
  }

  /**
   * Timecode needs more than confirmed project bytes: the current history
   * registration and document identity must also have reached main.
   * Do not change the flush contract of ordinary callers.
   */
  async function flushForTimecode(): Promise<TimecodeDocumentWitness> {
    const refused = () => new Error('Could not verify the current editor document and history.');
    const report = options.reportHistory;
    if (disposed || !report || hasHardMainHistoryFailure(controller)) throw refused();
    // Bound waits without treating a timed-out physical delivery as settled.
    const bounded = async <T>(promise: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([promise, new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(refused()), 5000);
        })]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    await bounded(ready);
    await bounded(flushPending());

    const project = controller.getProject();
    const epoch = controller.getHistoryEpoch(), revision = controller.getHistoryRevision();
    const registration = historyRegistration(), signature = JSON.stringify(registration);
    const store = useProjectStore.getState();
    const filePath = store.filePath, name = store.name, documentEpoch = lastSeenDocumentEpoch;

    const stillCurrent = () => {
      const timeline = useTimelineStore.getState(), liveStore = useProjectStore.getState();
      return !disposed && timeline.controller === controller && liveStore.isLoaded
        && !liveStore.sessionIdentityUnverified && !timeline.isGestureFrameStaged()
        && (timeline.drag.mode === 'none' || timeline.drag.mode === 'playhead')
        && !delegating && !pendingHistoryAction && !cursorAuthorityRead
        && !hasHardMainHistoryFailure(controller) && !settlingWitnessHistory && !cursorAuthorityFailed
        && queuedMainPushes.length === 0 && queuedRendererSyncs.size === 0 && queuedInboundPushes.length === 0
        && outstandingTransmissions === 0 && !hasUnsentLocalEdit()
        && (!pendingLocal || pendingLocal.cursorOnly === true)
        && liveStore.filePath === filePath && liveStore.name === name
        && lastSeenDocumentEpoch === documentEpoch
        && controller.getHistoryEpoch() === epoch && controller.getHistoryRevision() === revision
        && JSON.stringify(historyRegistration()) === signature
        && !carriesAuthoredChange(project, controller.getProject());
    };
    if (!stillCurrent()) throw refused();

    await bounded(Promise.allSettled([...timecodeHistoryReports]));
    if (!stillCurrent() || timecodeHistoryReports.size !== 0) throw refused();

    // A push may already have carried this registration, or a prior report
    // may have been deduped against an older unhistoryed-write count. Require
    // a fresh affirmative acknowledgement for these exact stacks.
    let acknowledged = false;
    for (let attempt = 0; attempt < 3 && !acknowledged; attempt++) {
      if (!stillCurrent() || timecodeHistoryReports.size !== 0) throw refused();
      const delivery = trackTimecodeHistoryReport((async () => {
        try {
          const response = await report(registration);
          return typeof response === 'object' && response !== null
            && (response as { success?: unknown }).success === true;
        } catch { return false; }
      })());
      acknowledged = await bounded(delivery);
    }
    if (!acknowledged || !stillCurrent() || timecodeHistoryReports.size !== 0) throw refused();

    // Existing authorized pull, no new channel or arbitrary path. Never
    // declare an unseen newer snapshot confirmed because its bytes match.
    const authority = await bounded(options.pullSessionState());
    const witness: TimecodeDocumentWitness = {
      filePath: authority.filePath, documentEpoch: authority.documentEpoch!,
    };
    if (!stillCurrent() || timecodeHistoryReports.size !== 0
      || authority.sessionPathKnown !== true || !usableCursorPeer(authority.project)
      || !isTimecodeDocumentWitness(witness)
      || witness.filePath !== filePath || witness.documentEpoch !== documentEpoch
      || authority.sequence !== rendererSequence
      || carriesAuthoredChange(project, authority.project)) throw refused();
    return witness;
  }

  function scheduleHardRecovery(): void {
    noteHardMainHistoryRecoveryChange(controller, useProjectStore.getState().name);
    useProjectStore.getState().recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void preserveHardMainHistoryRecovery(controller);
    }, PUSH_DEBOUNCE_MS);
  }

  // renderer -> main: mirror authoritative state.
  const unsubscribe = controller.subscribe((_project, kind) => {
    // An editorial mutation (local UI edit or adopted agent edit) means the
    // project now differs from the last save. A playhead move does not: it
    // authors nothing, so it must not mark the project dirty, or opening a
    // saved project and pressing Play would arm the autosave and the next
    // launch would offer to recover a project with no unsaved editorial work.
    if (kind !== 'playhead') useProjectStore.getState().markDirty();
    if (historyAuthorityFailed()) {
      // Never send the failed branch as a mirror; only refresh its separate
      // recovery copy. Detached editing windows use this same subscription.
      if (kind !== 'playhead') scheduleHardRecovery();
      return;
    }

    // An adoption changes the stacks without changing the project (main
    // already holds it), so it is reported here. Everything else that changes
    // the stacks ALSO changes the project, and is reported with the push that
    // carries that project: a report sent ahead of the push would tell main
    // the branch is gone while main still holds the project that has it, and
    // an agent undo in that window would run over the user's un-pushed edit.
    if (adopting) {
      adopting = false;
      noteConfirmedAuthorship();
      reportHistory();
      return;
    }
    // A cursor move still has to reach main: `get_timeline` reports the
    // mirror's playhead, and every three-point edit the agent runs defaults to
    // it. What it must not do is hold the push back. Re-arming the debounce on
    // every notification is only safe for work that is still arriving, and a
    // playhead move arrives once per advanced frame during playback and once
    // per pointer frame during a scrub — so re-arming on it reset the timer
    // before it could ever elapse, and a pending edit then waited forever.
    // While a push is already armed the cursor simply rides along in that
    // snapshot, which serializes it when the timer fires.
    if (kind === 'playhead' && pushTimer) return;
    const candidate = guardedAuthoredRetry;
    const retryWitness = candidate && guardedAuthorCurrent(candidate) ? candidate : undefined;
    if (kind !== 'playhead' && !retryWitness) guardedAuthoredRetry = null;
    const authored = kind !== 'playhead'
      || (pendingLocal?.authored === true && pendingLocal.guardedRetry === undefined)
      || retryWitness !== undefined;
    const cursorOnly = kind === 'playhead' && !authored
      && (pendingLocal === null || pendingLocal.cursorOnly === true);
    const store = useProjectStore.getState();
    pendingLocal = {
      json: null, cursorOnly,
      ...(authored ? { authored:true as const } : {}),
      // A default edit can be the final notification before a transaction
      // publishes its history counter. Do not pin it to an older retry:
      // dispatch must test either the still-current witness or the new author.
      ...(kind === 'playhead' && retryWitness ? { guardedRetry:retryWitness } : {}),
      cursorStore: pendingLocal?.cursorStore ?? {
        name:store.name,path:store.filePath,epoch:controller.getHistoryEpoch(),
      },
    };
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      const pending = pendingLocal;
      if (!pending) return;
      // A drag stages its frames instead of publishing them, so the project can
      // be holding a position the user is still dragging towards — which it is
      // whenever they pause mid-gesture to look at the cut they are making.
      // Sending that would publish an uncommitted frame to main's compositor,
      // to every sibling window, and to whatever the agent reads.
      //
      // The local commit stays outstanding, which is what an armed debounce
      // means, and the gesture arms this timer again when it ends: closing a
      // staged frame notifies, so the next push carries the committed position
      // and releases the commit then. Nothing is owed by not sending now.
      if (useTimelineStore.getState().isGestureFrameStaged()) return;
      void sendPending(pending);
    }, PUSH_DEBOUNCE_MS);
  });

  // main -> renderer: an agent/MCP edit is one undoable step, and main says so
  // in the tag. A tagged playhead push is the same cursor the local transport
  // moves, so it is adopted as a view update; a tagged sibling update is
  // renderer-origin and takes the silent branch above.
  const offApply = onApply((payload: unknown, metadata?: unknown) => {
    if (historyAuthorityFailed()) return;
    if (cursorAuthorityFailed && (!pendingLocal || pendingLocal.cursorOnly === true)
      && outstandingTransmissions === 0) return;
    let project: unknown;
    let incoming: string;
    try {
      project = JSON.parse(payload as string);
      incoming = JSON.stringify(project);
    } catch {
      /* ignore malformed payloads */
      return;
    }

    // A delegation owns the outcome while it is in flight, so BOTH kinds of
    // inbound push are held. A main push would publish an entry on top of the
    // one the reply settles; a sibling push would be silently replaced by the
    // reply's older snapshot and then recorded as confirmed, leaving this
    // window behind main while it believes it is in step. Replayed in arrival
    // order once the reply is in, each keeps its own result.
    if (delegating) {
      queuedInboundPushes.push({ project, incoming, metadata });
      return;
    }

    applyInbound(project, incoming, metadata);
  });

  /** Route one inbound push to the branch its tag selects. */
  function applyInbound(project: unknown, incoming: string, metadata?: unknown): void {
    if (isRendererSyncMetadata(metadata)) {
      // Main assigns sequence numbers in acceptance order. Ignore an
      // older event that arrives after this window has accepted a newer
      // write; hold newer events while a local write is pending.
      if (metadata.sequence <= rendererSequence) return;
      // The same hold as at drain: while a local transmission is outstanding
      // the acknowledgement watermark is not yet known here, so a sibling
      // snapshot sequenced after that transmission must wait for its settle
      // rather than apply against the stale gate.
      if (pendingLocal || outstandingTransmissions > 0) {
        queuedRendererSyncs.set(metadata.sequence, { project, incoming, metadata });
        observeCursorIdentity();
        return;
      }
      // Unsent local edit: refuse silently, as a stale sibling snapshot is
      // refused — applying it would overwrite the unsent edit, and queueing
      // it would retain a snapshot per update for as long as the user makes
      // no further edit.
      if (hasUnsentLocalEdit()) return;
      applyRendererSync(metadata.sequence, project, incoming);
      return;
    }

    applyMainPush(project, incoming, metadata);
  }

  // The UI's undo/redo reaches main through this module, which is the only
  // renderer half that knows the session and its mirror. Nothing is installed
  // when no request channel was provided, and the local stack answers then
  // exactly as it always did.
  if (options.requestMainHistory) {
    useTimelineStore.setState({ delegateHistory: requestHistoryAction });
  }

  /**
   * The document epoch a main push switches this window to, or undefined
   * when the push carries none newer than the one already applied. Only a
   * NEWER epoch switches: the same epoch on every later broadcast is the
   * current document, and an epoch this window already seeded from the
   * mount pull is the document it started on.
   */
  function pendingDocumentSwitch(metadata: unknown): number | undefined {
    const documentEpoch = mainPushDocumentEpoch(metadata);
    return documentEpoch !== undefined && documentEpoch > lastSeenDocumentEpoch
      ? documentEpoch
      : undefined;
  }

  /**
   * Adopt a main-initiated document switch entry-free.
   *
   * The store's own loadProject, exactly as a renderer-initiated open does:
   * the controller replaces the project and clears its history (bumping the
   * history epoch), and the transient selection/playing state of the old
   * document goes with it. The adopting flag makes the sync subscriber treat
   * the notification as an adoption — mark dirty, report the cleared
   * history with its new epoch (main already dropped the switch entry
   * itself in the executor; the report drops anything main recorded for
   * the replaced document since), and never echo the project back. No
   * ReplaceProjectCommand entry is published and no mainEntryId shadow is
   * reconciled: there is no step to undo back across a document identity
   * change. The epoch is recorded only after the load lands, so a malformed
   * payload that throws leaves the switch pending for the next broadcast
   * (every main broadcast re-carries the epoch) rather than spent.
   */
  function adoptDocumentSwitch(project: unknown, documentEpoch: number): void {
    adopting = true;
    try {
      useTimelineStore.getState().loadProject(project as Project);
    } finally {
      adopting = false;
    }
    lastSeenDocumentEpoch = documentEpoch;
    useTimelineStore.getState().syncFromController();
  }

  /**
   * Take one main-side push: the project, its serialized form (already parsed
   * by the caller) and the tag main sent with it.
   *
   * Split out of the listener so a push held during a delegation is applied by
   * exactly the same rules as one that arrives when nothing is in flight.
   */
  function applyMainPush(project: unknown, incoming: string, metadata?: unknown): void {
    if (historyAuthorityFailed()) return;
    try {
      // A sequenced main push at or below the gate this window has already
      // accepted (or been settled past, by a delegation reply) is stale: main
      // broadcast the state it now holds after this snapshot, so adopting it
      // would restore content that has already been superseded. This is the
      // same gate sibling renderer pushes are held to, now fed by main's own
      // broadcasts because both draw from the one session counter. A push
      // with no usable sequence is seq-absent and passes, as it always did.
      const sequence = mainPushSequence(metadata);
      if (sequence !== undefined && sequence <= rendererSequence) return;

      // This window's own state, echoed back. Checked before the pending-local
      // guard below, because an echo is not a change from another editor: main
      // demonstrably already holds it, so refusing it costs nothing whatever
      // else is outstanding. Reordering only decides which of two returns
      // happens — both return, and nothing is applied, marked, or recorded
      // either way, so which push wins is untouched.
      // An echo returns early, but a path tag on it is not redundant: the payload
      // is the state this window already had, while the tag says which FILE that
      // state lives in. A window that already holds that path spends the
      // announcement on applying the push, and skipping it here left the path
      // riding every later push for the life of the session.
      if (mirror.isEcho(incoming)) {
        // A cursor-only batch may be waiting behind a document replacement
        // whose bytes exactly match the confirmed snapshot. Hold its identity
        // together with that snapshot: adopting just its path would make
        // a later sibling edit appear to be a local-path change.
        const identity = identityOf(metadata);
        const pathChanged = identity !== null && identity.filePath !== useProjectStore.getState().filePath;
        if (pendingLocal && stillUnsentIdentityView(pendingLocal)
          && (pendingDocumentSwitch(metadata) !== undefined || pathChanged)) {
          queuedMainPushes.push({ project, incoming, metadata, epoch: controller.getHistoryEpoch() });
          observeCursorIdentity();
          return;
        }
        // An echo is still a broadcast on the session order: consume its
        // sequence, or a later replay of a snapshot broadcast before it could
        // be taken for newer than the state main demonstrably holds.
        if (sequence !== undefined) {
          rendererSequence = Math.max(rendererSequence, sequence);
        }
        // While a local transmission is still outstanding the confirmed
        // snapshot this echo matches may already be superseded locally, so
        // its path announcement is not adopted now; like a refused push's
        // tag it stays pending in main for a later broadcast to carry.
        if (outstandingTransmissions === 0 && !suppressHeldMainFilePath
          && !hasUnsentLocalEdit()
          && isMainSyncMetadata(metadata) && metadata.filePath !== undefined) {
          adoptSessionDocument(project, metadata.filePath, confirmSessionPath);
        }
        // An echo can still be the first carrier of a document switch: the
        // payload is the snapshot this window confirmed, but the epoch says
        // main now holds it AS a different document — agent new/open over
        // an identical project, say. Clearing entry-free is the switch
        // adoption; the project itself does not move. Gated like the path
        // above (plus no armed local write behind it): while a transmission
        // or an unsent edit is outstanding the confirmed snapshot may
        // already be superseded locally, the epoch is not spent, and the
        // next broadcast re-carries it.
        const echoSwitchEpoch = pendingDocumentSwitch(metadata);
        if (echoSwitchEpoch !== undefined
          && !pendingLocal
          && outstandingTransmissions === 0
          && !hasUnsentLocalEdit()) {
          adoptDocumentSwitch(project, echoSwitchEpoch);
        }
        // The sole-entry undo broadcast can likewise arrive as an echo
        // (this window already confirmed the restored snapshot): settle
        // the named shadow to redo in place instead of deduping it away.
        if (isMainSyncMetadata(metadata) && metadata.kind === 'edit'
          && metadata.mainUndoneEntryId !== undefined && echoSwitchEpoch === undefined
          && !pendingLocal && outstandingTransmissions === 0
          && !hasUnsentLocalEdit()) {
          const echoTopOrigin = controller.undoOrigin();
          if (echoTopOrigin !== null && !echoTopOrigin.mainEntryIds
            && echoTopOrigin.mainEntryId === metadata.mainUndoneEntryId) {
            adopting = true;
            try {
              controller.settleDelegatedUndo();
              controller.setProjectAnnounced(project as never);
            } finally {
              adopting = false;
            }
            useTimelineStore.getState().syncFromController();
          }
        }
        // An ordinary redo replay can likewise arrive as an echo when the
        // branch's final project equals its pre-branch project: main
        // moved the entry back to undo, but the payload is the snapshot
        // this window already confirmed on settling it to redo. Settle the
        // known redo entry forward by id (the project does not change)
        // instead of leaving this window offering a redo main already
        // replayed. Never above an authored local top, below which the
        // replayed step belongs and no insert exists.
        if (isMainSyncMetadata(metadata) && metadata.kind === 'edit'
          && metadata.mainEntryId !== undefined && metadata.mainEntryIds === undefined
          && echoSwitchEpoch === undefined && !pendingLocal
          && outstandingTransmissions === 0 && !hasUnsentLocalEdit()) {
          const echoRedoOrigin = controller.redoOrigin();
          if (echoRedoOrigin !== null && !echoRedoOrigin.mainEntryIds
            && echoRedoOrigin.mainEntryId === metadata.mainEntryId
            && controller.getHistorySnapshot().at(-1)?.kind !== 'local') {
            controller.settleDelegatedRedo();
            noteConfirmedAuthorship();
            reportHistory();
          }
        }
        // An echo can also be the first carrier of a NEW main history
        // identity for a project this window already confirmed: a sibling
        // adopted the panel's branch snapshot silently, and main's
        // synthetic transfer step then broadcasts that same project tagged
        // with its synthetic id. The payload is an echo, but the identity
        // is not redundant - without registering it here the window keeps
        // shadowing the older step, its delegated undo is refused for
        // naming the wrong entry, and a later tagged adopt would skip the
        // synthetic in its report and fail main's prefix check. Register
        // the shadow step (the project itself does not move) unless this
        // window already shadows that entry. While local work is
        // outstanding the confirmed snapshot may already be superseded
        // locally, so the identity is retained for the settle drain
        // instead of replacing the unsent edit with this snapshot.
        const echoOrigin = mainOriginOf(metadata);
        if (echoOrigin !== undefined && echoSwitchEpoch === undefined
          && isMainSyncMetadata(metadata) && metadata.transferredBranch === true
          && !mainEntryShadowed(echoOrigin)) {
          if (!pendingLocal && outstandingTransmissions === 0
            && !hasUnsentLocalEdit()
            && controller.getHistorySnapshot().at(-1)?.kind !== 'local') {
            adopting = true;
            try {
              controller.registerAdoptedMainEntry(project as never, echoOrigin);
            } finally {
              adopting = false;
            }
            useTimelineStore.getState().syncFromController();
            confirmMirror(incoming);
          } else {
            // Behind an outstanding local write (a cursor move is enough:
            // it arms pendingLocal without publishing an entry), or above
            // an authored local entry the synthetic belongs below. Adopting
            // the echoed snapshot now would replace that write, and
            // dropping the identity would lose it forever - main stamps it
            // once. Retain it for the settle drain, which registers it
            // without touching the latest local project.
            retainedTransferredEcho = {
              origin: echoOrigin,
              project,
              revision: controller.getHistoryRevision(),
            };
          }
        }
        return;
      }

      // A local write is outstanding, so this inbound state is held, not
      // taken. Adopting now would swap the controller out from under a
      // commit about to be sent, after which the timer would serialize the
      // adopted state and push that — losing the user's edit from the window
      // and from the session. (The debounce serializes at fire time, so
      // mid-flight adoption can never be made safe by holding the TIMER
      // instead; the push has to wait for the write it arrived behind.)
      //
      // Held, then, until the pending write settles, where the
      // acknowledgement sequence orders the two — see
      // drainQueuedMainPushes for the decision table. Nothing is recorded
      // yet: a held push sequenced after the acknowledgement will still
      // apply, and reporting it now would cry wolf over an edit that lands.
      //
      // WHICH of the two things a REFUSED held push can be is what decides
      // whether anything was lost, and main's own tag is what says so (an
      // `edit` published a command, a `playhead` only moved the cursor). An
      // edit refused at drain is user-visible data loss that no other surface
      // reports: the agent's turn completes and its transcript reads as a
      // success. So the refusal is RECORDED at drain, through the same
      // contract the former immediate drop used — the kind, and a count so a
      // multi-tool turn's worth of losses is not reported as one — and
      // `DroppedSyncNotice` renders that record in front of the user. The
      // payload is not kept while held beyond this queue, and not at all once
      // refused: see DroppedSyncConflict. This holds for an untagged push
      // too, which is reported as the edit it might be, matching the
      // undoable default the adoption path below already assumes for it.
      // Held behind a pending write — and, once the needsPush settle has
      // cleared pendingLocal, behind a transmission still outstanding (the
      // acknowledgement watermark is not known until that settles) or
      // behind an unsent local edit main refused (applying over it would
      // discard work no notice reports): the same hold applies at ingress
      // as at drain.
      if (pendingLocal || outstandingTransmissions > 0) {
        queuedMainPushes.push({
          project,
          incoming,
          metadata,
          epoch: controller.getHistoryEpoch(),
        });
        observeCursorIdentity();
        return;
      }
      if (hasUnsentLocalEdit()) {
        // Bounded settlement for the unsent hold: nothing is retained per
        // incoming push. The refusal is reported exactly as a drain refusal
        // is, and the unsent local edit is never overwritten — it retries
        // on the next local edit.
        reportDroppedSync(isMainSyncMetadata(metadata) ? metadata.kind : 'edit');
        return;
      }

      // Taken in from here: consume the sequence, so a replay of any snapshot
      // broadcast before this one is gated out above instead of being adopted
      // a second time over the state it preceded.
      if (sequence !== undefined) {
        rendererSequence = Math.max(rendererSequence, sequence);
      }

      // Main demonstrably holds this state, so it need not be echoed back.
      confirmMirror(incoming);
      // This window has just taken another editor's state, so it is back in step
      // and whatever it refused earlier is no longer the live question.
      useProjectStore.getState().clearDroppedSync();

      // The document this state belongs to, when the session says it changed.
      // Taken with the project, never separately: a window is never left naming
      // a file whose project it does not hold, and the store's own report below
      // then hands the path back to the session it came from. `undefined` is
      // absent — the path did not change — while null is a change: the agent's
      // `new_project` left the session holding no file at all. Suppressed
      // while a retained push applies under a higher sibling snapshot (see
      // drainQueuedMainPushes): the path follows the surviving snapshot.
      if (!suppressHeldMainFilePath
        && isMainSyncMetadata(metadata) && metadata.filePath !== undefined) {
        adoptSessionDocument(project, metadata.filePath, confirmSessionPath);
      }

      // A newer document epoch is a main-initiated document switch, and it
      // trumps every other reading of this push — playhead, edit, shadow
      // reconciliation alike: the history those readings would publish or
      // settle belongs to the replaced document. The snapshot is adopted
      // entry-free (no ReplaceProjectCommand, no mainEntryId shadow) on a
      // cleared history. The path suppression above does not exempt the
      // history: a retained held push applies only when a higher sibling
      // snapshot carries the same document except the playhead, so clearing
      // here and letting that sibling adopt silently onto the cleared
      // history is still the new document, while leaving the old entries
      // under it would keep a resurrecting undo alive.
      const switchEpoch = pendingDocumentSwitch(metadata);
      if (switchEpoch !== undefined) {
        adoptDocumentSwitch(project, switchEpoch);
        return;
      }
      if (isMainSyncMetadata(metadata) && metadata.kind === 'playhead') {
        // The agent moved the playhead. That is the cursor and nothing else —
        // main's controller published no command for it, so taking an undo
        // entry for it would let Ctrl+Z answer "Move playhead" instead of the
        // user's last edit, and marking the project dirty would arm the
        // autosave for a document nobody edited. Content is not consulted
        // here: main only sends this tag when every notification it collapsed
        // was a cursor move, so the snapshot cannot be carrying an edit under
        // it, and a window that already held this state gets the same answer
        // the local transport's move would give it.
        adoptRendererState(project, false);
        return;
      }

      // An undo that emptied main's stack names the entry it moved to redo
      // instead of a destination entry: settle exactly that shadow step
      // across, rather than adopting the restored snapshot as a new local
      // step over it (which would strand the shadow on undo and make
      // main's redo prefix check refuse the replay forever).
      if (isMainSyncMetadata(metadata) && metadata.kind === 'edit'
        && metadata.mainUndoneEntryId !== undefined) {
        const topOrigin = controller.undoOrigin();
        if (topOrigin !== null && !topOrigin.mainEntryIds
          && topOrigin.mainEntryId === metadata.mainUndoneEntryId) {
          adopting = true;
          try {
            controller.settleDelegatedUndo();
            controller.setProjectAnnounced(project as never);
          } finally {
            adopting = false;
          }
          useTimelineStore.getState().syncFromController();
          confirmMirror(incoming);
          return;
        }
        // Already settled to redo (this window delegated the undo, or an
        // earlier broadcast settled it) and a later broadcast of the same
        // transition carries a changed snapshot - a playhead move in the
        // same window does it. Adopt that project without publishing a
        // entry over the redo step: entered by id, never by snapshot
        // equality, so the redo survives for its own delegation.
        const redoOrigin = controller.redoOrigin();
        if (redoOrigin !== null && !redoOrigin.mainEntryIds
          && redoOrigin.mainEntryId === metadata.mainUndoneEntryId) {
          adopting = true;
          try {
            controller.setProjectAnnounced(project as never);
          } finally {
            adopting = false;
          }
          useTimelineStore.getState().syncFromController();
          confirmMirror(incoming);
          return;
        }
      }

      // A tagged edit is not always a NEW main step: after an agent undo or
      // redo it names the step main moved onto, which this window may already
      // shadow. Appending it again would leave `[A, B, A]` against main's
      // `[A]` and no later undo could be ordered. Settle the shadow instead.
      if (isMainSyncMetadata(metadata) && metadata.kind === 'edit'
        && (metadata.mainEntryId !== undefined || metadata.mainEntryIds !== undefined)) {
        const reconciliation = controller.reconcileMainEntry(
          metadata.mainEntryId
            ?? metadata.mainEntryIds![metadata.mainEntryIds!.length - 1],
        );
        if (reconciliation.kind === 'blocked') {
          reportDroppedSync('edit');
          return;
        }
        if (reconciliation.kind !== 'published') {
          // Announced, not silent: the stacks were settled without a command,
          // but the project DID change, and crash recovery only listens for
          // notifications. The adopting flag makes the sync handler treat the
          // notification as an adoption - mark dirty, report the stacks, and
          // never echo the project back to main.
          adopting = true;
          try {
            controller.setProjectAnnounced(project as never);
          } finally {
            adopting = false;
          }
          useTimelineStore.getState().syncFromController();
          confirmMirror(incoming);
          return;
        }
      }

      adopting = true;
      adoptIntoStore(project, mainOriginOf(metadata));
    } catch {
      /* ignore malformed payloads */
    }
  }

  /**
   * Decide whether this freshly mounted window owes main a snapshot.
   *
   * `isLoaded` is the Welcome-screen condition, so it is exactly "does this
   * renderer hold a project on purpose": an open, a restore, or a detached
   * panel's own pull set it. A window that does not has nothing to protect
   * main from, so it adopts the session instead of overwriting it.
   *
   * False is also the answer when the session could not be read: an unknown
   * session must not be overwritten with a guess, so the window waits for its
   * first real edit.
   */
  async function ownsTheProject(): Promise<boolean> {
    if (useProjectStore.getState().isLoaded) {
      // This window's own project wins, so the pull's project is ignored --
      // but its document epoch is the baseline switch detection starts
      // from. Without it, a window mounted onto a session the agent has
      // already switched would take the NEXT ordinary push of the current
      // document for a switch and clear history it wrote on that document.
      // A pull that fails leaves the baseline at zero, which is today's
      // behaviour for every push that carries no epoch.
      try {
        const state = await options.pullSessionState();
        if (state.documentEpoch !== undefined) {
          lastSeenDocumentEpoch = Math.max(lastSeenDocumentEpoch, state.documentEpoch);
        }
      } catch (error) {
        console.warn(
          '[useEditorSync] Could not read the session project from the main process; '
          + 'this window will mirror its own state on the first edit.',
          error,
        );
      }
      return true;
    }
    let state: SessionProjectState;
    try {
      state = await options.pullSessionState();
    } catch (error) {
      console.warn(
        '[useEditorSync] Could not read the session project from the main process; '
        + 'this window will mirror its own state on the first edit.',
        error,
      );
      return false;
    }
    // The pulled epoch is the document the session held at pull time, so it
    // is this window's seen baseline whichever way the ownership question
    // below lands — including the local-edit-won-it case, where the pull's
    // project is ignored but its epoch is still the newest word on which
    // document main was holding when the pull was answered. Never regresses:
    // a switch broadcast applied during the pull may already have advanced it.
    if (state.documentEpoch !== undefined) {
      lastSeenDocumentEpoch = Math.max(lastSeenDocumentEpoch, state.documentEpoch);
    }
    // The pull crossed an IPC round trip: anything that happened here is a real
    // edit, and it wins over a snapshot of the session.
    if (disposed || historyAuthorityFailed() || useProjectStore.getState().isLoaded || pendingLocal) return true;
    // Main answered and has no project for this session, so mirroring this
    // window's state cannot lose anything.
    if (state.project === null) return true;
    const acceptedSequence = typeof state.sequence === 'number'
      && Number.isSafeInteger(state.sequence) && state.sequence >= 0 ? state.sequence : undefined;
    // Never seed an older pull over a newer already accepted snapshot.
    if (acceptedSequence !== undefined && acceptedSequence < rendererSequence) return false;
    adoptSessionProject(state.project, state.filePath);
    // Main demonstrably holds this exact adopted seed. Its actual order
    // is confirmed too; an unseen/ignored pull may never advance the gate.
    if (acceptedSequence !== undefined) rendererSequence = Math.max(rendererSequence, acceptedSequence);
    confirmMirror(controller.serialize());
    return false;
  }

  /**
   * Tell main this window applied the path a push carried, whether or not that
   * changed the store.
   *
   * The same channel the store's own report uses, and deliberately: main cannot
   * tell a confirmation from a window choosing a path for itself, and it does not
   * need to — a report of a value that is not the one pending is a write, and a
   * report of the pending one spends it. Failures are the same warning the
   * report already logs, because the cost is identical: main keeps offering a
   * path this window has already applied.
   */
  function confirmSessionPath(filePath: string | null): void {
    if (historyAuthorityFailed()) return;
    void options.reportSessionPath(filePath).catch((error: unknown) => {
      console.warn(
        '[useEditorSync] Could not confirm the project path to the main process; '
        + 'the next push will carry it again, which is harmless.',
        error,
      );
    });
  }

  //  4. The session remembers the file. The project store owns the path, and
  //     every transition to a new one lands there — an open, a Save As, a New,
  //     a recovery restore — but only two of them reach a main-owned channel, so
  //     each change is reported and kept per session. Without it a reload comes
  //     back to the right work and a Save that opens Save As over it. A detached
  //     panel never changes the path (it only ever mirrors the session's), so it
  //     reports nothing and cannot clear another window's document.
  const offPathReport = useProjectStore.subscribe((state, previous) => {
    if (historyAuthorityFailed()) {
      if (state.name !== previous.name) scheduleHardRecovery();
      return;
    }
    if (adoptingReplyPath || state.sessionIdentityUnverified) return;
    if (state.filePath === previous.filePath) return;
    // A window holding no project of its own has no standing to clear the
    // session's file. A reloading window's store comes back empty, and a read
    // of that emptiness must not be reported as "this session has no document
    // any more" — the file it is about to pull belongs to the session, and the
    // whole point of the record is to survive the reload that produced the
    // empty store. New project and a restored snapshot both mark the project
    // loaded in the same update, so both still report.
    if (state.filePath === null && !state.isLoaded) return;
    void options.reportSessionPath(state.filePath).catch((error: unknown) => {
      console.warn(
        '[useEditorSync] Could not report the project path to the main process; '
        + 'a reload would lose it and Save would ask for a file again.',
        error,
      );
    });
  });

  /** The origin of the step a UI undo/redo would apply, or null. */
  function peekOrigin(direction: 'undo' | 'redo'): HistoryEntryOrigin | null {
    return direction === 'undo' ? controller.undoOrigin() : controller.redoOrigin();
  }

  /** Apply an undo/redo on this window's own stack. */
  function localHistory(direction: 'undo' | 'redo'): void {
    if (direction === 'undo') controller.undo();
    else controller.redo();
  }

  /**
   * Replay what a delegation held back, once its reply is settled.
   *
   * A reconcile deferred while the delegation was in flight starts first:
   * if main does not yet hold the latest local snapshot it is pushed and the
   * replay queues behind that push, releasing on its settle in sequence
   * order. Held pushes are normally the echo of the state just adopted and
   * are dropped by the mirror; a held sequenced push at or below the reply
   * watermark predates the step and is gated out, one above it followed the
   * step and applies. The seq-absent cursor fallback drops a held cursor
   * snapshot carrying pre-step content rather than applying it over the
   * settled project.
   */
  function finishDelegation(): void {
    pushLatestLocalSnapshotIfNeeded();
    for (const held of queuedInboundPushes.splice(0)) {
      if (!isRendererSyncMetadata(held.metadata)
        && mainPushSequence(held.metadata) === undefined
        && isMainSyncMetadata(held.metadata) && held.metadata.kind === 'playhead'
        && !sameProjectExceptPlayhead(controller.getProject(), held.project as Project)) {
        continue;
      }
      applyInbound(held.project, held.incoming, held.metadata);
    }
    drainQueuedMainPushes();
    if (!pendingLocal && outstandingTransmissions === 0) {
      dispatchQueuedHistoryAction();
    }
  }

  /**
   * Undo or redo a grouped agent turn whole, never part of it.
   *
   * The group entry is first expanded into single-id entries and that report
   * is awaited, so the session ledger no longer shows a group on top: its
   * mid-group refusal is what stops a main-side undo of one member, and it
   * must not fire at the window own delegated steps. Each member is then
   * delegated in order through the same reply path a single step takes, and
   * each success settles only that member. Every call carries its expected
   * entry id, so main refuses rather than reverses a different step if its
   * stack moved; inbound pushes stay held behind the whole sequence.
   *
   * A refusal mid-group stops the sequence. The members already settled stay
   * settled and the rest stay on the stack, which is exactly the prefix main
   * still holds. When the refusal is a mismatch (an intervening main entry
   * landed between members), the reply names the entry its project sits on
   * and that shadow is reconciled before the snapshot is confirmed, so the
   * intervening push cannot be suppressed as an echo; otherwise the last
   * settled project already describes main and is left as it stands. The
   * refusal reaches the amber notice: main sentence when it sent one, a
   * grouped-turn sentence when it sent none. A history report that main
   * never accepts stops the sequence before any further member is sent.
   */
  async function delegateGroupHistoryAction(
    direction: 'undo' | 'redo',
    origin: HistoryEntryOrigin,
  ): Promise<void> {
    delegating = { direction, mainEntryId: origin.mainEntryId };
    const expectedIds = rewriteConfirmedMainGroup(() => controller.splitTopMainGroup(direction));
    if (!expectedIds) {
      delegating = null;
      localHistory(direction);
      return;
    }
    const splitDelivered = await reportHistoryWithRetry();
    if (disposed || historyAuthorityFailed()) {
      delegating = null;
      queuedInboundPushes.length = 0;
      pendingHistoryAction = null;
      return;
    }
    if (!splitDelivered) {
      // Main never saw the split and no member was delegated: fold the group
      // back whole (the ledger still shows it) instead of leaving singles
      // main would refuse, and say so rather than sending an undo bound to
      // be refused as a mid-group step.
      rewriteConfirmedMainGroup(() => controller.restoreTopMainGroup(direction, [...origin.mainEntryIds!]));
      delegating = null;
      useProjectStore.getState().recordUndoRefusal(
        direction === 'undo'
          ? 'Cannot undo: this window could not confirm its history with the main process, so the grouped step was left unchanged.'
          : 'Cannot redo: this window could not confirm its history with the main process, so the grouped step was left unchanged.',
      );
      finishDelegation();
      return;
    }
    let completed = true;
    for (const expectedId of expectedIds) {
      if (historyAuthorityFailed()) {
        delegating = null;
        queuedInboundPushes.length = 0;
        pendingHistoryAction = null;
        return;
      }
      const current = peekOrigin(direction);
      if (!current || current.mainEntryIds || current.mainEntryId !== expectedId) {
        completed = false;
        break;
      }
      const generation = {
        revision: controller.getHistoryRevision(),
        epoch: controller.getHistoryEpoch(),
      };
      let reply: MainHistoryReply | null = null;
      try {
        reply = asMainHistoryReply(
          await options.requestMainHistory!(direction, expectedId),
        );
      } catch (error) {
        console.warn(
          '[useEditorSync] Could not reach the main process to undo/redo the grouped step.',
          error,
        );
      }
      if (disposed || historyAuthorityFailed()) {
        delegating = null;
        queuedInboundPushes.length = 0;
        pendingHistoryAction = null;
        return;
      }
      if (!reply) {
        completed = false;
        break;
      }
      if (reply.success !== true) {
        applyMainHistoryReply(direction, current, reply, generation);
        const still = peekOrigin(direction);
        const stillExpected = still !== null
          && !still.mainEntryIds
          && still.mainEntryId === expectedId;
        if (!stillExpected) {
          completed = false;
          break;
        }
        if (typeof reply.error !== 'string') {
          useProjectStore.getState().recordUndoRefusal(
            direction === 'undo'
              ? 'Cannot undo: the grouped agent turn could not be undone in full in the main process.'
              : 'Cannot redo: the grouped agent turn could not be redone in full in the main process.',
          );
        }
        // A mismatch refusal carries the entry main's returned project sits
        // on (an intervening publish or undo landed between members).
        // Reconcile the shadow to it BEFORE confirming the snapshot:
        // adopting the project and marking it confirmed without registering
        // that entry would make its matching push arrive as an echo, leaving
        // this window showing the intervening project while its stacks still
        // name the refused member. With no intervening identity the returned
        // project is the last settled one (or its push will register it on
        // replay), so neither adopting nor confirming it here: the settled
        // project and partitioned stacks already describe main exactly.
        const interveningId = typeof reply.entryId === 'number'
          && Number.isSafeInteger(reply.entryId)
          && reply.entryId >= 1
          && reply.entryId !== expectedId
          ? reply.entryId
          : null;
        if (interveningId !== null && typeof reply.data === 'object' && reply.data !== null) {
          const reconciliation = controller.reconcileMainEntry(interveningId);
          if (reconciliation.kind === 'published') {
            adopting = true;
            try {
              adoptIntoStore(reply.data, { origin: 'main', mainEntryId: interveningId });
            } finally {
              adopting = false;
            }
            useTimelineStore.getState().syncFromController();
          } else if (reconciliation.kind !== 'blocked') {
            adopting = true;
            try {
              controller.setProjectAnnounced(reply.data as never);
            } finally {
              adopting = false;
            }
            useTimelineStore.getState().syncFromController();
          }
          if (reconciliation.kind === 'blocked') {
            reportDroppedSync('edit');
          } else {
            useProjectStore.getState().markDirty();
            confirmMirror(JSON.stringify(reply.data));
            noteDelegatedReplySnapshot();
            gateRendererSequence(reply);
            reportHistory();
          }
        }
        completed = false;
        break;
      }
      applyMainHistoryReply(direction, current, reply, generation);
      // The settle just reported the singles; the next member call must not
      // race that report, or the guard would order it against the pre-settle
      // stack and refuse a step main is holding correctly.
      let settleDelivered = await historyReportInFlight;
      if (!settleDelivered) settleDelivered = await reportHistoryWithRetry();
      if (disposed) {
        delegating = null;
        queuedInboundPushes.length = 0;
        pendingHistoryAction = null;
        return;
      }
      if (!settleDelivered) {
        // Progress stands (settled members stay settled), but the next member
        // must not be delegated against a ledger that still shows the
        // pre-settle stack. Stop here; a later press resends the report
        // (failure rolled the dedup markers back) and continues.
        useProjectStore.getState().recordUndoRefusal(
          direction === 'undo'
            ? 'Cannot undo: the grouped agent turn was only partly undone; this window could not confirm its updated history with the main process.'
            : 'Cannot redo: the grouped agent turn was only partly redone; this window could not confirm its updated history with the main process.',
        );
        completed = false;
        break;
      }
      const after = peekOrigin(direction);
      if (after && !after.mainEntryIds && after.mainEntryId === expectedId) {
        completed = false;
        break;
      }
    }
    if (completed && !disposed) {
      // Every member settled: fold the singles back into one group on the
      // stack they landed on, so the reverse press is one whole-group step
      // again instead of one press per member. A refusal above leaves the
      // singles partitioned exactly where main stopped, and no fold happens.
      const ascendingIds = direction === 'undo' ? [...expectedIds].reverse() : expectedIds;
      rewriteConfirmedMainGroup(() => controller.collapseTopMainGroup(direction, ascendingIds));
      if (!(await reportHistoryWithRetry())) {
        // The ledger still holds the singles (flattened identical), so unfold
        // back to them rather than leave a folded group main never heard of.
        rewriteConfirmedMainGroup(() => controller.splitTopMainGroup(direction === 'undo' ? 'redo' : 'undo'));
      }
    }
    delegating = null;
    if (disposed) {
      queuedInboundPushes.length = 0;
      pendingHistoryAction = null;
      return;
    }
    finishDelegation();
  }
  /**
   * Hand one UI undo/redo of an adopted main-origin step back to the session's
   * history, and adopt the result without publishing a step of this window's
   * own.
   *
   * The adopted AI step is only a snapshot of main's command here: reversing
   * it locally would take the whole snapshot back, while main's history holds
   * the actual command and its captured inverse state. So the press is
   * forwarded over `editor:undo` / `editor:redo`, and on success the step is
   * moved across the stacks untouched and main's project adopted silently.
   *
   * A refusal is main's to explain and is shown as returned: undoing a stale
   * entry would overwrite work done since, and the notice says so instead of
   * the press looking like a no-op. Both stacks stay where they are.
   */
  async function delegateHistoryAction(direction: 'undo' | 'redo'): Promise<void> {
    if (historyAuthorityFailed()) return;
    const origin = peekOrigin(direction);
    if (!origin && !(direction === 'redo' && !controller.canRedo())) {
      // A press replayed after its delegation finished can land on an entry
      // this window authored, and a fresh press would have taken the local
      // path for it.
      localHistory(direction);
      return;
    }
    if (origin?.mainEntryIds && origin.mainEntryIds.length > 1) {
      // No main channel: the local snapshot undo reverses the whole turn at
      // once, which is exactly the net effect, so it stays correct there.
      if (!options.requestMainHistory) {
        localHistory(direction);
        return;
      }
      await delegateGroupHistoryAction(direction, origin);
      return;
    }
    delegating = { direction, mainEntryId: origin?.mainEntryId ?? null };
    // What the stacks were when the press was issued, for a reply that has no
    // entry to verify itself against (the empty-redo press): a local edit or a
    // document switch during the round trip makes the reply stale.
    const generation = {
      revision: controller.getHistoryRevision(),
      epoch: controller.getHistoryEpoch(),
    };
    let reply: MainHistoryReply | null = null;
    try {
      reply = asMainHistoryReply(
        await options.requestMainHistory!(direction, origin?.mainEntryId),
      );
    } catch (error) {
      console.warn(
        '[useEditorSync] Could not reach the main process to undo/redo the adopted step.',
        error,
      );
    }
    delegating = null;
    // A disposed instance owns nothing any more: its controller may already
    // have been replaced by a later mount, so it must not apply the reply,
    // drain held pushes into the live store, or dispatch a queued press.
    if (disposed) {
      queuedInboundPushes.length = 0;
      pendingHistoryAction = null;
      return;
    }
    if (historyAuthorityFailed()) return;
    if (reply) applyMainHistoryReply(direction, origin, reply, generation);
    finishDelegation();
  }

  /**
   * Adopt one delegated undo/redo reply, if it is still the step it was issued
   * for.
   *
   * The top entry can change during the round trip (a local edit publishes over
   * it), and applying an older main snapshot then would discard that edit. A
   * reply that no longer matches is dropped: the newer entry wins, exactly the
   * priority a local write has over an inbound push.
   */
  function applyMainHistoryReply(
    direction: 'undo' | 'redo',
    origin: HistoryEntryOrigin | null,
    reply: MainHistoryReply,
    generation: { revision: number; epoch: number },
  ): void {
    // The step this reply is about must still be the top of its stack. It can
    // change during the round trip (a local edit publishes over it, or the
    // document is replaced), and both halves of the reply are then about a
    // step this window no longer holds: a success would adopt an older main
    // snapshot over newer work, and a refusal would raise a notice in a
    // document that never asked. A newer step wins either way, exactly the
    // priority a local write has over an inbound push.
    //
    // A reply issued with no shadow (`origin` null: the empty-redo press) has
    // to find the same situation again - nothing local left to redo - or it is
    // as stale as one whose entry moved.
    const current = peekOrigin(direction);
    if (origin === null) {
      if (current || controller.canRedo()) return;
      if (generation.epoch !== controller.getHistoryEpoch()
        || generation.revision !== controller.getHistoryRevision()) {
        return;
      }
    } else if (!current || current.mainEntryId !== origin.mainEntryId) {
      return;
    }
    if (reply.success !== true) {
      const message = typeof reply.error === 'string' ? reply.error : null;
      if (message) useProjectStore.getState().recordUndoRefusal(message);
      return;
    }
    if (typeof reply.data !== 'object' || reply.data === null) return;
    if (origin === null) {
      adoptMainRedo(reply, direction);
      return;
    }
    if (direction === 'undo') controller.settleDelegatedUndo();
    else controller.settleDelegatedRedo();
    controller.setProjectSilent(reply.data as never);
    useTimelineStore.getState().syncFromController();
    // The adopted step is unsaved work like any other: without this the title
    // bar keeps reporting "saved" after an undo of a saved AI edit. Recovery
    // scheduling rides the next controller notification; a silent adoption has
    // never armed it (see adoptRendererState, the sibling path).
    useProjectStore.getState().markDirty();
    // Main already holds this state; recording it here is what lets the push
    // that carries it be recognized as this window's own echo instead of
    // being adopted as a second undoable step.
    confirmMirror(JSON.stringify(reply.data));
    noteDelegatedReplySnapshot();
    // The settle moved the step to the other stack without notifying, so the
    // session would otherwise keep ordering against the pre-undo snapshot.
    reportHistory();
    // The reply's held path, taken with the settled project it belongs to: a
    // held push gated out at drain may be the broadcast that carried the path
    // announcement, and another window applying it spends that announcement
    // for the session, so this window cannot depend on that push for the path.
    adoptReplyFilePath(reply);
    gateRendererSequence(reply);
    useProjectStore.getState().clearUndoRefusal();
    releaseHeldQueuesAfterDelegatedReply();
  }

  /**
   * Adopt a redo main replayed for a window that had no shadow of it.
   *
   * There is no local step to settle: main moved a step it owns, and this
   * window takes it as the shadow entry a tagged push would have created - or,
   * if it already shadows it, reconciles the stacks instead of duplicating it.
   */
  function adoptMainRedo(reply: MainHistoryReply, direction: 'undo' | 'redo'): void {
    if (direction !== 'redo') return;
    const entryId = typeof reply.entryId === 'number'
      && Number.isSafeInteger(reply.entryId)
      && reply.entryId >= 1
      ? reply.entryId
      : null;
    if (entryId === null) return;
    const reconciliation = controller.reconcileMainEntry(entryId);
    if (reconciliation.kind === 'blocked') {
      reportDroppedSync('edit');
      return;
    }
    if (reconciliation.kind === 'published') {
      adopting = true;
      adoptIntoStore(reply.data, { origin: 'main', mainEntryId: entryId });
    } else {
      adopting = true;
      try {
        controller.setProjectAnnounced(reply.data as never);
      } finally {
        adopting = false;
      }
      useTimelineStore.getState().syncFromController();
      useProjectStore.getState().markDirty();
      reportHistory();
    }
    confirmMirror(JSON.stringify(reply.data));
    noteDelegatedReplySnapshot();
    adoptReplyFilePath(reply);
    gateRendererSequence(reply);
    useProjectStore.getState().clearUndoRefusal();
    releaseHeldQueuesAfterDelegatedReply();
  }

  /**
   * Adopt a successful reply's held file path together with its project, so
   * the store names the file the settled project belongs to even when the
   * held push that announced the path is gated out at drain.
   */
  function adoptReplyFilePath(reply: MainHistoryReply): void {
    const filePath = mainHistoryReplyFilePath(reply);
    if (filePath === undefined) return;
    // Adopted locally only, never confirmed back: a settled reply's path was
    // main's record when the reply was produced, and main may since have
    // switched documents the held pushes have not delivered yet (a
    // new_project clearing the record to null, say). Reporting this path
    // back then would not spend an announcement — main's consume treats a
    // report that does not match its record as this window's own authored
    // write and arms it, pairing the old path with the new document's next
    // push. So neither the same-path confirmation nor the store-change
    // report fires for a reply path. The announcement stays pending in main
    // until a push adoption confirms it as pushes do, or a later switch
    // supersedes it; a genuine local path change still reports and arms.
    adoptingReplyPath = true;
    try {
      adoptSessionDocument(reply.data, filePath, () => {});
    } finally {
      adoptingReplyPath = false;
    }
  }

  /**
   * Advance the session-sequence gate by the reply's sequence.
   *
   * Main tells us how far its one session order had advanced when it applied
   * the step. A held snapshot — a sibling's, or main's own broadcast, both of
   * which draw from that order — at or below that sequence was broadcast
   * BEFORE the step and still carries the project as it was then; advancing
   * the gate makes its replay a no-op instead of restoring content main has
   * already undone. A push broadcast after the step carries a higher
   * sequence and still applies.
   */
  function gateRendererSequence(reply: MainHistoryReply): void {
    if (typeof reply.sequence === 'number'
      && Number.isSafeInteger(reply.sequence)
      && reply.sequence >= 0) {
      rendererSequence = Math.max(rendererSequence, reply.sequence);
    }
  }

  /**
   * The store's entry point. A second press during the round trip is replayed
   * after it rather than dropped, so holding Ctrl+Z still walks the stack.
   */
  function requestHistoryAction(direction: 'undo' | 'redo'): void {
    if (historyAuthorityFailed()) {
      useProjectStore.getState().recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
      return;
    }
    if (delegating) {
      pendingHistoryAction = direction;
      return;
    }
    const canDelegateRedo = direction === 'redo'
      && options.requestMainHistory !== undefined
      && !controller.canRedo();
    const wantsMain = peekOrigin(direction) !== null || canDelegateRedo;
    // Main history belongs to a particular session document. While its
    // identity is unverified, neither delegate an old shadow id nor let a
    // purely representational group split manufacture fresh author proof.
    // A local undo/redo is still an actual authored action in this window.
    if (wantsMain && useProjectStore.getState().sessionIdentityUnverified) {
      useProjectStore.getState().recordUndoRefusal(direction === 'undo'
        ? 'Cannot undo: the current project identity is not verified. Try again after it synchronizes, or reload the window.'
        : 'Cannot redo: the current project identity is not verified. Try again after it synchronizes, or reload the window.');
      // Only a still-untransmitted view may safely settle against main's
      // authority here. Never retry an authored snapshot or delegate a
      // history step as a side effect of this refused press.
      const pending = pendingLocal;
      if (pending && !cursorAuthorityFailed && stillUnsentIdentityView(pending)) {
        void sendPending(pending).catch((error: unknown) => {
          console.warn('[useEditorSync] Could not settle document identity before history action.', error);
        });
      }
      return;
    }
    // A local write is outstanding, so the stacks the session would order
    // against are about to change. Queue the press behind the push instead of
    // racing it with a snapshot main has not accepted yet.
    if (wantsMain && pendingLocal) {
      pendingHistoryAction = direction;
      return;
    }
    if (!peekOrigin(direction)) {
      // An empty local redo is still worth one question: main owns the merged
      // redo, and may hold a step this window never shadowed - or refuse
      // because newer work has made that step unreachable, which the amber
      // notice then explains.
      if (canDelegateRedo) {
        void delegateHistoryAction(direction);
        return;
      }
      localHistory(direction);
      return;
    }
    void delegateHistoryAction(direction);
  }

  /**
   * Run the press that was queued behind a delegation or a pending push.
   *
   * Cleared before the call so the replayed press queues itself again if it
   * still cannot run, instead of recursing forever.
   */
  function dispatchQueuedHistoryAction(): void {
    if (!pendingHistoryAction) return;
    const next = pendingHistoryAction;
    pendingHistoryAction = null;
    requestHistoryAction(next);
  }

  const ready = (async () => {
    // The session starts out knowing nothing about this window; one report
    // makes its (possibly empty) stacks part of the merged order.
    if (historyAuthorityFailed()) {
      void preserveHardMainHistoryRecovery(controller);
      return;
    }
    if (useProjectStore.getState().sessionIdentityUnverified) return;
    reportHistory();
    if (disposed || !(await ownsTheProject()) || historyAuthorityFailed()) return;
    const initialJson = controller.serialize();
    // An edit that arrived during the pull is already armed and owns the
    // session; a second push would only race it.
    if (pendingLocal) return;
    const initialPending: PendingLocalSync = { json: initialJson };
    pendingLocal = initialPending;
    await pushToMain(initialJson, initialPending);
  })();

  return {
    ready,
    flushPending,
    flushForTimecode,
    dispose: () => {
      if (!disposed && historyAuthorityFailed()) void preserveHardMainHistoryRecovery(controller);
      // Only a known, settled refusal may be retried after remount. An
      // outstanding transport could still succeed and must not be replayed.
      if (!disposed && outstandingTransmissions === 0 && guardedAuthoredRetry
        && !historyAuthorityFailed() && useProjectStore.getState().sessionIdentityUnverified
        && guardedAuthorCurrent(guardedAuthoredRetry)) {
        remountGuardedAuthorRetries.set(controller, guardedAuthoredRetry);
      }
      disposed = true;
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = null;
      pendingHistoryAction = null;
      queuedInboundPushes.length = 0;
      queuedMainPushes.length = 0;
      // Only if it is still ours: a later mount in the same process owns the
      // delegate now, and tearing this one down must not disarm it.
      if (useTimelineStore.getState().delegateHistory === requestHistoryAction) {
        useTimelineStore.setState({ delegateHistory: null });
      }
      offPathReport();
      unsubscribe();
      offApply();
    },
  };
}

/** The live sync for this window, held for callers that must flush before
 * dispatching work main resolves against its mirror (PR #185). One sync is
 * mounted per window; a later mount replaces it and teardown only clears
 * the holder when it is still its own. */
let activeEditorSync: EditorSync | null = null;

/**
 * Settle the armed mirror push now. Resolves immediately when no sync is
 * mounted in this window (detached surfaces that never mount the mirror,
 * tests), so callers can await it unconditionally before dispatching.
 * When a sync is mounted, its outcome is propagated: a flush main refused
 * rejects, so a caller that would dispatch against main's mirror stops and
 * reports instead of resolving a track index against the pre-edit timeline.
 * The snapshot stays eligible for the next edit or flush either way.
 */
export function flushPendingEditorSync(): Promise<void> {
  const controller = useTimelineStore.getState().controller;
  if (hasHardMainHistoryFailure(controller)) {
    return Promise.reject(new Error(hardMainHistoryRecoveryNotice(controller)));
  }
  return activeEditorSync?.flushPending() ?? Promise.resolve();
}

export async function flushTimecodeEditorSync(): Promise<TimecodeDocumentWitness> {
  const controller = useTimelineStore.getState().controller;
  if (hasHardMainHistoryFailure(controller)) {
    throw new Error(hardMainHistoryRecoveryNotice(controller));
  }
  const sync = activeEditorSync;
  if (!sync) throw new Error('The editor session is not ready.');
  const witness = await sync.flushForTimecode();
  if (activeEditorSync !== sync) throw new Error('The editor session changed.');
  return witness;
}

export function useEditorSync() {
  const controller = useTimelineStore((s) => s.controller);
  useEffect(() => {
    const sync = createEditorSync({
      controller,
      pullSessionState,
      pushSnapshot: (payload, filePath, history) =>
        window.palmier.editor.syncState(payload, filePath, history),
      reportHistory: (registration) => window.palmier.editor.reportHistory(registration),
      onApply: (listener) => window.palmier.on('editor:apply-from-main', listener),
      reportSessionPath: (filePath) => window.palmier.project.setSessionPath(filePath),
      requestMainHistory: (direction, mainEntryId) => direction === 'undo'
        ? window.palmier.editor.undo(mainEntryId)
        : window.palmier.editor.redo(mainEntryId),
    });
    activeEditorSync = sync;
    const checkpointBeforeUnload = () => {
      if (hasHardMainHistoryFailure(controller)) void preserveHardMainHistoryRecovery(controller);
    };
    window.addEventListener('beforeunload', checkpointBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', checkpointBeforeUnload);
      sync.dispose();
      if (activeEditorSync === sync) activeEditorSync = null;
    };
  }, [controller]);
}

/**
 * Replace the live controller without creating a command or a sync callback.
 *
 * `editorial` is false for a snapshot that differs from the one in place in
 * nothing but the playhead: adopting a peer's cursor is not unsaved work, so
 * the project stays clean and no recovery snapshot is armed for it.
 */
export function adoptRendererState(project: unknown, editorial = true): void {
  const { controller } = useTimelineStore.getState();
  controller.setProjectSilent(project as never);
  useTimelineStore.getState().syncFromController();
  if (editorial) useProjectStore.getState().markDirty();
}

/**
 * Adopt the session's project into a window that has none of its own.
 *
 * `adoptRendererState` is the silent sibling path; this additionally marks the
 * project store loaded, because a window that adopted the session is no longer
 * on the Welcome screen. `filePath` is the session's record of the document it
 * holds: the project itself does not carry its own path, so this is the only
 * thing that keeps Save pointing at the file after a reload instead of asking
 * for one over a project that is already saved.
 *
 * The seed is deliberately NOT editorial: it restores state this session already
 * held, so marking it dirty would arm the autosave for work the user never did --
 * the same false "Unsaved work found" prompt the playhead fix closed, one path over.
 * Work that was genuinely unsaved before a reload is protected by the recovery
 * snapshot, not by this flag.
 */
function adoptSessionProject(project: Project, filePath: string | null): void {
  adoptRendererState(project, false);
  useProjectStore.setState({
    name: project.name || 'Untitled Project',
    filePath,
    isLoaded: true,
  });
}

/** Adopt a project into the live store + controller as the main-side path. */
function adoptIntoStore(project: unknown, origin?: HistoryEntryOrigin): void {
  const { controller } = useTimelineStore.getState();
  controller.adoptProject(project as never, 'AI edit', origin);
}
