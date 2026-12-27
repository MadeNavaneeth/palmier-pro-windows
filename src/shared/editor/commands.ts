/**
 * EditorController command system.
 *
 * Every edit operation is a Command — named, undoable, serializable.
 * The UI, the in-app AI agent, and the MCP server all call the same commands.
 * This is the core design inherited from Palmier Pro.
 */

import type { Project, Clip, Track, Frame, MediaAsset } from '../types/project';
import type { TimelineMarker } from './markers';
import type { Timeline } from '../types/project';
import { effectiveSpeed } from '../media/source-time';

// ─── Timeline scope lens ─────────────────────────────────────────────────────

/**
 * Editing scope for timeline-mutating commands (upstream issue #155 slice 2):
 * `null` addresses the main timeline, otherwise a `Project.timelines` id.
 *
 * Commands that replace clips/tracks/markers carry the scope they ran in, so
 * undo restores the edit exactly where it happened even if the user navigated
 * elsewhere since. The controller coerces its ambient scope after every
 * commit, so a stored scope almost always resolves; when the scope's timeline
 * is gone anyway (flattened away between execute and undo), the command is a
 * no-op rather than resurrecting deleted state.
 */
export type TimelineScopeId = string | null;

/** Read one timeline by scope, assuming the id resolves (controller coerces). */
export function scopeTimeline(project: Project, scope: TimelineScopeId): Timeline {
  if (scope === null) return project.timeline;
  return project.timelines?.[scope] ?? project.timeline;
}

/** True when a scoped write has a live target (main always does). */
export function scopeTimelineExists(project: Project, scope: TimelineScopeId): boolean {
  return scope === null || project.timelines?.[scope] !== undefined;
}

/** Replant one timeline into its scope slot. */
export function replaceScopeTimeline(project: Project, scope: TimelineScopeId, next: Timeline): Project {
  if (scope === null) return { ...project, timeline: next };
  return {
    ...project,
    timelines: { ...(project.timelines ?? {}), [scope]: next },
  };
}

// ─── Command interface ───────────────────────────────────────────────────────

export interface Command {
  readonly name: string;
  execute(project: Project): Project;
  undo(project: Project): Project;
  /** Human-readable description for undo/redo UI */
  describe(): string;
}

// ─── Command History (undo/redo stack) ───────────────────────────────────────

/** One open transaction scope and the commands it has collected so far. */
interface TransactionScope {
  label: string;
  commands: Command[];
}

/**
 * Where a history entry came from, when it was not produced by this history's
 * own command.
 *
 * An entry adopted from the main-process history stands for a step main still
 * owns: main's controller executed the command, and this history holds only a
 * snapshot of the result so the UI has an undoable step. The id belongs to
 * main's history, not this one, and is what lets the UI hand an undo of that
 * step back to the history that can actually reverse it.
 */
export interface HistoryEntryOrigin {
  origin: 'main';
  /** The main-process history entry this adopted step stands for. */
  mainEntryId: number;
  /**
   * Every main entry this adopted step stands for, oldest first, when main
   * collapsed a multi-command turn into the one push this step adopted.
   * mainEntryId is then the last (top) id, so a single-id consumer still
   * names the step this entry settles onto. Absent for a single-command
   * step, which is how every pre-grouping push is still read.
   */
  mainEntryIds?: readonly number[];
}

/**
 * One history entry: the command, plus the project version it was applied at.
 * A command captures its inverse state when it first executes, so that capture
 * only describes the project while nothing else has changed it since.
 *
 * `id` is assigned when the entry is published and never changes, including
 * when undo/redo moves it between the stacks. Main sends the id of the entry a
 * push carried, so a window can name the step it adopted.
 */
interface HistoryEntry {
  id: number;
  command: Command;
  /** `CommandHistory`'s version counter at the moment this entry was applied. */
  version: number;
  /** Set when this entry was adopted from the main-process history. */
  origin?: HistoryEntryOrigin;
}

/**
 * One entry as cross-process identity: the main id it shadows, or its own id
 * and label. The local id of an adopted entry is deliberately not reported:
 * it names a snapshot here, and the step is the main command it stands for.
 */
function entrySnapshot(entry: HistoryEntry): HistorySnapshotEntry {
  if (entry.origin) {
    const group = entry.origin.mainEntryIds;
    return group && group.length >= 2
      ? { kind: 'main', mainEntryId: entry.origin.mainEntryId, mainEntryIds: [...group] }
      : { kind: 'main', mainEntryId: entry.origin.mainEntryId };
  }
  return { kind: 'local', id: entry.id, name: entry.command.name };
}

/**
 * Every main id an entry stands for, oldest first: the whole group for a
 * collapsed turn, or the single id for an ordinary adopted step.
 */
function entryMainIds(entry: HistoryEntry): number[] {
  if (!entry.origin) return [];
  const group = entry.origin.mainEntryIds;
  return group && group.length >= 2 ? [...group] : [entry.origin.mainEntryId];
}

/** Whether this entry stands for the named main entry (a group member counts). */
function entryStandsFor(entry: HistoryEntry, mainEntryId: number): boolean {
  return entryMainIds(entry).includes(mainEntryId);
}

/**
 * Why an undo or redo produced no project.
 *
 * - `empty` — nothing on the stack. The pre-existing "Nothing to undo." case.
 * - `stale` — an entry exists, but the project has been written by something
 *   this history did not do since the entry was applied, so the command's
 *   captured inverse state describes a project that no longer exists.
 * - `blocked` — the entry is not the top of the session's merged history, so
 *   another process's newer step has to be undone first. The refuser supplies
 *   the sentence, because only it knows what is on top.
 */
