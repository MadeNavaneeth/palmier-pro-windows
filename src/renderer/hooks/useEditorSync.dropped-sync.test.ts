/**
 * A push this window refused is a real loss, and it used to be a silent one.
 *
 * The defect these pin: when a local write was outstanding, an inbound main push
 * was discarded outright and main's reply had already reported it landed. So an
 * agent turn could finish with its transcript reading "done" while the edit was
 * in neither the window nor the session, with no notice anywhere.
 *
 * Sequencing the two is now the behaviour under test: a main push arriving
 * behind a pending local write is HELD, and when the write settles the
 * acknowledgement sequence orders them. A held push sequenced after the
 * acknowledgement was broadcast from a project that already includes the local
 * edit, so it applies; one at or below it was superseded by the accepted local
 * write, and a seq-absent one cannot be ordered at all, so those two are
 * refused AT DRAIN — reported through this same record, deferred rather than
 * immediate. What is pinned here is that the loss is still REPORTED, at drain
 * time, and never that a superseded or unorderable push quietly applies.
 *
 * The over-warning half matters as much as the reporting half: this notice
 * shares a channel with media errors and the GPU notice, so a rule that fires
 * on an echo, a no-op, or a cursor move would spend the one channel the user
 * has for "something went wrong" on nothing. Those cases are pinned silent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject, type Project } from '../../shared/types/project';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';
import { droppedSyncNotice } from '../components/DroppedSyncNotice';
import { createEditorSync, type EditorSync } from './useEditorSync';

/** Same value as useEditorSync. */
const PUSH_DEBOUNCE_MS = 300;

interface Mounted {
  sync: EditorSync;
  pushes: string[];
  /** Project paths this window reported to the session, in order. */
  reports: Array<string | null>;
  apply: (payload: unknown, metadata?: unknown) => void;
}

/** One session's acceptance counter, exactly like main's per-session sequence. */
let sessionSequence = 0;

function mount(): Mounted {
  const pushes: string[] = [];
  const reports: Array<string | null> = [];
  const listeners: Array<(payload: unknown, metadata?: unknown) => void> = [];
  const sync = createEditorSync({
    controller: useTimelineStore.getState().controller,
    pullSessionState: async () => ({ project: null, filePath: null }),
    pushSnapshot: async (payload, _filePath) => {
      pushes.push(payload);
      return { success: true, sequence: ++sessionSequence };
    },
    onApply: (listener) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
    reportSessionPath: async (filePath) => {
      reports.push(filePath);
      return { success: true };
    },
  });
  return {
    sync,
    pushes,
    reports,
    apply: (payload, metadata) => {
      for (const listener of [...listeners]) listener(payload, metadata);
    },
  };
}

function controller(): EditorController {
  return useTimelineStore.getState().controller;
}

/**
 * A real edit, which is what leaves a local write outstanding.
 *
 * The blend mode is a parameter because a SECOND call with the same value is a
 * no-op: the controller returns without publishing, so nothing arms the
 * debounce and the next inbound push is adopted instead of refused. That is
 * worth knowing, and worth not tripping over while testing refusals.
 */
function edit(blendMode: 'multiply' | 'screen' = 'multiply'): void {
  expect(controller().setClipBlendMode(controller().getClips()[0].id, blendMode)).toBe(true);
}

/**
 * The line the user is shown, or null when there is nothing to show.
 *
 * Derived from the record rather than read off a channel, because that is how
 * `DroppedSyncNotice` gets it: a test that read a string some other component
 * had set would pass while the notice rendered nothing.
 */
function notice(): string | null {
  const open = conflict();
  return open ? droppedSyncNotice(open) : null;
}

function conflict() {
  return useProjectStore.getState().droppedSync;
}

function savedProject(): Project {
  const staged = new EditorController(createEmptyProject('Reported'));
  staged.addClip({ assetId: 'asset-1', trackId: 'v1', startFrame: 30, durationFrames: 90 });
  return staged.getProject();
}

/** Main's payload for a real agent edit: one clip moved, everything else the same. */
function agentEdit(baseline: Project, startFrame: number): string {
  const agent = new EditorController(baseline);
  agent.moveClip(agent.getClips()[0].id, startFrame);
  return JSON.stringify(agent.getProject());
}

let baseline: Project;

beforeEach(() => {
  vi.useFakeTimers();
  sessionSequence = 0;
  baseline = savedProject();
  controller().loadProject(baseline);
  useProjectStore.setState({
    name: 'Reported',
    filePath: 'C:\\projects\\reported.vproj',
    isLoaded: true,
    hasUnsavedChanges: false,
    droppedSync: null,
  });
});

