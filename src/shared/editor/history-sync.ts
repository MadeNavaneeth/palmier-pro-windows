/**
 * Cross-process history registration (upstream #331, phase 2a).
 *
 * Each window owns a renderer history; main owns the agent/MCP one. Undo is
 * only correct if the two are ordered, and neither process can see the other's
 * stack. So a window REPORTS its stacks as identity - a local entry by its own
 * id and label, an adopted main step by the main id it shadows - and main
 * lines that report up against its own stack:
 *
 *   - the main entries a window has adopted must be a PREFIX of main's undo
 *     stack, in the same order, because a window adopts main's pushes in the
 *     order main publishes them;
 *   - a local entry on top of the window's stack is a BRANCH: it was applied
 *     after the last main step the window saw, so it is newer than everything
 *     main holds and must be undone first;
 *   - a branch whose base is not main's top is AMBIGUOUS - the local entry was
 *     authored against an older state while main moved on - and is refused
 *     rather than guessed at.
 *
 * The report is a full snapshot, not a stream of transitions: it is
 * idempotent, it survives a lost IPC message (the next report corrects it),
 * and it needs no replay log. `epoch` tells a cleared history apart (a new
 * document), and `instanceId` tells a reloaded window apart from one that
 * merely cleared its stacks - a reload drops the old history without the
 * document changing, and must not be mistaken for a document switch.
 */
import type { HistorySnapshotEntry } from './commands';

/** One window's history, as reported to the session. */
export interface HistoryRegistration {
  /**
   * Identity of the controller instance that produced the snapshot. A change
   * means the window reloaded: its old history is gone but the document is
   * not, so the session must not treat the empty stack as a fresh document.
   */
  instanceId: string;
  /** The history's clear counter; a change means the document changed. */
  epoch: number;
  /** The undo stack, oldest first. */
  undo: HistorySnapshotEntry[];
  /** The redo stack, in array order (the top is the last element). */
  redo: HistorySnapshotEntry[];
  /**
   * Authored writes in this window that no history entry covers (a media
   * import adds assets without a command). The stacks cannot speak for them,
   * so a session that sees one withholds any proof that an undo is safe.
   */
  unhistoryedWrites: number;
}

/** A history stack can never be longer than this in a report we accept. */
const MAX_REPORTED_ENTRIES = 1000;

function narrowEntry(value: unknown): HistorySnapshotEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as {
    kind?: unknown;
    id?: unknown;
    name?: unknown;
    mainEntryId?: unknown;
    mainEntryIds?: unknown;
  };
  if (entry.kind === 'main') {
    if (typeof entry.mainEntryId !== 'number'
      || !Number.isSafeInteger(entry.mainEntryId)
      || entry.mainEntryId < 1) {
      return null;
    }
    // Absent is the pre-grouping single-id form and stays exactly as it was.
    // Present must be a whole ordered group: at least two distinct safe ids.
    // Anything else is refused whole, like every other malformed report,
    // rather than guessed into a single step.
    if (entry.mainEntryIds !== undefined) {
      const group = entry.mainEntryIds;
      if (!Array.isArray(group)
        || group.length < 2
        || group.length > MAX_REPORTED_ENTRIES
        || !group.every((id) => typeof id === 'number'
          && Number.isSafeInteger(id)
          && id >= 1)
        || new Set(group).size !== group.length) {
        return null;
      }
      return {
        kind: 'main',
        mainEntryId: entry.mainEntryId,
        mainEntryIds: [...group] as number[],
      };
    }
    return { kind: 'main', mainEntryId: entry.mainEntryId };
  }
  if (entry.kind === 'local') {
    return typeof entry.id === 'number'
      && Number.isSafeInteger(entry.id)
      && entry.id >= 1
      && typeof entry.name === 'string'
      ? { kind: 'local', id: entry.id, name: entry.name }
      : null;
  }
  return null;
}

function narrowStack(value: unknown): HistorySnapshotEntry[] | null {
  if (!Array.isArray(value) || value.length > MAX_REPORTED_ENTRIES) return null;
  const entries: HistorySnapshotEntry[] = [];
  for (const raw of value) {
    const entry = narrowEntry(raw);
    if (!entry) return null;
    entries.push(entry);
  }
  return entries;
}

/**
 * Narrow one renderer report. Anything malformed is refused whole: a partly
 * understood history would order undo against a stack that does not exist.
 */
export function narrowHistoryRegistration(value: unknown): HistoryRegistration | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as {
    instanceId?: unknown;
    epoch?: unknown;
    undo?: unknown;
    redo?: unknown;
    unhistoryedWrites?: unknown;
  };
  if (typeof candidate.instanceId !== 'string' || candidate.instanceId.length === 0) {
    return null;
  }
  if (typeof candidate.epoch !== 'number'
    || !Number.isSafeInteger(candidate.epoch)
    || candidate.epoch < 0) {
    return null;
  }
  if (typeof candidate.unhistoryedWrites !== 'number'
    || !Number.isSafeInteger(candidate.unhistoryedWrites)
    || candidate.unhistoryedWrites < 0) {
    return null;
  }
  const undo = narrowStack(candidate.undo);
  const redo = narrowStack(candidate.redo);
  if (!undo || !redo) return null;
  return {
    instanceId: candidate.instanceId,
    epoch: candidate.epoch,
    undo,
    redo,
    unhistoryedWrites: candidate.unhistoryedWrites,
  };
}