export type UndoRefusal = 'empty' | 'stale' | 'blocked';

/**
 * One entry of a history stack, in the form cross-process ordering needs.
 *
 * A `local` entry is a command this history owns. A `main` entry is a step
 * this stack only shadows: the command lives in the main-process history and
 * carries its id, so the two stacks can be lined up by identity rather than by
 * position or label.
 */
export type HistorySnapshotEntry =
  | { kind: 'local'; id: number; name: string }
  | { kind: 'main'; mainEntryId: number; mainEntryIds?: number[] };

/**
 * What a tagged main-side push means for a window's shadow stack, from
 * `CommandHistory.reconcileMainEntry`: a new step to adopt, a step main moved
 * back to (settle the ones above), a step main redid (settle it forward), or a
 * stack that cannot follow without guessing.
 */
export type MainEntryReconciliation =
  | { kind: 'published' }
  | { kind: 'undone' }
  | { kind: 'redone' }
  | { kind: 'blocked'; reason: string };

export class CommandHistory {
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private maxSize: number;
  /** Open transaction scopes, outermost first. */
  private scopes: TransactionScope[] = [];
  /**
   * Counts project changes this history did NOT make. A push that replaces the
   * project behind the history's back (`EditorController.setProjectSilent`, the
   * renderer->main mirror) calls `noteForeignWrite`, and every entry applied
   * before that point becomes un-undoable.
   *
   * The counter counts FOREIGN writes only. This history's own commands must
   * not advance it, or popping one entry would immediately stale the one under
   * it and no sequence of undos would ever get past the first.
   */
  private foreignWrites = 0;
  /**
   * Next entry id. Monotonic for the life of the history, like `foreignWrites`:
   * a cleared history must never hand a new entry an id an older adopted step
   * still names, or a stale tag would delegate to the wrong command.
   */
  private nextEntryId = 1;
  /**
   * Counts history transitions that changed what undo/redo can reach: a
   * publish, an applied undo or redo, and a clear. A caller watching a window
   * of activity can diff it to learn how many steps that window contains,
   * which is what tells a single-command push from a collapsed batch.
   */
  private revision = 0;
  /** Why the most recent undo/redo produced nothing, or null if it succeeded. */
  private lastRefusal: UndoRefusal | null = null;
  /** The sentence a `blocked` refusal should be reported with; see `noteBlocked`. */
  private blockedRefusal: string | null = null;
  /**
   * Counts history clears. A cleared history is a new document's history:
   * entry ids keep counting up, so an id from before the clear can never be
   * mistaken for one after it, and a session ledger that orders entries from
   * both documents can tell the two apart.
   */
  private epoch = 0;

  constructor(maxSize = 200) {
    this.maxSize = maxSize;
  }

  /**
   * Execute one command. Outside a transaction it becomes one history entry;
   * inside the innermost open scope it is collected for that scope to publish.
   *
   * `origin` tags the entry as one adopted from the main-process history. It is
   * honored only for a directly published entry: a transaction publishes one
   * grouped command, and a delegation needs a one-to-one entry it can hand
   * back, so an adopted step is never grouped.
   */
  execute(command: Command, project: Project, origin?: HistoryEntryOrigin): Project {
    const result = command.execute(project);
    const scope = this.scopes[this.scopes.length - 1];
    if (scope) scope.commands.push(command);
    else this.publish(command, origin);
    return result;
  }

  /**
   * Open a scope that collects every command executed until it commits and
   * publishes them as ONE history entry named `label`. A transaction groups by
   * construction, so nothing that happens between the grouped commands can
   * change which commands belong to it.
   *
   * Opening a scope while one is already open nests: the inner scope joins the
   * outer one and publishes no entry of its own (see commitTransaction).
   */
  beginTransaction(label: string): void {
    this.scopes.push({ label, commands: [] });
  }

  /**
   * Close the innermost scope.
   *
   * - Outermost scope: its commands become one entry. A scope that collected
   *   NOTHING adds no entry, so a no-op, a refusal, or a fully-clamped action
   *   leaves history untouched. A scope that collected exactly ONE command
   *   publishes that command as-is, because a transaction labels a grouped
   *   action and must not relabel a single domain operation.
   * - Nested scope: joins the outer one. Its commands fold into the parent's
   *   collection, so the user still gets a single undo step, and its own label
   *   is dropped — the outer action names the step.
   */
  commitTransaction(): void {
    const scope = this.scopes.pop();
    if (!scope) return;
    const outer = this.scopes[this.scopes.length - 1];
    if (outer) {
      outer.commands.push(...scope.commands);
      return;
    }
    if (scope.commands.length === 0) return;
    this.publish(
      scope.commands.length === 1
        ? scope.commands[0]
        : new CompositeCommand(scope.commands, scope.label),
    );
  }

  /**
   * Close the innermost scope and publish nothing. Returns the discarded
   * commands in execution order so the caller can restore the project it had
   * before the scope by undoing them in reverse. History is left exactly as it
   * was — no entry, no redo truncation — because nothing was committed.
   *
   * Aborting a nested scope discards only that scope's commands; the outer
   * scope keeps whatever it collected before and after.
   */
  abortTransaction(): Command[] {
    const scope = this.scopes.pop();
    if (!scope) return [];
    const outer = this.scopes[this.scopes.length - 1];
    if (outer) outer.commands.push(...scope.commands);
    return scope.commands;
  }