afterEach(() => {
  vi.useRealTimers();
  useProjectStore.setState({ droppedSync: null });
});

describe('a refused push is reported', () => {
  it('records the conflict and shows the user why their agent edit is missing', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    // The user is mid-edit, so a local write is outstanding...
    edit();
    // ...and the agent's edit lands inside that window. It carries no
    // sequence, so it cannot be ordered against the local write: held behind
    // it, and refused at drain.
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit' });

    // Held, not yet refused: neither applied nor reported while the local
    // write is still outstanding.
    expect(conflict()).toBeNull();
    expect(controller().getClips()[0].startFrame).toBe(30);

    // Drained when the local write settles, and Recorded there: main's own
    // verdict, plus a count so a multi-tool turn's worth of losses is not
    // reported as one.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(conflict()).toEqual({ kind: 'edit', dropped: 1 });

    // And said in the app's existing notice words: what was lost, the cause,
    // and the only recovery that exists (the agent can produce it again).
    expect(notice()).toBe(
      'An agent change was not applied — you were editing when it arrived, so it '
      + 'was discarded. Ask the agent to try again.',
    );
    // The things it must not say. A "sync failed" frame would blame a delivery
    // that in fact succeeded, and a "recoverable" claim would promise a copy
    // that does not exist: the payload is deliberately not kept.
    expect(notice()).not.toMatch(/failed/i);
    expect(notice()).not.toMatch(/recover|saved|undo/i);

    window.sync.dispose();
  });

  it('counts a whole agent turn rather than reporting it as one change', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    // Main collapses a multi-tool turn into one push per 30ms window, so a turn
    // that ran to completion while the user kept typing produces several.
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit' });
    window.apply(agentEdit(baseline, 400), { source: 'main', kind: 'edit' });
    window.apply(agentEdit(baseline, 500), { source: 'main', kind: 'edit' });

    // All three are held behind the one local write, then refused together
    // when it settles and the drain reaches them.
    expect(conflict()).toBeNull();
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(conflict()).toEqual({ kind: 'edit', dropped: 3 });
    expect(notice()).toContain('3 agent changes were not applied');

    window.sync.dispose();
  });

  it('reports an untagged push as the edit it might be', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    // No tag at all: the same conservative default the adoption path applies
    // when it takes an untagged push as one undoable step.
    edit();
    window.apply(agentEdit(baseline, 300), undefined);

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(conflict()).toEqual({ kind: 'edit', dropped: 1 });
    expect(notice()).toContain('An agent change was not applied');

    window.sync.dispose();
  });

  it('STILL DISCARDS a seq-absent push at drain, so this cannot quietly become a rebase', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit' });

    // The agent's clip position is in neither the window while held...
    expect(controller().getClips()[0].startFrame).toBe(30);
    // ...nor the session after the drain refuses it, and the local edit is
    // the one that reached main.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(JSON.parse(window.pushes[0]).timeline.clips[0].startFrame).toBe(30);
    // One undoable step, the user's own: the refusal published no history.
    expect(controller().canUndo()).toBe(true);
    expect(controller().undo()).toBe(true);
    expect(controller().getClips()[0].blendMode).toBeUndefined();

    window.sync.dispose();
  });

  it('still discards and records a sequenced push at the acknowledgement watermark', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    // Fresh on the session order when it arrives (the mount push was
    // acknowledged as sequence 1), so the arrival gate passes it and it is
    // held behind the local write. The local push is then acknowledged as
    // sequence 2 — exactly this push's sequence, the watermark — so at
    // drain it is superseded by the accepted local write: discarded, and
    // recorded as the loss it is.
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit', sequence: 2 });

    expect(conflict()).toBeNull();
    expect(controller().getClips()[0].startFrame).toBe(30);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(conflict()).toEqual({ kind: 'edit', dropped: 1 });
    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(JSON.parse(window.pushes[0]).timeline.clips[0].startFrame).toBe(30);

    window.sync.dispose();
  });
});

describe('the ordinary cases stay silent', () => {
  it('says nothing for a playhead push main has not heard about', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    // The agent moved the cursor into the same window. A cursor is not work:
    // nothing the user authored is missing, and the next push re-establishes
    // where it went. Warning about it would spend the warning on nothing.
    //
    // Silence is the whole assertion here, and deliberately the only one: this
    // test is about not crying wolf, so it must keep passing even if the
    // refusal stops being recorded at all. That a refused cursor move IS
    // recorded is a separate claim, pinned in the "a refused push is reported"
    // block.
    edit();
    const parked = new EditorController(controller().getProject());
    parked.setPlayhead(120);
    window.apply(JSON.stringify(parked.getProject()), { source: 'main', kind: 'playhead' });

    expect(notice()).toBeNull();
    // And the refusal itself is unchanged, which is the pre-existing contract.
    expect(controller().getPlayhead()).toBe(0);

    // Draining it when the local write settles refuses it in the same way,
    // and still says nothing.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(notice()).toBeNull();
    expect(controller().getPlayhead()).toBe(0);

    window.sync.dispose();
  });

  it('records a refused cursor move without saying anything about it', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    const parked = new EditorController(controller().getProject());
    parked.setPlayhead(120);
    window.apply(JSON.stringify(parked.getProject()), { source: 'main', kind: 'playhead' });

    // Held behind the local write, then refused at drain. It happened, so it
    // is on the record — which is what keeps a later edit's count from
    // inheriting a cursor move as if it were lost work.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(conflict()).toEqual({ kind: 'playhead', dropped: 1 });
    expect(notice()).toBeNull();

    window.sync.dispose();
  });

  it('says nothing for the window\'s own echo arriving mid-debounce', async () => {
    const window = mount();
    await window.sync.ready;
    const own = window.pushes[window.pushes.length - 1];

    edit();
    // Main echoes back exactly what this window just sent. Main demonstrably
    // holds it, so refusing it costs nothing and there is no loss to report —
    // the same answer the echo guard gives when no local write is outstanding.
    window.apply(own, { source: 'renderer', sequence: 99 });

    expect(notice()).toBeNull();
    expect(conflict()).toBeNull();

    window.sync.dispose();
  });

  it('says nothing for a payload identical to what main already holds', async () => {
    const window = mount();
    await window.sync.ready;
    const confirmed = window.pushes[window.pushes.length - 1];

    edit();
    // Same project, different spelling: a no-op push is not a change, so it is
    // not a loss. The comparison is by value, not by bytes.
    window.apply(JSON.stringify(JSON.parse(confirmed)), { source: 'main', kind: 'edit' });

    expect(notice()).toBeNull();
    expect(conflict()).toBeNull();

    window.sync.dispose();
  });

  it('stops counting once the user dismisses it, and starts clean next time', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit' });
    // Refused at drain, when the local write settles.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(notice()).toContain('An agent change');

    // What the notice's own click does. Without this, a conflict the user has
    // read and dismissed would still be counting, and the next one would
    // claim more losses than have happened.
    useProjectStore.getState().clearDroppedSync();
    expect(notice()).toBeNull();

    edit('screen');
    window.apply(agentEdit(baseline, 400), { source: 'main', kind: 'edit' });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // One, not two: the second conflict is a new event, not the tail of the
    // first.
    expect(conflict()).toEqual({ kind: 'edit', dropped: 1 });
    window.sync.dispose();
  });
});

describe('the notice has a bounded life', () => {
  it('is retired once this window takes another editor\'s state again', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit' });
    // The refusal is recorded at drain, when the local write lands.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(notice()).toContain('An agent change was not applied');

    // Taking another editor's state is what proves the window is back in step.
    window.apply(agentEdit(baseline, 700), { source: 'main', kind: 'edit' });
    expect(conflict()).toBeNull();
    expect(notice()).toBeNull();

    window.sync.dispose();
  });

  it('does not follow the user into a different document', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit' });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(conflict()).not.toBeNull();

    useProjectStore.getState().createNew();

    expect(conflict()).toBeNull();
    expect(notice()).toBeNull();
    window.sync.dispose();
  });
});