  /**
   * Publish an entry whose project effect is already in place, without
   * executing it. Used only for a transferred closed branch: the current
   * project already is the branch result, so executing would be a second
   * application. Delegates to publish(), so the entry is versioned against
   * the current foreign-write counter, revision advances, redo is cleared
   * and the cap is trimmed exactly as for any other publish.
   */
  publishExisting(entry: Command, origin?: HistoryEntryOrigin): void {
    this.publish(entry, origin);
  }

  /** Publish one committed history entry, clearing redo and trimming the cap. */
  private publish(entry: Command, origin?: HistoryEntryOrigin): void {
    this.revision += 1;
    this.undoStack.push({
      id: this.nextEntryId++,
      command: entry,
      version: this.foreignWrites,
      ...(origin ? { origin } : {}),
    });
    this.redoStack = []; // clear redo on new action

    // Trim if over max size
    if (this.undoStack.length > this.maxSize) {
      this.undoStack.shift();
    }
  }

  /**
   * Record that the project was replaced by something outside this history —
   * today, the renderer's authoritative mirror arriving through
   * `EditorController.setProjectSilent`. Every entry applied before now holds an
   * inverse state captured from a project that no longer exists, so undo and
   * redo refuse rather than resurrect it.
   *
   * Called only for a write that actually replaced the project. A push that
   * serializes identically to what this history already holds is not a change,
   * and the mirror's own `needsPush` check is what establishes that, so bumping
   * for one would be noise that would refuse an undo for no reason.
   */
  noteForeignWrite(): void {
    this.foreignWrites += 1;
  }

  /** Why the most recent undo/redo produced no project, or null if it applied. */
  lastRefusalReason(): UndoRefusal | null {
    return this.lastRefusal;
  }

  /**
   * `allowStale` is the one way past the version check, and only a caller that
   * can PROVE the entry is current may pass it: the session ledger does when
   * the merged history's top is this entry, meaning every write since was a
   * registered step that has itself been undone. The counter cannot see an
   * undone write, so without the proof a legitimate undo after "edit, then
   * undo the edit" would stay refused forever.
   */
  undo(project: Project, allowStale = false): Project | null {
    const entry = this.undoStack[this.undoStack.length - 1];
    if (!entry) {
      this.lastRefusal = 'empty';
      this.blockedRefusal = null;
      return null;
    }
    // Peek, then refuse, then pop: a refused entry stays where it is, so the
    // refusal neither consumes the stack nor corrupts what is on it. The
    // project is untouched either way, so the entry is still undoable once the
    // project lines up with the version it was applied at again.
    if (!allowStale && entry.version !== this.foreignWrites) {
      this.lastRefusal = 'stale';
      this.blockedRefusal = null;
      return null;
    }
    this.undoStack.pop();
    this.redoStack.push(entry);
    this.revision += 1;
    this.lastRefusal = null;
    this.blockedRefusal = null;
    return entry.command.undo(project);
  }

  /**
   * The redo counterpart of `undo(project, allowStale)`: the same proof - the
   * entry is the top of the merged history - makes the version check
   * redundant, and only the session ledger can supply it.
   */
  redo(project: Project, allowStale = false): Project | null {
    const entry = this.redoStack[this.redoStack.length - 1];
    if (!entry) {
      this.lastRefusal = 'empty';
      this.blockedRefusal = null;
      return null;
    }
    if (!allowStale && entry.version !== this.foreignWrites) {
      this.lastRefusal = 'stale';
      this.blockedRefusal = null;
      return null;
    }
    this.redoStack.pop();
    this.undoStack.push(entry);
    this.revision += 1;
    this.lastRefusal = null;
    this.blockedRefusal = null;
    return entry.command.execute(project);
  }

  /**
   * Record that an undo/redo was refused because the session's merged history
   * has a newer step on top, supplying the sentence to report. The stacks are
   * untouched, exactly as for a `stale` refusal.
   */
  noteBlocked(message: string): void {
    this.lastRefusal = 'blocked';
    this.blockedRefusal = message;
  }

  /** The sentence for the most recent `blocked` refusal, or null. */
  blockedRefusalMessage(): string | null {
    return this.lastRefusal === 'blocked' ? this.blockedRefusal : null;
  }