describe('queue-not-drop: a held main push is ordered against the acknowledgement at drain', () => {
  /** A main payload built on the state this window currently holds: the local edit included. */
  function agentEditOnCurrentProject(startFrame: number): string {
    const agent = new EditorController(controller().getProject());
    agent.moveClip(agent.getClips()[0].id, startFrame);
    return JSON.stringify(agent.getProject());
  }

  it('applies a held push sequenced after the ack, as exactly one step, once the local write settles', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    // Broadcast after main accepted the local write (which the harness
    // acknowledges as sequence 2), so its payload builds on the local edit:
    // blendMode from the user, clip position from the agent.
    window.apply(agentEditOnCurrentProject(300), { source: 'main', kind: 'edit', sequence: 3 });

    // Held, never taken mid-flight: adopting now would swap the controller
    // out from under the commit the debounce timer is about to serialize.
    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(controller().getClips()[0].blendMode).toBe('multiply');
    expect(conflict()).toBeNull();

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // Applied at drain: both edits stand, nothing was reported lost, and the
    // adoption was not echoed back to main.
    expect(controller().getClips()[0].startFrame).toBe(300);
    expect(controller().getClips()[0].blendMode).toBe('multiply');
    expect(conflict()).toBeNull();
    expect(window.pushes).toHaveLength(1);

    // Exactly one undoable step was added for the held push: one undo returns
    // to the local edit alone, the next to the saved project.
    expect(controller().undo()).toBe(true);
    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(controller().getClips()[0].blendMode).toBe('multiply');
    expect(controller().undo()).toBe(true);
    expect(controller().getClips()[0].blendMode).toBeUndefined();

    window.sync.dispose();
  });

  it('does not apply a held push at the ack watermark, and reports it once at drain', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    // Sequence 2 is the acknowledgement the local push then receives, so this
    // broadcast predates the accepted local write: main holds the local
    // snapshot, and adopting this payload would restore the older project
    // over the user's edit.
    window.apply(agentEditOnCurrentProject(300), { source: 'main', kind: 'edit', sequence: 2 });

    expect(conflict()).toBeNull();
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(controller().getClips()[0].blendMode).toBe('multiply');
    expect(conflict()).toEqual({ kind: 'edit', dropped: 1 });
    expect(JSON.parse(window.pushes[0]).timeline.clips[0].startFrame).toBe(30);

    window.sync.dispose();
  });

  it('still refuses and reports a seq-absent held push at drain (the legacy behaviour, deferred)', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    // No sequence: every current main broadcast carries one, so this is a
    // legacy-shaped push that cannot be ordered against the acknowledgement.
    // It keeps the conservative pre-queue answer — refused and reported —
    // now at drain instead of at arrival, and never applied on a guess.
    window.apply(agentEditOnCurrentProject(300), { source: 'main', kind: 'edit' });

    expect(conflict()).toBeNull();
    expect(controller().getClips()[0].startFrame).toBe(30);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(conflict()).toEqual({ kind: 'edit', dropped: 1 });

    window.sync.dispose();
  });

  it('refuses a superseded push\'s filePath tag with its payload, leaving the announcement unspent', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;
    window.reports.length = 0;

    edit();
    // A document-switch announcement riding a push the drain supersedes (at
    // the ack watermark, as above). The pre-queue drop refused the tag with
    // the payload and spent nothing, and that is preserved: an announcement
    // is spent by a window APPLYING it, so refusing leaves it pending in
    // main for the next broadcast, while adopting the path alone here would
    // pair the surviving local project with the superseded push's file.
    window.apply(agentEditOnCurrentProject(300), {
      source: 'main',
      kind: 'edit',
      sequence: 2,
      filePath: 'C:\\projects\\switched.vproj',
    });

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(conflict()).toEqual({ kind: 'edit', dropped: 1 });
    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(useProjectStore.getState().filePath).toBe('C:\\projects\\reported.vproj');
    expect(useProjectStore.getState().name).toBe('Reported');
    // Never reported back either: spending the announcement is what applying
    // the push would have done, and this window did not apply it.
    expect(window.reports).toEqual([]);
    expect(window.reports).not.toContain('C:\\projects\\switched.vproj');

    window.sync.dispose();
  });
  it('does not recreate a replaced document\'s conflict after createNew — a held edit from the old document is dropped silently at drain', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    edit();
    // Held behind the local write, stamped with this document's epoch.
    window.apply(agentEdit(baseline, 300), { source: 'main', kind: 'edit', sequence: 2 });

    // The user starts a new document before the local write settles. The
    // conflict record of the old document is cleared with it, exactly as the
    // immediate drop was cleared before queueing existed.
    useProjectStore.getState().createNew();
    expect(conflict()).toBeNull();

    // The new document's own push settles (acknowledged as sequence 2, the
    // held push's watermark, so it would be superseded): the held edit
    // belongs to the replaced document, so the drain drops it without
    // recreating that document's notice in this one — and never applies it.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(controller().getClips()).toHaveLength(0);
    expect(conflict()).toBeNull();
    expect(notice()).toBeNull();

    window.sync.dispose();
  });

  it('keeps project and path paired when a higher-sequence sibling snapshot overwrites a held main push at drain', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;
    window.reports.length = 0;

    edit();
    // A held main push announcing a document switch to another file...
    window.apply(agentEditOnCurrentProject(300), {
      source: 'main',
      kind: 'edit',
      sequence: 3,
      filePath: 'C:\\projects\\switched.vproj',
    });
    // ...followed in the session order by a sibling window's snapshot of the
    // document this window already holds (no path rides a sibling snapshot).
    window.apply(JSON.stringify(baseline), { source: 'renderer', sequence: 4 });

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // The sibling snapshot survives (sequence 4), so its content stands
    // WITHOUT the main push's path: the window holds this document, named
    // and filed as this document — never its content under the switched file.
    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(controller().getClips()[0].blendMode).toBeUndefined();
    expect(useProjectStore.getState().filePath).toBe('C:\\projects\\reported.vproj');
    expect(useProjectStore.getState().name).toBe('Reported');
    expect(window.reports).not.toContain('C:\\projects\\switched.vproj');

    window.sync.dispose();
  });

  it('adopts a held main push\'s filePath at drain when no sibling snapshot overwrites it', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;
    window.reports.length = 0;

    edit();
    window.apply(agentEditOnCurrentProject(300), {
      source: 'main',
      kind: 'edit',
      sequence: 3,
      filePath: 'C:\\projects\\switched.vproj',
    });

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // The surviving snapshot is the main push itself, so its document —
    // project and path together — is adopted, and the path is reported back
    // as the adoption spends the announcement.
    expect(controller().getClips()[0].startFrame).toBe(300);
    expect(useProjectStore.getState().filePath).toBe('C:\\projects\\switched.vproj');
    expect(window.reports).toContain('C:\\projects\\switched.vproj');

    window.sync.dispose();
  });
  it('does not infer the same file from identical content when a sibling snapshot wins the drain', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;
    window.reports.length = 0;

    edit();
    // The same project JSON arrives twice in the session order: first as a
    // main push announcing another file, then as a sibling snapshot from a
    // window still on this document's file. Identical content cannot tell
    // the files apart — the sibling acceptance is what main last recorded —
    // so the higher-sequence sibling snapshot wins and the announcement is
    // not adopted over it.
    const payload = agentEditOnCurrentProject(300);
    window.apply(payload, {
      source: 'main',
      kind: 'edit',
      sequence: 3,
      filePath: 'C:\\projects\\switched.vproj',
    });
    window.apply(payload, { source: 'renderer', sequence: 4 });

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(controller().getClips()[0].startFrame).toBe(300);
    expect(useProjectStore.getState().filePath).toBe('C:\\projects\\reported.vproj');
    expect(window.reports).not.toContain('C:\\projects\\switched.vproj');
    expect(conflict()).toBeNull();

    window.sync.dispose();
  });
  it('keeps the main entry when the winning sibling snapshot retains the held edit, without adopting its file', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;
    window.reports.length = 0;

    edit();
    const payload = agentEditOnCurrentProject(300);
    // No filePath announcement rides this push: no document switch is
    // claimed, so the sibling snapshot is known to belong to this document.
    window.apply(payload, {
      source: 'main',
      kind: 'edit',
      sequence: 3,
    });
    // The sibling applied that edit and moved only the playhead before its
    // snapshot was accepted at sequence 4: its content retains the edit.
    const retained = new EditorController(JSON.parse(payload) as Project);
    retained.setPlayhead(120);
    window.apply(JSON.stringify(retained.getProject()), { source: 'renderer', sequence: 4 });

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // The edit stands with its undo entry, under this window's own file:
    // one undo returns to the local edit alone, not past the agent edit.
    expect(controller().getClips()[0].startFrame).toBe(300);
    expect(controller().getClips()[0].blendMode).toBe('multiply');
    expect(controller().getPlayhead()).toBe(120);
    expect(useProjectStore.getState().filePath).toBe('C:\\projects\\reported.vproj');
    expect(window.reports).not.toContain('C:\\projects\\switched.vproj');
    expect(controller().undo()).toBe(true);
    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(controller().getClips()[0].blendMode).toBe('multiply');

    window.sync.dispose();
  });
});

describe('droppedSyncNotice', () => {
  it('is null for a dropped cursor move, whatever the count', () => {
    expect(droppedSyncNotice({ kind: 'playhead', dropped: 1 })).toBeNull();
    expect(droppedSyncNotice({ kind: 'playhead', dropped: 9 })).toBeNull();
  });

  it('agrees with the count the record keeps', () => {
    expect(droppedSyncNotice({ kind: 'edit', dropped: 1 })).toContain('An agent change');
    expect(droppedSyncNotice({ kind: 'edit', dropped: 2 })).toContain('2 agent changes');
  });
});