  /** This history's clear counter; see the field. */
  getEpoch(): number {
    return this.epoch;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  lastCommandName(): string | null {
    const last = this.undoStack[this.undoStack.length - 1];
    return last ? last.command.name : null;
  }

  /** The id of the entry an undo would apply, or null when there is none. */
  undoEntryId(): number | null {
    const entry = this.undoStack[this.undoStack.length - 1];
    return entry ? entry.id : null;
  }

  /** The id of the entry a redo would apply, or null when there is none. */
  redoEntryId(): number | null {
    const entry = this.redoStack[this.redoStack.length - 1];
    return entry ? entry.id : null;
  }

  /** The origin of the entry an undo would apply, or null for a local command. */
  undoOrigin(): HistoryEntryOrigin | null {
    return this.undoStack[this.undoStack.length - 1]?.origin ?? null;
  }

  /** The origin of the entry a redo would apply, or null for a local command. */
  redoOrigin(): HistoryEntryOrigin | null {
    return this.redoStack[this.redoStack.length - 1]?.origin ?? null;
  }

  /**
   * Move the top undo entry to the redo stack WITHOUT executing it, for an undo
   * that was performed in the main-process history instead.
   *
   * The entry is kept rather than discarded so the UI's redo can hand the step
   * back to main as well: main's redo stack now holds the command this entry
   * stands for, and dropping the entry here would leave the UI unable to redo
   * what it just undid.
   */
  settleDelegatedUndo(): void {
    const entry = this.undoStack.pop();
    if (!entry) return;
    this.redoStack.push(entry);
    // A transition like any other: what undo/redo can reach has changed, and
    // a watcher diffing the revision must see it even though no project
    // changed and nothing notified.
    this.revision += 1;
  }

  /** The redo counterpart of `settleDelegatedUndo`. */
  settleDelegatedRedo(): void {
    const entry = this.redoStack.pop();
    if (!entry) return;
    this.undoStack.push(entry);
    this.revision += 1;
  }

  /**
   * Replace the group entry at an index with one single-id entry per member,
   * sharing its snapshot command. The singles are only ever settled or
   * delegated, never locally undone (a press with no main channel keeps the
   * whole group and takes the local snapshot undo instead), so sharing the
   * command cannot resurrect a wrong intermediate state. Undo order keeps
   * the oldest member first; redo order reverses it, so the first member is
   * the redo top main would replay next.
   */
  private expandGroupAt(stack: HistoryEntry[], index: number, redoOrder: boolean): void {
    const entry = stack[index]!;
    const ids = entryMainIds(entry);
    if (ids.length < 2) return;
    const singles: HistoryEntry[] = ids.map((mainEntryId) => ({
      id: this.nextEntryId++,
      command: entry.command,
      version: entry.version,
      origin: { origin: 'main' as const, mainEntryId },
    }));
    stack.splice(index, 1, ...(redoOrder ? singles.reverse() : singles));
  }

  /**
   * Expand the top group entry of a stack into single-id entries so a
   * whole-group delegation can address main one member at a time, in
   * delegation order (undo: top member first; redo: first member first).
   * Returns those ids, or null when the top entry is not a group. One stack
   * rewrite is one revision, so a watcher reporting the stacks sees the
   * singles replace the group before the first delegated call is made.
   */
  splitTopMainGroup(direction: 'undo' | 'redo'): number[] | null {
    const stack = direction === 'undo' ? this.undoStack : this.redoStack;
    const topIndex = stack.length - 1;
    const top = stack[topIndex];
    if (!top?.origin?.mainEntryIds || top.origin.mainEntryIds.length < 2) return null;
    const ids = [...top.origin.mainEntryIds];
    this.expandGroupAt(stack, topIndex, direction === 'redo');
    this.revision += 1;
    return direction === 'undo' ? ids.reverse() : ids;
  }

  /**
   * Fold the top singles of the stack a completed group delegation settled
   * onto back into one group entry, so the reverse press is again one whole
   * group step. For an undo delegation the settled singles sit on redo in
   * delegation order; for a redo delegation they sit on undo in group
   * order. The fold is exact or nothing: any entry mismatch leaves the
   * singles in place, which remain a consistent, delegable representation.
   * Returns the group ids, or null when the top singles are not this group.
   */
  collapseTopMainGroup(direction: 'undo' | 'redo', ascendingIds: readonly number[]): number[] | null {
    const stack = direction === 'undo' ? this.redoStack : this.undoStack;
    if (ascendingIds.length < 2 || stack.length < ascendingIds.length) return null;
    const expectedSegment = direction === 'undo'
      ? [...ascendingIds].reverse()
      : [...ascendingIds];
    const segment = stack.slice(stack.length - ascendingIds.length);
    const matches = segment.every((entry, index) => (
      entry.origin !== undefined
      && !entry.origin.mainEntryIds
      && entry.origin.mainEntryId === expectedSegment[index]
    ));
    if (!matches) return null;
    const [first] = segment;
    const groupEntry: HistoryEntry = {
      id: this.nextEntryId++,
      command: first!.command,
      version: first!.version,
      origin: {
        origin: 'main',
        mainEntryId: ascendingIds[ascendingIds.length - 1]!,
        mainEntryIds: [...ascendingIds],
      },
    };
    stack.splice(stack.length - ascendingIds.length, ascendingIds.length, groupEntry);
    this.revision += 1;
    return [...ascendingIds];
  }

  /**
   * Fold the top singles of the stack a group was split on back into the
   * group entry itself, undoing a split whose history report never reached
   * main: the ledger still shows the group, so the restored entry is the
   * stack both sides agree on. Exact-segment or nothing, like the collapse
   * above. Returns the group ids, or null when the top singles are not
   * this group in split order.
   */
  restoreTopMainGroup(direction: 'undo' | 'redo', ascendingIds: readonly number[]): number[] | null {
    const stack = direction === 'undo' ? this.undoStack : this.redoStack;
    if (ascendingIds.length < 2 || stack.length < ascendingIds.length) return null;
    const expectedSegment = direction === 'undo'
      ? [...ascendingIds]
      : [...ascendingIds].reverse();
    const segment = stack.slice(stack.length - ascendingIds.length);
    const matches = segment.every((entry, index) => (
      entry.origin !== undefined
      && !entry.origin.mainEntryIds
      && entry.origin.mainEntryId === expectedSegment[index]
    ));
    if (!matches) return null;
    const [first] = segment;
    const groupEntry: HistoryEntry = {
      id: this.nextEntryId++,
      command: first!.command,
      version: first!.version,
      origin: {
        origin: 'main',
        mainEntryId: ascendingIds[ascendingIds.length - 1]!,
        mainEntryIds: [...ascendingIds],
      },
    };
    stack.splice(stack.length - ascendingIds.length, ascendingIds.length, groupEntry);
    this.revision += 1;
    return [...ascendingIds];
  }

  /**
   * Line this shadow stack up with a main-side transition onto `mainEntryId`,
   * instead of appending yet another snapshot of it.
   *
   * A main push is not always a new step. After an agent undo, main pushes the
   * project of the step it moved back to, tagged with that step's id - and
   * this stack may already hold that entry with the undone ones above it.
   * Appending it again would give `[A, B, A]` against main's `[A]`, which no
   * prefix check can ever reconcile. So:
   *
   * - the id is in the undo stack: main moved BACK to it. Every step above it
   *   is moved to redo, in main's redo order, ready for a delegated redo.
   * - the id is on top of the redo stack: main moved FORWARD onto it. It moves
   *   back to undo.
   * - neither: a genuinely new step, adopted as one entry by the caller.
   *
   * Refused when a local step sits above the target (its inverse belongs to
   * this window's project, not to main's transition) or when the id is buried
   * in redo (main redid under newer undone steps).
   */
  reconcileMainEntry(mainEntryId: number): MainEntryReconciliation {
    let undoIndex = -1;
    for (let i = this.undoStack.length - 1; i >= 0; i -= 1) {
      if (entryStandsFor(this.undoStack[i]!, mainEntryId)) {
        undoIndex = i;
        break;
      }
    }
    if (undoIndex !== -1) {
      let above = this.undoStack.slice(undoIndex + 1);
      if (above.some((entry) => !entry.origin)) {
        return {
          kind: 'blocked',
          reason: 'Cannot adopt the main process step: newer local edits sit above it '
            + 'in this window.',
        };
      }
      // Main moved back onto a member below a group top. The merged-order
      // guard refuses that transition while the group is this window top step,
      // so reaching it means a report raced the undo; either way the shadow
      // must follow main exactly. Expanding the group into singles first lets
      // the members above the target settle to redo individually, in main
      // order, instead of stranding the whole group on the wrong stack.
      const found = this.undoStack[undoIndex]!;
      const foundIds = entryMainIds(found);
      if (foundIds.length > 1 && foundIds[foundIds.length - 1] !== mainEntryId) {
        const targetOffset = foundIds.indexOf(mainEntryId);
        this.expandGroupAt(this.undoStack, undoIndex, false);
        undoIndex += targetOffset;
        above = this.undoStack.slice(undoIndex + 1);
      }
      // Top first, so the redo stack keeps main's LIFO order.
      for (let i = above.length - 1; i >= 0; i -= 1) this.redoStack.push(above[i]!);
      this.undoStack.length = undoIndex + 1;
      this.revision += above.length;
      return { kind: 'undone' };
    }
    let redoIndex = -1;
    for (let i = this.redoStack.length - 1; i >= 0; i -= 1) {
      if (entryStandsFor(this.redoStack[i]!, mainEntryId)) {
        redoIndex = i;
        break;
      }
    }
    if (redoIndex !== -1) {
      // A group on redo expands to singles in redo order (first member on
      // top) before the buried-check below, for the same reason as the undo
      // expansion above: main can only have redone onto the first member, and
      // any other member is then correctly buried under newer undone steps.
      const foundRedo = this.redoStack[redoIndex]!;
      const foundRedoIds = entryMainIds(foundRedo);
      if (foundRedoIds.length > 1
        && (mainEntryId !== foundRedoIds[0]
          || redoIndex !== this.redoStack.length - 1)) {
        return {
          kind: 'blocked',
          reason: 'Cannot adopt the main process redo: newer undone steps sit above it '
            + 'in this window.',
        };
      }
      if (foundRedoIds.length > 1) {
        this.expandGroupAt(this.redoStack, redoIndex, true);
        // The first member is now the top single of the expanded segment.
        redoIndex += foundRedoIds.length - 1;
      }
      if (redoIndex !== this.redoStack.length - 1) {
        return {
          kind: 'blocked',
          reason: 'Cannot adopt the main process redo: newer undone steps sit above it '
            + 'in this window.',
        };
      }
      this.undoStack.push(this.redoStack.pop()!);
      this.revision += 1;
      return { kind: 'redone' };
    }
    return { kind: 'published' };
  }

  /**
   * Discard only incompatible main-process shadows after an authoritative
   * same-document witness. Never split a retained group, invent an entry,
   * or discard/move an authored local command. The witness is bottom-first
   * on both stacks; a redo group's IDs are in replay (oldest-first) order,
   * so compare each group from the top of the authoritative redo.
   *
   * A shorter undo prefix or redo suffix is safe: the actual commands stay
   * in main. This is not a document clear and must not advance the epoch.
   */
  pruneMainShadowsToWitness(undo: readonly number[], redo: readonly number[]): boolean {
    if ([...this.undoStack, ...this.redoStack].some(entry => !entry.origin)) return false;

    let undoKeep = 0, undoOffset = 0;
    for (const entry of this.undoStack) {
      const ids = entryMainIds(entry);
      if (!ids.every((id, i) => undo[undoOffset + i] === id)) break;
      undoKeep += 1;
      undoOffset += ids.length;
    }

    let redoStart = this.redoStack.length, redoOffset = redo.length - 1;
    while (redoStart > 0) {
      const ids = entryMainIds(this.redoStack[redoStart - 1]!);
      if (!ids.every((id, i) => redo[redoOffset - i] === id)) break;
      redoStart -= 1;
      redoOffset -= ids.length;
    }

    if (undoKeep !== this.undoStack.length || redoStart !== 0) {
      this.undoStack = this.undoStack.slice(0, undoKeep);
      this.redoStack = this.redoStack.slice(redoStart);
      this.revision += 1;
    }
    return true;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.revision += 1;
    this.epoch += 1;
    this.lastRefusal = null;
    this.blockedRefusal = null;
    // Dropping the stacks is what makes a cleared history safe, but the counter
    // only ever moves forward so an entry can never match a pre-clear version.
    this.foreignWrites += 1;
  }

  /** Monotonic count of history transitions; see the field. */
  getRevision(): number {
    return this.revision;
  }

  /**
   * The id the next published entry will receive. Emission diffs a burst
   * against this baseline so a replayed (redone) entry, whose id was
   * allocated before the burst, can never be stamped as a newly published
   * group member.
   */
  peekNextEntryId(): number {
    return this.nextEntryId;
  }

  /**
   * The undo stack as identity, oldest first: local entries by their own id,
   * adopted main steps by the main id they shadow. This is what a renderer
   * reports so the session can line the two histories up.
   */
  historySnapshot(): HistorySnapshotEntry[] {
    return this.undoStack.map((entry) => entrySnapshot(entry));
  }

  /** The redo stack as identity, bottom first (the order the array holds). */
  redoSnapshot(): HistorySnapshotEntry[] {
    return this.redoStack.map((entry) => entrySnapshot(entry));
  }
}

// ─── Concrete Commands ───────────────────────────────────────────────────────

export class AddClipCommand implements Command {
  readonly name = 'addClip';
  constructor(private clip: Clip, private scopeId: TimelineScopeId = null) {}

  execute(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, {
        ...timeline,
        clips: [...timeline.clips, this.clip],
      }),
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, {
        ...timeline,
        clips: timeline.clips.filter((c) => c.id !== this.clip.id),
      }),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return `Add clip "${this.clip.label || this.clip.id}"`;
  }
}

export class AddMediaAndClipsCommand implements Command {
  readonly name = 'addMediaAndClips';
  private readonly mediaIds: Set<string>;
  private readonly clipIds: Set<string>;
  private readonly trackIds: Set<string>;

  constructor(
    private media: MediaAsset[],
    private clips: Clip[],
    private label: string,
    private tracks: Track[] = [],
    private scopeId: TimelineScopeId = null,
  ) {
    this.mediaIds = new Set(media.map((asset) => asset.id));
    this.clipIds = new Set(clips.map((clip) => clip.id));
    this.trackIds = new Set(tracks.map((track) => track.id));
  }

  execute(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    const scoped = replaceScopeTimeline(project, this.scopeId, {
      ...timeline,
      tracks: [
        ...timeline.tracks.filter((track) => !this.trackIds.has(track.id)),
        ...this.tracks,
      ],
      clips: [
        ...timeline.clips.filter((clip) => !this.clipIds.has(clip.id)),
        ...this.clips,
      ],
    });
    return {
      ...scoped,
      media: [
        ...project.media.filter((asset) => !this.mediaIds.has(asset.id)),
        ...this.media,
      ],
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    const scoped = replaceScopeTimeline(project, this.scopeId, {
      ...timeline,
      tracks: timeline.tracks.filter((track) => !this.trackIds.has(track.id)),
      clips: timeline.clips.filter((clip) => !this.clipIds.has(clip.id)),
    });
    return {
      ...scoped,
      media: project.media.filter((asset) => !this.mediaIds.has(asset.id)),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return this.label;
  }
}

export class RemoveClipCommand implements Command {
  readonly name = 'removeClip';
  private removedClip: Clip | null = null;

  constructor(private clipId: string) {}

  execute(project: Project): Project {
    this.removedClip = project.timeline.clips.find((c) => c.id === this.clipId) || null;
    return {
      ...project,
      timeline: {
        ...project.timeline,
        clips: project.timeline.clips.filter((c) => c.id !== this.clipId),
      },
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!this.removedClip) return project;
    return {
      ...project,
      timeline: {
        ...project.timeline,
        clips: [...project.timeline.clips, this.removedClip],
      },
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return `Remove clip "${this.clipId}"`;
  }
}

export class MoveClipCommand implements Command {
  readonly name = 'moveClip';
  private previousStartFrame: Frame = 0;
  private previousTrackId: string = '';

  constructor(
    private clipId: string,
    private newStartFrame: Frame,
    private newTrackId?: string,
  ) {}

  execute(project: Project): Project {
    const clips = project.timeline.clips.map((c) => {
      if (c.id !== this.clipId) return c;
      this.previousStartFrame = c.startFrame;
      this.previousTrackId = c.trackId;
      return {
        ...c,
        startFrame: this.newStartFrame,
        trackId: this.newTrackId || c.trackId,
      };
    });
    return { ...project, timeline: { ...project.timeline, clips }, updatedAt: new Date().toISOString() };
  }

  undo(project: Project): Project {
    const clips = project.timeline.clips.map((c) => {
      if (c.id !== this.clipId) return c;
      return { ...c, startFrame: this.previousStartFrame, trackId: this.previousTrackId };
    });
    return { ...project, timeline: { ...project.timeline, clips }, updatedAt: new Date().toISOString() };
  }

  describe(): string {
    return `Move clip to frame ${this.newStartFrame}`;
  }
}

/**
 * Timeline length, in frames, of a trim window `[inPoint, outPoint)`.
 *
 * `inPoint`/`outPoint` are SOURCE frames while `durationFrames` is a TIMELINE
 * length, and the shared source-time model relates them by the clip's speed:
 * source time advances `speed` frames per timeline frame
 * (`sourceOffset = inPoint + (timelineFrame - startFrame) * speed`), which is
 * why `setClipSpeed` writes the window as
 * `outPoint = inPoint + round(durationFrames * speed)`. Reading the span
 * straight off the window is that relation inverted with the `speed` term
 * missing, so a 2x clip trimmed to a 60-frame source window came out 60
 * timeline frames long -- twice the material the window names, and twice the
 * length preview, ripple and export were told to reserve for it. Dividing by
 * the clip's own speed is the inverse of the write, so a trimmed clip still
 * satisfies `outPoint - inPoint === round(durationFrames * speed)` whatever
 * the speed, and at speed 1 it is the span unchanged.
 *
 * The window is the input and the length is derived from it: the caller asked
 * for a source range, so the timeline length is a consequence of that range
 * and of the clip's speed, never a value read back off the old length or
 * carried in from outside.
 *
 * A COMPOUND is the one exemption, and it is a type contract rather than an
 * exception: its window is a range of NESTED-timeline frames that maps 1:1
 * onto its own duration (compound validation requires
 * `durationFrames === outPoint - inPoint`, and `setClipSpeed` refuses the type
 * outright), so its window length already is a timeline length.
 *
 * The floor of 1 frame is the speed-aware form of the "out point is at least
 * one frame past the in point" rule callers establish when they clamp
 * `outPoint`: a span of one source frame on a 4x clip is still one timeline
 * frame, and a clip may not be trimmed out of existence.
 */
export function trimWindowDurationFrames(clip: Clip, inPoint: Frame, outPoint: Frame): Frame {
  const speed = clip.type === 'compound' ? 1 : effectiveSpeed(clip.speed);
  return Math.max(1, Math.round((outPoint - inPoint) / speed));
}

export class TrimClipCommand implements Command {
  readonly name = 'trimClip';
  private prevIn: Frame = 0;
  private prevOut: Frame = 0;
  private prevDuration: Frame = 0;

  constructor(
    private clipId: string,
    private newInPoint: Frame,
    private newOutPoint: Frame,
  ) {}

  execute(project: Project): Project {
    const clips = project.timeline.clips.map((c) => {
      if (c.id !== this.clipId) return c;
      this.prevIn = c.inPoint;
      this.prevOut = c.outPoint;
      this.prevDuration = c.durationFrames;
      return {
        ...c,
        inPoint: this.newInPoint,
        outPoint: this.newOutPoint,
        // Recomputed here, from the live clip's speed, rather than stored in
        // the constructor: the constructor is handed the window before it has
        // seen the project, so any length it carried would be a guess at the
        // speed the clip is edited at. See `trimWindowDurationFrames`.
        durationFrames: trimWindowDurationFrames(c, this.newInPoint, this.newOutPoint),
      };
    });
    return { ...project, timeline: { ...project.timeline, clips }, updatedAt: new Date().toISOString() };
  }

  undo(project: Project): Project {
    const clips = project.timeline.clips.map((c) => {
      if (c.id !== this.clipId) return c;
      return { ...c, inPoint: this.prevIn, outPoint: this.prevOut, durationFrames: this.prevDuration };
    });
    return { ...project, timeline: { ...project.timeline, clips }, updatedAt: new Date().toISOString() };
  }

  describe(): string {
    return `Trim clip [${this.newInPoint}–${this.newOutPoint}]`;
  }
}

export class AddTrackCommand implements Command {
  readonly name = 'addTrack';
  constructor(private track: Track, private scopeId: TimelineScopeId = null) {}

  execute(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, {
        ...timeline,
        tracks: [...timeline.tracks, this.track],
      }),
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, {
        ...timeline,
        tracks: timeline.tracks.filter((t) => t.id !== this.track.id),
      }),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return `Add track "${this.track.name}"`;
  }
}

/**
 * Apply a pre-resolved set of clip replacements in one undoable step.
 *
 * This is the single command behind every clip-property edit — blend mode,
 * opacity, fades — whether the edit targets one clip or a whole selection.
 * Windows translation of upstream PR #419 ("batch bulk clip property
 * mutations"): the caller resolves each target clip once, then execute/undo
 * touch the clip array in a single pass instead of running one linear search
 * per clip per property.
 *
 * Clips outside the edit are passed through by reference, so restyling three
 * clips does not invalidate every other clip for React consumers.
 */
export class SetClipPropertiesCommand implements Command {
  readonly name = 'setClipProperties';
  private previousClips = new Map<string, Clip>();
  private captured = false;

  constructor(
    private nextClips: Map<string, Clip>,
    private label: string,
    private scopeId: TimelineScopeId = null,
  ) {}

  execute(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    if (!this.captured) {
      for (const clip of timeline.clips) {
        if (this.nextClips.has(clip.id)) this.previousClips.set(clip.id, clip);
      }
      this.captured = true;
    }
    return this.replace(project, this.nextClips);
  }

  undo(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    return this.replace(project, this.previousClips);
  }

  private replace(project: Project, source: Map<string, Clip>): Project {
    const timeline = scopeTimeline(project, this.scopeId);
    const clips = timeline.clips.map((clip) => source.get(clip.id) ?? clip);
    return {
      ...replaceScopeTimeline(project, this.scopeId, { ...timeline, clips }),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return this.label;
  }
}





/**
 * Replace the entire timeline clip array in one undoable step.
 * Used for complex multi-clip transforms (ripple, silence removal) where
 * tracking individual deltas is error-prone; snapshotting the clips array is
 * simple and correct, and the arrays are small.
 */
/**
 * Several commands presented as one history entry, so a batch tool call is
 * one undo step. Sub-commands keep their captured state from the live run;
 * undo replays them in reverse, redo re-executes them in order.
 */
export class CompositeCommand implements Command {
  readonly name = 'composite';

  constructor(
    private readonly commands: Command[],
    private readonly label: string,
  ) {}

  execute(project: Project): Project {
    return this.commands.reduce((state, command) => command.execute(state), project);
  }

  undo(project: Project): Project {
    return [...this.commands].reverse().reduce((state, command) => command.undo(state), project);
  }

  describe(): string {
    return this.label;
  }
}

export class ReplaceClipsCommand implements Command {
  readonly name = 'replaceClips';
  private previousClips: Clip[] = [];
  private captured = false;

  constructor(
    private nextClips: Clip[],
    private label: string,
    private scopeId: TimelineScopeId = null,
  ) {}

  execute(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    if (!this.captured) {
      this.previousClips = scopeTimeline(project, this.scopeId).clips;
      this.captured = true;
    }
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, { ...timeline, clips: this.nextClips }),
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, { ...timeline, clips: this.previousClips }),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return this.label;
  }
}

/**
 * Replace the track array in one undoable step. Track header toggles use the
 * same command history as timeline edits, so UI, Agent, and MCP state cannot
 * diverge.
 */
export class ReplaceTracksCommand implements Command {  readonly name = 'replaceTracks';
  private previousTracks: Track[] = [];
  private captured = false;

  constructor(
    private nextTracks: Track[],
    private label: string,
    private scopeId: TimelineScopeId = null,
  ) {}

  execute(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    if (!this.captured) {
      this.previousTracks = scopeTimeline(project, this.scopeId).tracks;
      this.captured = true;
    }
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, { ...timeline, tracks: this.nextTracks }),
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    return {
      ...replaceScopeTimeline(project, this.scopeId, { ...timeline, tracks: this.previousTracks }),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return this.label;
  }
}


/**
 * Replace the entire project in one undoable step. Used when the renderer
 * adopts an edit produced by the AI agent / MCP server (which runs against
 * the main-process controller), so agent edits appear as a single reversible
 * action in the UI's undo history.
 */
export class ReplaceProjectCommand implements Command {
  readonly name = 'replaceProject';
  private previousProject: Project | null = null;

  constructor(
    private nextProject: Project,
    private label: string,
  ) {}

  execute(project: Project): Project {
    if (this.previousProject === null) {
      this.previousProject = project;
    }
    return this.nextProject;
  }

  undo(_project: Project): Project {
    return this.previousProject!;
  }

  describe(): string {
    return this.label;
  }
}

/**
 * Materialize one closed window's already-applied branch as a single main
 * history step. Both snapshots are fixed at construction: undo returns the
 * project as it was before the branch's first step, and execute (redo)
 * returns the branch result. Publishing never executes it first, because
 * the current project already is the branch result.
 */
export class TransferredBranchCommand implements Command {
  readonly name = 'transferredBranch';

  constructor(
    private beforeProject: Project,
    private branchProject: Project,
    private label: string,
  ) {}

  execute(_project: Project): Project {
    return this.branchProject;
  }

  undo(_project: Project): Project {
    return this.beforeProject;
  }

  describe(): string {
    return this.label;
  }
}

/**
 * Replace one media asset entry in one undoable step — the offline-relink
 * primitive (upstream EditorViewModel+Relink): only the repointed asset's
 * path-bearing entry changes; every other asset passes through by reference.
 */
export class ReplaceMediaCommand implements Command {
  readonly name = 'replaceMedia';
  private previousAsset: MediaAsset | null = null;
  private captured = false;

  constructor(
    private nextAsset: MediaAsset,
    private label: string,
  ) {}

  execute(project: Project): Project {
    if (!this.captured) {
      this.previousAsset =
        project.media.find((asset) => asset.id === this.nextAsset.id) ?? null;
      this.captured = true;
    }
    return {
      ...project,
      media: project.media.map((asset) =>
        asset.id === this.nextAsset.id ? this.nextAsset : asset,
      ),
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!this.previousAsset) return project;
    return {
      ...project,
      media: project.media.map((asset) =>
        asset.id === this.previousAsset!.id ? this.previousAsset! : asset,
      ),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return this.label;
  }
}

/**
 * Replace the timeline marker array in one undoable step
 * (upstream PR #542). Snapshotting the whole array mirrors upstream's
 * `registerTimelineMarkerSwap`: markers are few, and whole-array swap makes
 * create/update/delete mixes trivially reversible.
 */
export class ReplaceMarkersCommand implements Command {
  readonly name = 'replaceMarkers';
  private previousMarkers: TimelineMarker[] | undefined;
  private captured = false;

  constructor(
    private nextMarkers: TimelineMarker[],
    private label: string,
    private scopeId: TimelineScopeId = null,
  ) {}

  execute(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline = scopeTimeline(project, this.scopeId);
    if (!this.captured) {
      this.previousMarkers = timeline.markers;
      this.captured = true;
    }
    return {
      ...replaceScopeTimeline(project, this.scopeId, { ...timeline, markers: this.nextMarkers }),
      updatedAt: new Date().toISOString(),
    };
  }

  undo(project: Project): Project {
    if (!scopeTimelineExists(project, this.scopeId)) return project;
    const timeline: Timeline = { ...scopeTimeline(project, this.scopeId), markers: this.previousMarkers };
    if (this.previousMarkers === undefined) delete timeline.markers;
    return {
      ...replaceScopeTimeline(project, this.scopeId, timeline),
      updatedAt: new Date().toISOString(),
    };
  }

  describe(): string {
    return this.label;
  }
}


