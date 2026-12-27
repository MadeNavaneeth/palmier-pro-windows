/**
 * Ordering coverage for one window's session mirror.
 *
 * Three defects are pinned here, all of which lost or buried user work:
 *
 *  1. A reload re-evaluates the bundle, so the store came back around a fresh
 *     empty controller and the mirror's unconditional mount-time push replaced
 *     the session's real project with it — silently, and then destroyed the
 *     pre-reload recovery snapshot on the first edit.
 *  2. The untagged main push had no guard against a local push in flight, so it
 *     swapped the controller out from under a pending commit and the debounce
 *     then pushed the adopted state, losing the edit from the window and from
 *     the session.
 *  3. StateMirror compared pretty-printed snapshots against compact peer
 *     payloads, so the dedupe and the echo guard never matched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorController, sameProjectExceptPlayhead } from '../../shared/editor/controller';
import { createEmptyProject, type Project } from '../../shared/types/project';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';
import { adoptRendererState, createEditorSync, type EditorSync, type SessionProjectState } from './useEditorSync';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import { bindPreviewHistogram } from '../lib/preview-histogram-subscription';
import { HistogramRelay } from '../../main/media/histogram-relay';
import type { PreviewFrameStamp, PreviewHistogramEvent } from '../../shared/preview/histogram-wire';

/** Same value as useEditorSync. */
const PUSH_DEBOUNCE_MS = 300;

interface MountOptions {
  onPreviewMirrorReady?: () => void;
  /** What the session in main answers with. Null means "no project". */
  pull?: () => Promise<Project | null>;
  /** Authoritative envelope for identity-sensitive fallback tests. */
  pullState?: () => Promise<SessionProjectState>;
  /** The file main has that session's project in. */
  filePath?: string;
  /** Main's reply to a renderer push. */
  reply?: (payload: string) => Promise<unknown>;
  /** Installs the main-history delegation the real hook wires to the IPC. */
  requestMainHistory?: (direction: 'undo' | 'redo', entryId?: number) => Promise<unknown>;
  /** Report this window's history stacks to the session, as identity. */
  reportHistory?: (registration: HistoryRegistration) => Promise<unknown>;
}

interface Mounted {
  sync: EditorSync;
  /** Serialized snapshots this window sent to main, in order. */
  pushes: string[];
  /** File path each push carried, in order. */
  pushPaths: Array<string | null>;
  /** Project paths this window reported to the session, in order. */
  reports: Array<string | null>;
  pushHistories: Array<HistoryRegistration | undefined>;
  /** Deliver a main -> renderer push to this window. */
  apply: (payload: unknown, metadata?: unknown) => void;
}

function mount(options: MountOptions = {}): Mounted {
  const pushes: string[] = [];
  const pushPaths: Array<string | null> = [];
  const reports: Array<string | null> = [];
  const pushHistories: Array<HistoryRegistration | undefined> = [];
  const listeners: Array<(payload: unknown, metadata?: unknown) => void> = [];
  const sync = createEditorSync({
    controller: useTimelineStore.getState().controller,
    onPreviewMirrorReady: options.onPreviewMirrorReady,
    pullSessionState: options.pullState ?? (async () => ({
      project: options.pull ? await options.pull() : null,
      filePath: options.filePath ?? null,
    })),
    pushSnapshot: async (payload, filePath, history) => {
      pushHistories.push(history);
      pushes.push(payload);
      pushPaths.push(filePath);
      return options.reply ? options.reply(payload) : { success: true, sequence: pushes.length };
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
    ...(options.requestMainHistory
      ? { requestMainHistory: options.requestMainHistory }
      : {}),
    ...(options.reportHistory ? { reportHistory: options.reportHistory } : {}),
  });
  return {
    sync,
    pushes,
    pushPaths,
    reports,
    pushHistories,
    apply: (payload, metadata) => {
      for (const listener of [...listeners]) listener(payload, metadata);
    },
  };
}

function controller(): EditorController {
  return useTimelineStore.getState().controller;
}

/** A project that is unmistakably not the empty default. */
function projectWithWork(name: string): Project {
  const staged = new EditorController(createEmptyProject(name));
  staged.addClip({ assetId: 'asset-1', trackId: 'v1', startFrame: 30, durationFrames: 90 });
  return staged.getProject();
}

function clipCount(): number {
  return controller().getProject().timeline.clips.length;
}

/** Clip positions, so an edit is identifiable without depending on ids. */
function clipStarts(project?: Project): number[] {
  const clips = (project ?? controller().getProject()).timeline.clips;
  return clips.map((clip) => clip.startFrame);
}

function resetRenderer(): void {
  controller().loadProject(createEmptyProject('Local'));
  useProjectStore.setState({
    name: 'Untitled Project',
    filePath: null,
    isLoaded: false,
    hasUnsavedChanges: false,
    sessionIdentityUnverified: false,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  resetRenderer();
});

afterEach(() => {
  vi.useRealTimers();
});


describe('unsent cursor-only writes yield to newer accepted peer edits', () => {
  it('uses a guarded authoritative pull for a legacy mixed queue and blocks Save while verifying', async () => {
    const a = projectWithWork('A');
    const b = { ...projectWithWork('B'), timeline: { ...projectWithWork('B').timeline, playheadFrame:20 } };
    let resolve!: (s: SessionProjectState) => void;
    const pullState = vi.fn()
      .mockResolvedValueOnce({ project:a,filePath:'C:/A.vproj',documentEpoch:0,sequence:0 })
      .mockImplementationOnce(() => new Promise<SessionProjectState>(r => { resolve = r; }));
    const window = mount({ pullState });
    try {
      await window.sync.ready;
      window.reports.length = 0;
      controller().setPlayhead(42);
      window.apply(JSON.stringify(b), { source:'main',kind:'edit',sequence:1,documentEpoch:1,filePath:'C:/B.vproj' });
      window.apply(JSON.stringify(b), { source:'renderer',sequence:2 });
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
      await expect(useProjectStore.getState().save()).rejects.toThrow(/synchronizing/i);
      await expect(useProjectStore.getState().openExisting()).rejects.toThrow(/synchronizing/i);
      const flushing = window.sync.flushPending();
      await vi.advanceTimersByTimeAsync(0);
      expect(pullState).toHaveBeenCalledTimes(2);
      expect(useProjectStore.getState().filePath).toBe('C:/A.vproj');
      resolve({ project:b,filePath:'C:/B.vproj',documentEpoch:1,sequence:2 });
      await flushing;
      expect(window.pushes).toHaveLength(0);
      expect(window.reports).toHaveLength(0);
      expect(useProjectStore.getState()).toMatchObject({ name:'B',filePath:'C:/B.vproj',sessionIdentityUnverified:false });
    } finally { window.sync.dispose(); }
  });

  it('refuses missing authority and bounded later events without ever sending the stale cursor', async () => {
    const a = projectWithWork('A'), b = projectWithWork('B');
    const pullState = vi.fn().mockResolvedValueOnce({ project:a,filePath:'C:/A.vproj',documentEpoch:0,sequence:0 })
      .mockResolvedValue({ project:b,filePath:'C:/B.vproj',documentEpoch:1 });
    const window = mount({ pullState });
    try {
      await window.sync.ready;
      controller().setPlayhead(42);
      window.apply(JSON.stringify(b), { source:'main',kind:'edit',sequence:1,documentEpoch:1,filePath:'C:/B.vproj' });
      window.apply(JSON.stringify(b), { source:'renderer',sequence:2 });
      await expect(window.sync.flushPending()).rejects.toThrow(/sync/i);
      expect(pullState).toHaveBeenCalledTimes(3);
      expect(window.pushes).toHaveLength(0);
      expect(useProjectStore.getState()).toMatchObject({ name:'A',filePath:'C:/A.vproj',sessionIdentityUnverified:true });
      for(let sequence=3;sequence<53;sequence++) window.apply(JSON.stringify(b),{source:'renderer',sequence});
      await expect(window.sync.flushPending()).rejects.toThrow(/sync/i);
      expect(pullState).toHaveBeenCalledTimes(3);
      expect(window.pushes).toHaveLength(0);
      await expect(useProjectStore.getState().save()).rejects.toThrow(/synchronizing/i);
      await expect(useProjectStore.getState().openExisting()).rejects.toThrow(/synchronizing/i);
    } finally { window.sync.dispose(); }
  });

  it('rejects a flush during a staged frame when authority could not be verified', async () => {
    const a = projectWithWork('A'), b = projectWithWork('B');
    const pullState = vi.fn().mockResolvedValueOnce({ project:a,filePath:'C:/A.vproj',documentEpoch:0,sequence:0 })
      .mockResolvedValue({ project:b,filePath:'C:/B.vproj',documentEpoch:1 });
    const window = mount({ pullState });
    const drag = useTimelineStore.getState().drag;
    try {
      await window.sync.ready;
      controller().setPlayhead(42);
      window.apply(JSON.stringify(b), { source:'main',kind:'edit',sequence:1,documentEpoch:1,filePath:'C:/B.vproj' });
      window.apply(JSON.stringify(b), { source:'renderer',sequence:2 });
      await expect(window.sync.flushPending()).rejects.toThrow(/sync/i);
      useTimelineStore.setState({ drag: { ...drag, frameAfter: controller().getProject().timeline } });
      expect(useTimelineStore.getState().isGestureFrameStaged()).toBe(true);
      await expect(window.sync.flushPending()).rejects.toThrow(/sync.*identity/i);
      expect(window.sync.isPreviewMirrorReady()).toBe(false);
      expect(window.sync.canRenderPreview()).toBe(false);
      expect(window.pushes).toHaveLength(0);
      expect(pullState).toHaveBeenCalledTimes(3);
    } finally {
      useTimelineStore.setState({ drag });
      window.sync.dispose();
    }
  });

  it('retries stale authority once and adopts only the newest sequenced identity', async () => {
    const a = projectWithWork('A'), b = projectWithWork('B'), c = projectWithWork('C');
    const pullState = vi.fn()
      .mockResolvedValueOnce({ project:a,filePath:'C:/A.vproj',documentEpoch:0,sequence:0 })
      .mockResolvedValueOnce({ project:b,filePath:'C:/B.vproj',documentEpoch:1,sequence:1 })
      .mockResolvedValueOnce({ project:c,filePath:'C:/C.vproj',documentEpoch:2,sequence:3 });
    const window = mount({ pullState });
    try {
      await window.sync.ready;
      controller().setPlayhead(42);
      window.apply(JSON.stringify(b), { source:'main',kind:'edit',sequence:1,documentEpoch:1,filePath:'C:/B.vproj' });
      window.apply(JSON.stringify(c), { source:'renderer',sequence:3 });
      await window.sync.flushPending();
      expect(window.pushes).toHaveLength(0);
      expect(pullState).toHaveBeenCalledTimes(3);
      expect(useProjectStore.getState()).toMatchObject({ name:'C',filePath:'C:/C.vproj',sessionIdentityUnverified:false });
    } finally { window.sync.dispose(); }
  });

  it('does not adopt a delayed authority after genuine local authored work supersedes the cursor', async () => {
    const a = projectWithWork('A'), b = projectWithWork('B');
    let resolve!: (s: SessionProjectState) => void;
    const pullState = vi.fn().mockResolvedValueOnce({ project:a,filePath:'C:/A.vproj',documentEpoch:0,sequence:0 })
      .mockImplementationOnce(() => new Promise<SessionProjectState>(r => { resolve = r; }));
    const window = mount({ pullState,reply:async()=>({success:true,sequence:3}) });
    try {
      await window.sync.ready;
      controller().setPlayhead(42);
      window.apply(JSON.stringify(b), { source:'main',kind:'edit',sequence:1,documentEpoch:1,filePath:'C:/B.vproj' });
      window.apply(JSON.stringify(b), { source:'renderer',sequence:2 });
      const flushing = window.sync.flushPending();
      await vi.advanceTimersByTimeAsync(0);
      controller().addClip({ assetId:'asset-2',trackId:'v1',startFrame:200 });
      resolve({ project:b,filePath:'C:/B.vproj',documentEpoch:1,sequence:2 });
      await flushing;
      expect(window.pushes).toHaveLength(1);
      expect(window.pushPaths).toEqual(['C:/A.vproj']);
      expect(controller().getProject().name).toBe('A');
      expect(clipCount()).toBe(2);
      expect(useProjectStore.getState()).toMatchObject({ name:'A',filePath:'C:/A.vproj',sessionIdentityUnverified:false });
    } finally { window.sync.dispose(); }
  });

  it('does not confuse a deliberate store-only name edit with a cursor-only batch', async () => {
    const initial = projectWithWork('A');
    const window = mount({ pull:async()=>initial,reply:async()=>({success:true,sequence:2}) });
    try {
      await window.sync.ready;
      useProjectStore.getState().setName('Local rename');
      controller().setPlayhead(42);
      window.apply(JSON.stringify({ ...initial,name:'B' }), {source:'renderer',sequence:1,sessionFilePath:null,documentEpoch:0});
      await window.sync.flushPending();
      expect(window.pushes).toHaveLength(1);
      expect(useProjectStore.getState().name).toBe('Local rename');
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
    } finally {window.sync.dispose();}
  });


  const tags = [
    { source: 'renderer', sequence: 1, sessionFilePath: null, documentEpoch: 0 },
    { source: 'main', kind: 'edit', sequence: 1, sessionFilePath: null, documentEpoch: 0 },
  ];
  function peer(project: Project): Project {
    return { ...project, timeline: {
      ...project.timeline, clips: project.timeline.clips.map(c => ({ ...c, opacity: 0.5 })),
    } };
  }

  it.each(tags)('does not reassert stale authored data on the timer: %s', async metadata => {
    const window = mount({ pull: async () => projectWithWork('Local'), reply: async () => ({ success: true, sequence: 2 }) });
    try {
      await window.sync.ready;
      const initial = controller().getProject();
      controller().setPlayhead(42);
      window.apply(JSON.stringify(peer(initial)), metadata);
      expect(controller().getProject().timeline.clips[0]?.opacity).toBe(initial.timeline.clips[0]?.opacity);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(0);
      expect(controller().getProject().timeline.clips[0]?.opacity).toBe(0.5);
      expect(controller().getProject().timeline.playheadFrame).toBe(initial.timeline.playheadFrame);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(0);
    } finally { window.sync.dispose(); }
  });

  it.each(tags)('settles the accepted peer through the flush barrier: %s', async metadata => {
    const window = mount({ pull: async () => projectWithWork('Flush'), reply: async () => ({ success: true, sequence: 2 }) });
    try {
      await window.sync.ready;
      const initial = controller().getProject();
      controller().setPlayhead(42);
      window.apply(JSON.stringify(peer(initial)), metadata);
      await window.sync.flushPending();
      expect(window.pushes).toHaveLength(0);
      expect(controller().getProject().timeline.clips[0]?.opacity).toBe(0.5);
    } finally { window.sync.dispose(); }
  });

  it.each(tags)('keeps genuine local edits and cursor-versus-cursor settlement: %s', async metadata => {
    const window = mount({ pull: async () => projectWithWork('Local edit'), reply: async () => ({ success: true, sequence: 2 }) });
    try {
      await window.sync.ready;
      const initial = controller().getProject();
      controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
      controller().setPlayhead(42);
      window.apply(JSON.stringify(peer(initial)), metadata);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1);
      expect(clipCount()).toBe(2);
      expect(controller().getProject().timeline.playheadFrame).toBe(42);
      const after = controller().getProject();
      controller().setPlayhead(50);
      window.apply(JSON.stringify({ ...after, timeline: { ...after.timeline, playheadFrame: 20 } }), { ...metadata, sequence: 3 });
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(2);
      expect((JSON.parse(window.pushes[1]!) as Project).timeline.playheadFrame).toBe(50);
    } finally { window.sync.dispose(); }
  });

  it('adopts a same-authored document switch and cancels old queued history', async () => {
    const redo = vi.fn(async (_direction: 'undo' | 'redo') => ({ success: false }));
    const window = mount({ pull: async () => projectWithWork('A'), filePath: 'C:/A.vproj',
      reply: async () => ({ success: true, sequence: 2 }), requestMainHistory: redo });
    try {
      await window.sync.ready;
      const initial = controller().getProject(), epoch = controller().getHistoryEpoch();
      controller().setPlayhead(42);
      const next = { ...initial, timeline: { ...initial.timeline, playheadFrame: 20 } };
      window.apply(JSON.stringify(next), { source: 'main', kind: 'edit', sequence: 1, documentEpoch: 1, filePath: 'C:/C.vproj' });
      useTimelineStore.getState().delegateHistory?.('redo');
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(0);
      expect(useProjectStore.getState().filePath).toBe('C:/C.vproj');
      expect(controller().getHistoryEpoch()).toBeGreaterThan(epoch);
      expect(controller().getProject().timeline.playheadFrame).toBe(20);
      expect(redo).not.toHaveBeenCalled();
      // The original press is refused before delegating an old document's history.
      expect(useProjectStore.getState().undoRefusal).toMatch(/identity is not verified/i);
    } finally { window.sync.dispose(); }
  });

  it('does not misclassify a net-identical authored edit and undo as cursor-only', async () => {
    vi.setSystemTime(new Date('2026-12-27T00:00:00Z'));
    const window = mount({ pull: async () => projectWithWork('History'), reply: async () => ({ success: true, sequence: 2 }) });
    try {
      await window.sync.ready;
      const initial = controller().getProject();
      controller().addTrack('video', 'New track');
      controller().undo();
      expect(sameProjectExceptPlayhead(initial, controller().getProject())).toBe(true);
      expect(controller().canRedo()).toBe(true);
      controller().setPlayhead(42);
      window.apply(JSON.stringify(peer(initial)), tags[0]);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1);
      expect(window.pushHistories[0]?.redo).toHaveLength(1);
      expect(controller().canRedo()).toBe(true);
    } finally { window.sync.dispose(); }
  });


  it('still delegates queued redo within the same document', async () => {
    const redo = vi.fn(async (_direction: 'undo' | 'redo') => ({ success: false }));
    const window = mount({ pull: async () => projectWithWork('Same'), requestMainHistory: redo });
    try {
      await window.sync.ready;
      const initial = controller().getProject();
      controller().setPlayhead(42);
      window.apply(JSON.stringify(peer(initial)), tags[0]);
      useTimelineStore.getState().delegateHistory?.('redo');
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(0);
      expect(redo).toHaveBeenCalledTimes(1);
      expect(redo.mock.calls[0]?.[0]).toBe('redo');
    } finally { window.sync.dispose(); }
  });

  it('keeps a previously refused local authored snapshot pending for retry', async () => {
    let count = 0;
    const window = mount({
      pull: async () => projectWithWork('Refused'),
      reply: async () => ++count === 1 ? { success: false, error: 'Refused' } : { success: true, sequence: 3 },
    });
    try {
      await window.sync.ready;
      const initial = controller().getProject();
      controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1);
      controller().setPlayhead(42);
      window.apply(JSON.stringify(peer(initial)), { ...tags[0], sequence: 2 });
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(2);
      expect(clipCount()).toBe(2);
      expect((JSON.parse(window.pushes[1]!) as Project).timeline.clips).toHaveLength(2);
    } finally { window.sync.dispose(); }
  });

  it('does not introduce edit caps or discard valid unknown fields', async () => {
    const initial = projectWithWork('Legacy');
    initial.version = 1;
    initial.settings = { ...initial.settings, width: 9000, height: 4500, fps: 300 };
    const window = mount({ pull: async () => initial });
    try {
      await window.sync.ready;
      const current = controller().getProject();
      controller().setPlayhead(42);
      const incoming = { ...peer(current), retainedField: 'future',
        timeline: { ...peer(current).timeline, anotherField: 'future-timeline' } };
      window.apply(JSON.stringify(incoming), tags[0]);
      await window.sync.flushPending();
      expect(window.pushes).toHaveLength(0);
      expect(controller().getProject().settings.width).toBe(9000);
      expect(controller().getProject().settings.fps).toBe(300);
      expect(controller().getProject()).toMatchObject({ retainedField: 'future',
        timeline: { anotherField: 'future-timeline' } });
    } finally { window.sync.dispose(); }
  });

  it.each(['settings', 'fps', 'markers', 'marker-null', 'nested', 'track', 'clip', 'media', 'marker-record', 'valid-then-malformed'] as const)(
    'does not yield to a malformed %s candidate', async mode => {
      const window = mount({ pull: async () => projectWithWork('Valid'), reply: async () => ({ success: true, sequence: 3 }) });
      try {
        await window.sync.ready;
        const initial = controller().getProject();
        controller().setPlayhead(42);
        const bad = structuredClone(peer(initial)) as unknown as Record<string, unknown>;
        const timeline = bad.timeline as Record<string, unknown>;
        if (mode === 'settings') bad.settings = {};
        if (mode === 'fps') bad.settings = { ...initial.settings, fps: 0 };
        if (mode === 'markers') timeline.markers = {};
        if (mode === 'marker-null') timeline.markers = [null];
        if (mode === 'nested') bad.timelines = { invalid: { playheadFrame: 0 } };
        if (mode === 'track') timeline.tracks = [{}];
        if (mode === 'clip') timeline.clips = [{}];
        if (mode === 'media') bad.media = [{}];
        if (mode === 'marker-record') timeline.markers = [{}];
        if (mode === 'valid-then-malformed') {
          window.apply(JSON.stringify(peer(initial)), tags[0]);
          bad.settings = {};
        }
        window.apply(JSON.stringify(bad), { ...tags[0], sequence: 2 });
        await window.sync.flushPending();
        expect(window.pushes).toHaveLength(1);
        expect(controller().getProject().settings.fps).toBe(initial.settings.fps);
        expect(controller().getProject().timeline.playheadFrame).toBe(42);
      } finally { window.sync.dispose(); }
    },
  );
});

describe('confirmed paused preview refresh', () => {
  it('defers early origin refresh signals and deduplicates late signals against the accepted latest receipt', async () => {
    const snapshots: number[] = [];
    const replies: Array<(value: unknown) => void> = [];
    const window = mount({
      pull: async () => projectWithWork('Origin refresh'),
      onPreviewMirrorReady: () => snapshots.push(controller().getProject().timeline.playheadFrame),
      reply: () => new Promise(done => { replies.push(done); }),
    });
    try {
      await window.sync.ready;
      await vi.advanceTimersByTimeAsync(0);
      const initial = controller().getProject().timeline.playheadFrame;
      expect(snapshots).toEqual([initial]);
      controller().setPlayhead(42);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1);
      window.sync.requestPreviewRefresh(); // accepted signal arrives before invoke receipt
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshots).toEqual([initial]);
      expect(window.sync.canRenderPreview()).toBe(false);

      controller().setPlayhead(43);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1); // the newer write waits for the old one
      replies.shift()!({ success: true, sequence: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(window.pushes).toHaveLength(2);
      expect(snapshots).toEqual([initial]);
      window.sync.requestPreviewRefresh(); // early signal for the newer accepted write
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshots).toEqual([initial]);
      replies.shift()!({ success: true, sequence: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(window.sync.isPreviewMirrorReady()).toBe(true);
      expect(snapshots).toEqual([initial, 43]);
      for (let i = 0; i < 3; i++) {
        window.sync.requestPreviewRefresh(); // same signal delivered late
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(snapshots).toEqual([initial, 43]);
      expect(window.pushes).toHaveLength(2);

      // A cursor excursion changes the local immutable Project reference,
      // even if no new accepted write is needed. The scope cleared during
      // the excursion must still regain its current-frame redraw.
      controller().setPlayhead(44);
      controller().setPlayhead(43);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(2);
      expect(snapshots).toEqual([initial, 43, 43]);
    } finally { window.sync.dispose(); }
  });

  it.each([
    { source: 'renderer', sequence: 1, sessionFilePath: null, sessionPathKnown: true, documentEpoch: 0 },
    { source: 'main', kind: 'edit', sequence: 1, sessionFilePath: null, sessionPathKnown: true, documentEpoch: 0 },
  ])('replays the accepted opacity-keyframe scope only after a held cursor yields (%s)', async (metadata) => {
    const initial = projectWithWork('Opacity scope');
    initial.settings = { ...initial.settings, width: 1, height: 1 };
    let onReady: (() => void) | undefined;
    let onScope: ((event: unknown, id: unknown) => void) | undefined;
    const window = mount({
      pull: async () => initial,
      onPreviewMirrorReady: () => onReady?.(),
    });
    let current: PreviewFrameStamp | null = null;
    let pixels = Uint8Array.of(255, 0, 0, 255);
    let latest: PreviewHistogramEvent = null;
    const relay = new HistogramRelay({
      isProducer: id => id === 1, isMember: id => id === 1 || id === 2,
      isCurrent: (_id, stamp) => stamp.generation === current?.generation,
      readPixels: () => pixels,
    });
    const subscribe = vi.fn(async (enabled: boolean, id?: number) => {
      if (!enabled) { relay.unsubscribe(2); return true; }
      return relay.subscribe({ id: 2, isDestroyed: () => false, receive: event => onScope?.(event, id) });
    });
    const stop = bindPreviewHistogram({
      subscribe,
      listen: cb => { onScope = cb; return () => { onScope = undefined; }; },
      isReady: window.sync.isPreviewMirrorReady,
      canAccept: window.sync.canRenderPreview,
      onReady: cb => { onReady = cb; return () => { onReady = undefined; }; },
      publish: event => { latest = event; },
    });
    const paint = (generation: number, alpha: number) => {
      current = { generation, projectToken: generation, frameIndex: initial.timeline.playheadFrame,
        width: 1, height: 1, createdAt: initial.createdAt, updatedAt: initial.updatedAt };
      pixels = Uint8Array.of(255, 0, 0, alpha);
      expect(relay.notePublished(1, current, 'frame', generation)).toBe(true);
      expect(relay.reportPainted(1, current)).toBe(true);
    };
    try {
      await window.sync.ready;
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(1);
      const oldSubscription = subscribe.mock.calls[0]![1];
      paint(1, 255);
      expect((latest as PreviewHistogramEvent)?.bins?.r[255]).toBe(1);
      controller().setPlayhead(42);
      expect(window.sync.canRenderPreview()).toBe(true);
      const peer: Project = { ...initial, timeline: {
        ...initial.timeline, clips: initial.timeline.clips.map(clip => ({
          ...clip, opacityTrack: [{ frame: 0, value: 0.5 }, { frame: 60, value: 0.5 }],
        })),
      } };
      // Deliberately identical timestamps: they cannot prove local adoption.
      window.apply(JSON.stringify(peer), metadata);
      if (metadata.source === 'renderer') {
        // Return to the confirmed cursor while the peer is still queued.
        // Now even the stamp's frame and timestamps match the local view.
        controller().setPlayhead(initial.timeline.playheadFrame);
      }
      expect(window.sync.canRenderPreview()).toBe(false);
      expect(controller().getProject().timeline.clips[0]?.opacityTrack).toBeUndefined();
      paint(2, 128);
      expect(latest).toBeNull();
      expect(subscribe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(0);
      expect(controller().getProject().timeline.clips[0]?.opacityTrack?.map(p => p.value)).toEqual([0.5, 0.5]);
      expect(controller().getProject().timeline.playheadFrame).toBe(initial.timeline.playheadFrame);
      expect(window.sync.isPreviewMirrorReady()).toBe(true);
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(subscribe.mock.calls[1]![1]).not.toBe(oldSubscription);
      expect((latest as PreviewHistogramEvent)?.bins?.r[128]).toBe(1);
      expect((latest as PreviewHistogramEvent)?.bins?.r[255]).toBe(0);
      const accepted = latest;
      onScope?.(null, oldSubscription);
      expect(latest).toBe(accepted);
    } finally { stop(); window.sync.dispose(); }
  });

  it('refreshes the preview on an exact-byte document identity switch with no stale sync', async () => {
    const a = projectWithWork('Same content');
    const ready = vi.fn();
    const window = mount({
      pullState: async () => ({ project: a, filePath: 'C:/A.vproj', documentEpoch: 0, sequence: 0 }),
      onPreviewMirrorReady: ready,
    });
    try {
      await window.sync.ready;
      await vi.advanceTimersByTimeAsync(0);
      expect(ready).toHaveBeenCalledTimes(1);
      const epoch = controller().getHistoryEpoch();
      const current = controller().getProject();
      controller().setPlayhead(42);
      window.apply(JSON.stringify(current), { source: 'main', kind: 'edit', sequence: 1,
        filePath: 'C:/B.vproj', sessionFilePath: 'C:/B.vproj', sessionPathKnown: true, documentEpoch: 1 });
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
      expect(window.sync.canRenderPreview()).toBe(false);
      expect(window.sync.isPreviewMirrorReady()).toBe(false);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(0);
      expect(useProjectStore.getState()).toMatchObject({filePath: 'C:/B.vproj', sessionIdentityUnverified: false});
      expect(controller().getHistoryEpoch()).toBeGreaterThan(epoch);
      expect(window.sync.canRenderPreview()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(2);
    } finally { window.sync.dispose(); }
  });

  it('replays accepted scope after delayed sibling adoption and fences previous subscription events', async () => {
    let resolve!: (value: unknown) => void;
    let onReady: (() => void) | undefined;
    let onScope: ((event: unknown, id: unknown) => void) | undefined;
    const initial = projectWithWork('Scope replay');
    initial.settings = { ...initial.settings, width: 1, height: 1 };
    const window = mount({
      pull: async () => initial,
      reply: () => new Promise(done => { resolve = done; }),
      onPreviewMirrorReady: () => onReady?.(),
    });
    let current: PreviewFrameStamp | null = null;
    let pixels: Uint8Array = Uint8Array.of(255, 0, 0, 255);
    let latest: PreviewHistogramEvent = null;
    const relay = new HistogramRelay({
      isProducer: id => id === 1,
      isMember: id => id === 1 || id === 2,
      isCurrent: (_id, stamp) => stamp.generation === current?.generation,
      readPixels: () => pixels,
    });
    const subscribe = vi.fn(async (enabled: boolean, id?: number) => {
      if (!enabled) { relay.unsubscribe(2); return true; }
      return relay.subscribe({ id: 2, isDestroyed: () => false, receive: e => onScope?.(e, id) });
    });
    const stop = bindPreviewHistogram({
      subscribe,
      listen: cb => { onScope = cb; return () => { onScope = undefined; }; },
      isReady: window.sync.isPreviewMirrorReady,
      canAccept: window.sync.canRenderPreview,
      onReady: cb => { onReady = cb; return () => { onReady = undefined; }; },
      publish: event => { latest = event; },
    });
    const publish = (generation: number, color: Uint8Array, project: Project) => {
      current = { generation, projectToken: generation, frameIndex: 0, width: 1, height: 1,
        createdAt: project.createdAt, updatedAt: project.updatedAt };
      pixels = color;
      expect(relay.notePublished(1, current, 'frame', generation)).toBe(true);
      expect(relay.reportPainted(1, current)).toBe(true);
    };
    try {
      expect(subscribe).not.toHaveBeenCalled();
      await window.sync.ready;
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(1);
      const firstId = subscribe.mock.calls[0]![1];
      publish(1, Uint8Array.of(255, 0, 0, 255), initial);
      expect((latest as PreviewHistogramEvent)?.bins?.r[255]).toBe(1);
      controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1);
      const peer = { ...initial, timeline: {
        ...initial.timeline, clips: initial.timeline.clips.map(c => ({ ...c, opacity: 0.5 })),
      } };
      window.apply(JSON.stringify(peer), { source: 'renderer', sequence: 2, sessionFilePath: null, sessionPathKnown: true, documentEpoch: 0 });
      publish(2, Uint8Array.of(0, 255, 0, 255), peer);
      expect(latest).toBeNull();
      window.sync.requestPreviewRefresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(latest).toBeNull();
      expect(subscribe).toHaveBeenCalledTimes(1);
      resolve({ success: true, sequence: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(controller().getProject().timeline.clips[0]?.opacity).toBe(0.5);
      expect(subscribe).toHaveBeenCalledTimes(2);
      const secondId = subscribe.mock.calls[1]![1];
      expect(secondId).not.toBe(firstId);
      expect((latest as PreviewHistogramEvent)?.bins?.g[255]).toBe(1);
      const accepted = latest as PreviewHistogramEvent;
      onScope?.(null, firstId);
      onScope?.({ ...accepted, stamp: { ...accepted?.stamp, generation: 999 } }, firstId);
      expect(latest).toEqual(accepted);
      onScope?.({ ...accepted, stamp: { ...accepted?.stamp, generation: 1 } }, secondId);
      expect(latest).toEqual(accepted);
      for (let i = 0; i < 10; i++) onReady?.();
      window.sync.requestPreviewRefresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(2);
      controller().setPlayhead(10);
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(2);
    } finally { stop(); window.sync.dispose(); }
    expect(subscribe.mock.calls.at(-1)).toEqual([false]);
    expect(onScope).toBeUndefined();
    expect(onReady).toBeUndefined();
  });

  it.each([
    { source: 'renderer', sequence: 1, sessionFilePath: null, sessionPathKnown: true, documentEpoch: 0 },
    { source: 'main', kind: 'edit', sequence: 1, sessionFilePath: null, sessionPathKnown: true, documentEpoch: 0 },
  ])('blocks preview while a newer %s snapshot is held behind cursor drift', async (metadata) => {
    const window = mount({
      pull: async () => projectWithWork('Held peer'),
      reply: async () => ({ success: true, sequence: 2 }),
    });
    try {
      await window.sync.ready;
      await vi.advanceTimersByTimeAsync(0);
      const before = controller().getProject();
      controller().setPlayhead(42);
      expect(window.sync.canRenderPreview()).toBe(true);
      const peer = {
        ...before,
        timeline: { ...before.timeline, clips: before.timeline.clips.map(c => ({ ...c, opacity: 0.5 })) },
      };
      window.apply(JSON.stringify(peer), metadata);
      expect(controller().getProject().timeline.clips[0]?.opacity).toBe(before.timeline.clips[0]?.opacity);
      expect(window.sync.canRenderPreview()).toBe(false);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(0);
      expect(controller().getProject().timeline.clips[0]?.opacity).toBe(0.5);
      expect(window.sync.canRenderPreview()).toBe(true);
    } finally { window.sync.dispose(); }
  });

  it('allows immediate cursor-only preview but blocks authored edits and ambiguous in-flight snapshots', async () => {
    let resolve!: (value: unknown) => void;
    const window = mount({
      pull: async () => projectWithWork('Cursor'),
      reply: () => new Promise(done => { resolve = done; }),
    });
    try {
      await window.sync.ready;
      await vi.advanceTimersByTimeAsync(0);
      const confirmed = controller().getProject();
      expect(window.sync.canRenderPreview()).toBe(true);
      controller().setPlayhead(42);
      expect(window.pushes).toHaveLength(0);
      expect(window.sync.isPreviewMirrorReady()).toBe(false);
      expect(window.sync.canRenderPreview()).toBe(true);
      await vi.advanceTimersByTimeAsync(299);
      expect(window.sync.canRenderPreview()).toBe(true);
      controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
      expect(window.sync.canRenderPreview()).toBe(false);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1);
      controller().setProjectAnnounced({ ...confirmed, timeline: { ...confirmed.timeline, playheadFrame: 42 } });
      expect(window.sync.canRenderPreview()).toBe(false);
      resolve({ success: true, sequence: 1 });
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(2);
      expect(window.sync.canRenderPreview()).toBe(false);
      resolve({ success: true, sequence: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(window.sync.canRenderPreview()).toBe(true);
    } finally { window.sync.dispose(); }
  });

  it('notifies after accepted writes and sibling adoption, without extra pushes or accepting an unconfirmed snapshot', async () => {
    const ready = vi.fn();
    let resolve!: (value: unknown) => void;
    const window = mount({
      pull: async () => projectWithWork('Initial'),
      onPreviewMirrorReady: ready,
      reply: () => new Promise(done => { resolve = done; }),
    });
    try {
      await window.sync.ready;
      await vi.advanceTimersByTimeAsync(0);
      expect(window.sync.isPreviewMirrorReady()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(1);
      controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
      expect(window.sync.isPreviewMirrorReady()).toBe(false);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(window.pushes).toHaveLength(1);
      expect(ready).toHaveBeenCalledTimes(1);
      resolve({ success: true, sequence: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(window.sync.isPreviewMirrorReady()).toBe(true);
      expect(ready).toHaveBeenCalledTimes(2);
      const local = controller().getProject();
      const sibling = { ...local, timeline: { ...local.timeline, clips: local.timeline.clips.map(c => ({ ...c, opacity: 0.5 })) } };
      window.apply(JSON.stringify(sibling), { source: 'renderer', sequence: 2, sessionFilePath: null, sessionPathKnown: true, documentEpoch: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(controller().getProject().timeline.clips[0]?.opacity).toBe(0.5);
      expect(ready).toHaveBeenCalledTimes(3);
      expect(window.pushes).toHaveLength(1);
      expect(window.sync.isPreviewMirrorReady()).toBe(true);
    } finally { window.sync.dispose(); }
  });
});

describe('renderer-origin adoption', () => {
  it('replaces project state without adding an undo entry or notifying sync subscribers', () => {
    controller().addTrack('video', 'Local edit');
    const remote = createEmptyProject('Remote edit');
    let notifications = 0;
    const unsubscribe = controller().subscribe(() => {
      notifications += 1;
    });

    adoptRendererState(remote);

    expect(controller().getProject().name).toBe('Remote edit');
    expect(useTimelineStore.getState().project.name).toBe('Remote edit');
    expect(controller().canUndo()).toBe(true);
    expect(notifications).toBe(0);

    unsubscribe();
    expect(controller().undo()).toBe(true);
    expect(controller().getTracks()).toHaveLength(2);
  });
});

describe('reload seeds the window from the session', () => {
  it('adopts the session project instead of pushing an empty one over it', async () => {
    // Exactly what a reload leaves behind: same webContents, same session
    // controller, real work still in it — and a renderer bundle that has just
    // rebuilt its store around a fresh empty controller.
    const session = projectWithWork('Pre-reload work');
    const window = mount({ pull: async () => session });

    await window.sync.ready;

    // The empty default never reached main, so the session, the preview
    // compositor and every sibling window keep the real project.
    expect(window.pushes).toEqual([]);
    expect(clipCount()).toBe(1);
    expect(controller().getProject().name).toBe('Pre-reload work');
    // And the window is a workspace again, not the Welcome screen.
    expect(useProjectStore.getState().isLoaded).toBe(true);
    expect(useProjectStore.getState().name).toBe('Pre-reload work');

    window.sync.dispose();
  });

  it('does not notify the controller, so nothing schedules a redundant write', async () => {
    const window = mount({ pull: async () => projectWithWork('Pre-reload work') });
    let notifications = 0;
    const unsubscribe = controller().subscribe(() => {
      notifications += 1;
    });

    await window.sync.ready;

    // useAutosave subscribes to exactly this signal, so the pre-reload recovery
    // snapshot is left alone until the user actually edits something.
    expect(notifications).toBe(0);
    unsubscribe();
    window.sync.dispose();
  });

  it('pushes nothing further until a real edit happens', async () => {
    const window = mount({ pull: async () => projectWithWork('Pre-reload work') });
    await window.sync.ready;

    controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(window.pushes).toHaveLength(1);
    expect(JSON.parse(window.pushes[0]).timeline.clips).toHaveLength(2);
    window.sync.dispose();
  });

  it('still mirrors a window that deliberately loaded a project of its own', async () => {
    useProjectStore.setState({ isLoaded: true, name: 'Opened locally' });
    const opened = projectWithWork('Opened locally');
    controller().loadProject(opened);
    const window = mount({ pull: async () => createEmptyProject('Untitled Project') });

    await window.sync.ready;

    // A project the user opened is the authority for its session; main's empty
    // mirror must not be pulled over it.
    expect(window.pushes).toHaveLength(1);
    expect(JSON.parse(window.pushes[0]).name).toBe('Opened locally');
    window.sync.dispose();
  });

  it('pushes a first launch, where the session has no project yet', async () => {
    const window = mount({ pull: async () => null });
    await window.sync.ready;

    expect(window.pushes).toHaveLength(1);
    window.sync.dispose();
  });

  it('does not push a guess when the session cannot be read', async () => {
    const window = mount({
      pull: async () => {
        throw new Error('bridge down');
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await window.sync.ready;

    // Overwriting a live session is irreversible; waiting for the first real
    // edit is not.
    expect(window.pushes).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    window.sync.dispose();
  });

  it('takes the session’s file back with its work', async () => {
    const window = mount({
      pull: async () => projectWithWork('Pre-reload work'),
      filePath: 'C:\\projects\\pre-reload.vproj',
    });

    await window.sync.ready;

    // The document does not carry its own path, so without this the window is
    // back in the workspace with the right project and a Save that asks for a
    // file over a project that is already on disk.
    expect(useProjectStore.getState().filePath).toBe('C:\\projects\\pre-reload.vproj');
    window.sync.dispose();
  });

  it('leaves the file alone when the session holds no path', async () => {
    const window = mount({ pull: async () => projectWithWork('Unsaved work') });

    await window.sync.ready;

    expect(useProjectStore.getState().filePath).toBeNull();
    window.sync.dispose();
  });

  it('lets an edit that lands during the pull win instead of racing it', async () => {
    const session = projectWithWork('Pre-reload work');
    const window = mount({
      pull: async () => {
        // The pull is in flight when the user acts.
        controller().addClip({ assetId: 'local-1', trackId: 'v1', startFrame: 500 });
        return session;
      },
    });

    await window.sync.ready;
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // One push, carrying the local edit — not the session snapshot the pull
    // brought back, and not a second snapshot over the first.
    expect(window.pushes).toHaveLength(1);
    expect(clipStarts(JSON.parse(window.pushes[0]))).toEqual([500]);
    window.sync.dispose();
  });
});

describe('a main push never replaces the controller under a pending commit', () => {
  it('keeps the local edit when the push lands inside the debounce window', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    // The user finishes a drag; the push is armed for +300ms.
    controller().addClip({ assetId: 'dragged', trackId: 'v1', startFrame: 42 });
    // An agent tool edits main; its 30ms debounce fires before ours.
    window.apply(JSON.stringify(createEmptyProject('Agent state')), undefined);

    expect(clipCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // The local edit reached main, and the inbound state did not become a
    // second edit of its own.
    expect(clipCount()).toBe(1);
    expect(window.pushes).toHaveLength(1);
    expect(clipStarts(JSON.parse(window.pushes[0]))).toEqual([42]);
    // One adoptable step in total: the inbound push added no undo entry.
    expect(controller().canUndo()).toBe(true);
    window.sync.dispose();
  });

  it('keeps the local edit when the push is already on the wire', async () => {
    let release: (() => void) | null = null;
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        // The mount-time push goes straight through; the edit's push is the one
        // held open, so the agent's push lands while it is in flight.
        if (calls !== 2) return { success: true, sequence: calls };
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { success: true, sequence: calls };
      },
    });
    await window.sync.ready;

    controller().addClip({ assetId: 'dragged', trackId: 'v1', startFrame: 42 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(2);

    window.apply(JSON.stringify(createEmptyProject('Agent state')), undefined);
    release!();
    await vi.advanceTimersByTimeAsync(0);

    expect(clipCount()).toBe(1);
    // Nothing re-armed a push from the inbound state.
    expect(window.pushes).toHaveLength(2);
    window.sync.dispose();
  });

  it('still adopts a main push when no local write is outstanding', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    window.apply(JSON.stringify(createEmptyProject('Agent state')), undefined);

    expect(controller().getProject().name).toBe('Agent state');
    // One undoable step, as the agent/MCP path documents.
    expect(controller().canUndo()).toBe(true);
    // Adopting is not an edit: it is not pushed back.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toEqual([]);
    window.sync.dispose();
  });

  it('still adopts an edit-tagged main push as exactly one undoable step', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    const agentState = createEmptyProject('Agent state');
    window.apply(JSON.stringify(agentState), { source: 'main', kind: 'edit' });

    expect(controller().getProject().name).toBe('Agent state');
    expect(controller().canUndo()).toBe(true);
    // Adopting is not an edit: it is not pushed back.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toEqual([]);
    // One step, not two: a single undo takes the whole adopted state back and
    // leaves nothing behind for a second one.
    expect(controller().undo()).toBe(true);
    expect(controller().getProject().name).toBe('Local');
    expect(controller().canUndo()).toBe(false);
    window.sync.dispose();
  });

  it('adopts a playhead-tagged main push as a view update, not an edit', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    // The agent's set_playhead: main's controller published no command, and it
    // says so. The window must not charge the user an undo entry for the agent
    // moving the cursor, nor arm the autosave over a saved document.
    const agent = new EditorController(controller().getProject());
    agent.setPlayhead(120);
    window.apply(JSON.stringify(agent.getProject()), { source: 'main', kind: 'playhead' });

    expect(controller().getPlayhead()).toBe(120);
    expect(controller().canUndo()).toBe(false);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
    // Adopting a view update is not an edit either, so it is not pushed back.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toEqual([]);
    window.sync.dispose();
  });

  it('keeps a playhead push out of the way of a pending local write', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'dragged', trackId: 'v1', startFrame: 42 });
    const agent = new EditorController(controller().getProject());
    agent.setPlayhead(120);
    window.apply(JSON.stringify(agent.getProject()), { source: 'main', kind: 'playhead' });

    // Same rule as any other inbound state: the local commit owns the window.
    expect(controller().getPlayhead()).toBe(0);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(clipCount()).toBe(1);
    expect(controller().canUndo()).toBe(true);
    window.sync.dispose();
  });

  it('holds a tagged sibling push behind the local write and drains it after', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'dragged', trackId: 'v1', startFrame: 42 });
    // A sibling's older snapshot arrives mid-drag: it must not land yet.
    window.apply(JSON.stringify(createEmptyProject('Sibling')), { source: 'renderer', sequence: 1 });
    expect(controller().getProject().name).toBe('Local');

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    // Our own write is sequence 1, so the sibling's sequence-1 event is stale
    // and is discarded rather than replayed over the drag.
    expect(clipCount()).toBe(1);
    window.sync.dispose();
  });

  it('applies a newer sibling snapshot once the local write is accepted', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'dragged', trackId: 'v1', startFrame: 42 });
    window.apply(JSON.stringify(createEmptyProject('Sibling')), { source: 'renderer', sequence: 9 });

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // Sequence 9 is above our acknowledgement (1), so it wins: the sibling was
    // accepted after us, and main already holds it.
    expect(controller().getProject().name).toBe('Sibling');
    expect(window.pushes).toHaveLength(1);
    window.sync.dispose();
  });

  it('applies a sequenced main push held behind the local write once the ack orders it newer', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'dragged', trackId: 'v1', startFrame: 42 });
    // Broadcast after main accepted the local write (acknowledged as
    // sequence 2 by the harness), so its snapshot builds on the local edit.
    // Held behind the pending write, never taken mid-flight.
    window.apply(JSON.stringify(projectWithWork('Agent state')), {
      source: 'main',
      kind: 'edit',
      sequence: 9,
    });
    expect(controller().getProject().name).toBe('Local');

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // Applied at drain, as one step, and not echoed back to main.
    expect(controller().getProject().name).toBe('Agent state');
    expect(window.pushes).toHaveLength(1);
    expect(controller().undo()).toBe(true);
    expect(controller().getProject().name).toBe('Local');
    window.sync.dispose();
  });

  it('does not drain a held main push while an older local transmission is still in flight after an undo to the confirmed snapshot', async () => {
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        // Call 1 is the mount push, call 2 the local edit held open, call 3
        // the reconcile of the latest local snapshot — acknowledged past the
        // held agent push's sequence 3.
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return { success: true, sequence: 2 };
        }
        return { success: true, sequence: calls === 3 ? 10 : calls };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;
    useProjectStore.setState({ droppedSync: null });

    // The local edit is sent and its acknowledgement is still outstanding.
    // adoptProject stands in for a command like folder creation: its undo
    // restores the captured previous project object exactly.
    const withFolder = new EditorController(controller().getProject());
    withFolder.addClip({ assetId: 'folder', trackId: 'v1', startFrame: 42 });
    controller().adoptProject(withFolder.getProject());
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(1);

    // Undoing it restores the exact snapshot main already confirmed, so the
    // debounce finds nothing to send — but the edit's transmission is still
    // in flight.
    expect(controller().undo()).toBe(true);
    expect(clipCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    // The needsPush settle ran and cleared pendingLocal, but the older
    // transmission is still outstanding.
    expect(clipCount()).toBe(0);

    // An agent push based on the in-flight snapshot arrives now — after the
    // settle, with pendingLocal null. Sequenced 3 against the still-unknown
    // ack (gate 1 here), applying it at ingress would resurrect the clip
    // the user just removed, so the outstanding transmission holds it too.
    const agent = new EditorController(withFolder.getProject());
    agent.moveClip(agent.getClips()[0].id, 99);
    window.apply(JSON.stringify(agent.getProject()), {
      source: 'main',
      kind: 'edit',
      sequence: 3,
    });
    expect(clipCount()).toBe(0);
    expect(useProjectStore.getState().droppedSync).toBeNull();

    releaseFirst!();
    await vi.advanceTimersByTimeAsync(0);

    // The ack lands, the latest local snapshot (the undo state) is
    // reconciled to main BEFORE the held queue is released, and only then
    // does the drain order the agent push: sequenced below the reconcile's
    // acknowledgement, it is superseded and reported — never applied.
    expect(window.pushes).toHaveLength(2);
    expect(JSON.parse(window.pushes[1]).timeline.clips).toHaveLength(0);
    expect(clipCount()).toBe(0);
    expect(controller().getProject().name).toBe('Local');
    expect(useProjectStore.getState().droppedSync).toEqual({ kind: 'edit', dropped: 1 });
    window.sync.dispose();
  });

  it('refuses held main pushes when the local write behind them is rejected, instead of queueing them indefinitely', async () => {
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        return calls === 2
          ? { success: false, error: 'rejected' }
          : { success: true, sequence: calls };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;
    useProjectStore.setState({ droppedSync: null });

    controller().addClip({ assetId: 'local', trackId: 'v1', startFrame: 42 });
    window.apply(JSON.stringify(projectWithWork('Agent state')), {
      source: 'main',
      kind: 'edit',
      sequence: 9,
    });

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // The local write was refused, so no acknowledgement will ever order
    // the held push: it is settled as refused at once — reported, and the
    // unsent local edit stays in this window rather than being overwritten.
    expect(controller().getProject().name).toBe('Local');
    expect(clipStarts()).toEqual([42]);
    expect(useProjectStore.getState().droppedSync).toEqual({ kind: 'edit', dropped: 1 });
    window.sync.dispose();
  });

  it('serializes local transmissions so acknowledgements cannot reorder the confirmed snapshot', async () => {
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { success: true, sequence: calls };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'local', trackId: 'v1', startFrame: 42 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(1);

    // A second edit settles while the first transmission is still awaiting
    // its acknowledgement. It is not sent concurrently: main accepts writes
    // before replying, so concurrent sends could be acknowledged out of
    // acceptance order and the older reply would overwrite the newer
    // confirmed snapshot.
    controller().moveClip(controller().getClips()[0].id, 55);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(1);

    releaseFirst!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    // Sent once, in order, after the first ack — and no reconcile resend
    // follows, because the confirmed snapshot never regressed.
    expect(window.pushes).toHaveLength(2);
    expect(clipStarts(JSON.parse(window.pushes[1]))).toEqual([55]);
    expect(clipStarts()).toEqual([55]);
    window.sync.dispose();
  });

  it('does not send a queued snapshot after the document it belongs to was replaced while it waited on the chain', async () => {
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { success: true, sequence: calls };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'a-edit', trackId: 'v1', startFrame: 42 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(1);

    // A second edit queues behind the in-flight transmission on the chain...
    controller().moveClip(controller().getClips()[0].id, 55);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    // ...and the user opens another document before it is sent. loadProject
    // arms the new document's own write behind it on the chain.
    controller().loadProject(createEmptyProject('B'));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    releaseFirst!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    // The queued A snapshot was never sent under B's path/history: the
    // sends are the first A edit and then B's own write.
    expect(window.pushes).toHaveLength(2);
    expect(JSON.parse(window.pushes[0]).name).toBe('Local');
    expect(JSON.parse(window.pushes[1]).name).toBe('B');
    expect(JSON.parse(window.pushes[1]).timeline.clips).toHaveLength(0);
    expect(controller().getProject().name).toBe('B');
    window.sync.dispose();
  });

  it('does not send a transmission queued on the chain after dispose', async () => {
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { success: true, sequence: calls };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'local', trackId: 'v1', startFrame: 42 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    controller().moveClip(controller().getClips()[0].id, 55);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(1);

    window.sync.dispose();
    releaseFirst!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(window.pushes).toHaveLength(1);
  });

  it('refuses a later main push at ingress while a local edit is unsent, instead of overwriting it or queueing without bound', async () => {
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) return { success: false, error: 'rejected' };
        // Production-realistic: main issued sequence 9 before this retry is
        // accepted, so the retry acknowledgement is sequence 10.
        return { success: true, sequence: calls === 3 ? 10 : calls };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;
    useProjectStore.setState({ droppedSync: null });

    controller().addClip({ assetId: 'local', trackId: 'v1', startFrame: 42 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(useProjectStore.getState().droppedSync).toBeNull();

    // The write was refused: the edit is unsent, so a later main push is
    // refused and reported at ingress — bounded, nothing retained — rather
    // than overwriting the unsent edit or queueing behind it indefinitely.
    window.apply(JSON.stringify(projectWithWork('Later agent')), {
      source: 'main',
      kind: 'edit',
      sequence: 9,
    });
    expect(controller().getProject().name).toBe('Local');
    expect(clipStarts()).toEqual([42]);
    expect(useProjectStore.getState().droppedSync).toEqual({ kind: 'edit', dropped: 1 });

    // The next local edit retries the snapshot first (acknowledged 10, past
    // the refused push's 9 in any case); the local project stands.
    controller().moveClip(controller().getClips()[0].id, 55);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);

    expect(JSON.parse(window.pushes[1]).timeline.clips[0].startFrame).toBe(55);
    expect(controller().getProject().name).toBe('Local');
    expect(useProjectStore.getState().droppedSync).toEqual({ kind: 'edit', dropped: 1 });
    window.sync.dispose();
  });

  it('sends the current path for a same-document snapshot queued behind a slow ack after a Save completes', async () => {
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { success: true, sequence: calls };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;
    window.pushPaths.length = 0;

    // Untitled document: the first edit captures a null path and is held.
    controller().addClip({ assetId: 'local', trackId: 'v1', startFrame: 42 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    controller().moveClip(controller().getClips()[0].id, 55);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // The user Saves before the queued snapshot sends: same document, same
    // epoch, new path in the store.
    useProjectStore.setState({ filePath: 'C:\\projects\\saved.vproj' });

    releaseFirst!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    // The queued send carries the saved path, not the captured null that
    // main would record as a path change to nothing.
    expect(window.pushPaths).toEqual([null, 'C:\\projects\\saved.vproj']);
    window.sync.dispose();
  });

  it('ignores a sibling echo of this window’s own snapshot', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    controller().addClip({ assetId: 'local', trackId: 'v1', startFrame: 42 });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    const own = window.pushes[0];

    // Same project, compact spelling: byte-different, semantically identical.
    window.apply(JSON.stringify(JSON.parse(own)), { source: 'renderer', sequence: 5 });

    expect(clipCount()).toBe(1);
    expect(controller().canUndo()).toBe(true);
    window.sync.dispose();
  });
});

/**
 * The window owns the project path and reports each change, because three of
 * the four transitions to a new path (New, a recovery restore, and any future
 * load) never reach a main-owned channel at all. A stale session record is not
 * a cosmetic problem: the reloaded window would then save the new project over
 * the old file.
 */
describe('the session is told which file this window holds', () => {
  it('reports nothing until the path actually changes', async () => {
    const window = mount();
    await window.sync.ready;

    // Edits, a rename, a markDirty: none of them move the document.
    controller().addClip({ assetId: 'asset-1', trackId: 'v1', startFrame: 30 });
    useProjectStore.getState().setName('Renamed');
    useProjectStore.getState().markDirty();
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(window.reports).toEqual([]);
    window.sync.dispose();
  });

  it('reports an open, a Save As, a recovery restore and a New project', async () => {
    const window = mount();
    await window.sync.ready;

    // An open, and a Save As over it: both land in the store as the window
    // learns the path, and both are real projects in hand.
    useProjectStore.setState({ filePath: 'C:\\projects\\opened.vproj', isLoaded: true });
    useProjectStore.setState({ filePath: 'C:\\projects\\save-as.vproj' });
    // What useRecovery does when a snapshot is restored: the restored project
    // names the file the snapshot belonged to.
    useProjectStore.setState({ filePath: 'C:\\projects\\recovered.vproj' });
    // And the store's own New project, which reaches main through nothing else.
    useProjectStore.getState().createNew();

    expect(window.reports).toEqual([
      'C:\\projects\\opened.vproj',
      'C:\\projects\\save-as.vproj',
      'C:\\projects\\recovered.vproj',
      null,
    ]);
    window.sync.dispose();
  });

  it('stops reporting once the window is torn down', async () => {
    const window = mount();
    await window.sync.ready;
    window.sync.dispose();

    useProjectStore.setState({ filePath: 'C:\\projects\\after-dispose.vproj' });

    expect(window.reports).toEqual([]);
  });

  it('does not clear the session’s file from a window with no project of its own', async () => {
    const window = mount();
    await window.sync.ready;
    useProjectStore.setState({ filePath: 'C:\\projects\\opened.vproj', isLoaded: true });
    expect(window.reports).toEqual(['C:\\projects\\opened.vproj']);

    // What a reloading window's rebuilt store looks like: no project, no file.
    // The session's record exists to outlive exactly that, so the emptiness is
    // not a report — otherwise the file is gone by the time the window pulls it.
    useProjectStore.setState({ filePath: null, isLoaded: false });

    expect(window.reports).toEqual(['C:\\projects\\opened.vproj']);
    window.sync.dispose();
  });
});

/**
 * A UI undo of an AI step belongs to main's history, not to this window's.
 *
 * The adopted "AI edit" entry is one snapshot of a main command; reversing it
 * locally takes the whole snapshot back, while main holds the actual command
 * and its captured inverse. So the press is delegated over the editor undo/redo
 * IPC, and the result is adopted silently: the step moves across the stacks
 * untouched instead of publishing a second entry.
 */
describe('a UI undo of an adopted AI step is delegated to main', () => {
  /** Deliver main's edit push for `project`, naming its history entry. */
  function pushAgentEdit(window: Mounted, project: Project, mainEntryId: number): void {
    window.apply(JSON.stringify(project), { source: 'main', kind: 'edit', mainEntryId });
  }

  /** Let the delegated IPC promise chain settle under fake timers. */
  async function flushDelegation(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
  }

  beforeEach(() => {
    useTimelineStore.setState({ delegateHistory: null });
    useProjectStore.setState({ undoRefusal: null });
  });

  it('delegates undo and redo, adopting each result without a new entry', async () => {
    const before = createEmptyProject('Before agent');
    const after = projectWithWork('After agent');
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo') => (
      direction === 'undo'
        ? { success: true, data: before }
        : { success: true, data: after }
    ));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    window.pushes.length = 0;

    pushAgentEdit(window, after, 7);
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 7 });
    // Saved by the user since the agent edit; the delegated undo changes the
    // project again, so it must not keep reporting "saved".
    useProjectStore.setState({ hasUnsavedChanges: false });

    useTimelineStore.getState().undo();
    await flushDelegation();

    expect(requestMainHistory).toHaveBeenCalledWith('undo', 7);
    expect(controller().getProject().name).toBe('Before agent');
    // The adoption is silent for the push channel but not for the dirty flag:
    // the project changed again, so the title bar must not keep saying saved.
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
    // The step moved to redo rather than being consumed, so the UI's redo can
    // hand the same step back to main...
    expect(controller().canUndo()).toBe(false);
    expect(controller().canRedo()).toBe(true);
    // ...and the adoption published nothing: no second history entry, and no
    // snapshot echoed back to main.
    expect(window.pushes).toEqual([]);

    useTimelineStore.getState().redo();
    await flushDelegation();

    expect(requestMainHistory).toHaveBeenLastCalledWith('redo', 7);
    expect(controller().getProject().name).toBe('After agent');
    expect(controller().canUndo()).toBe(true);
    expect(controller().canRedo()).toBe(false);
    window.sync.dispose();
  });

  it('registers a synthetic main identity that arrives as an echo of a sibling snapshot', async () => {
    const before = createEmptyProject('Before branch');
    const branch = projectWithWork('Branch');
    const requestMainHistory = vi.fn(async () => ({ success: true, data: before }));
    const historyReports: HistoryRegistration[] = [];
    const window = mount({
      requestMainHistory,
      reportHistory: async (registration) => {
        historyReports.push(registration);
        return { success: true };
      },
    });
    await window.sync.ready;
    window.pushes.length = 0;

    // The panel branch arrives first as a sibling snapshot: adopted silently
    // and confirmed, with no main identity registered for it here.
    window.apply(JSON.stringify(branch), { source: 'renderer', sequence: 5 });
    expect(controller().getProject().name).toBe('Branch');
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(window.pushes).toEqual([]);

    // Main's synthetic transfer then broadcasts the same project tagged with
    // the new synthetic id. The payload is an echo; the identity is not.
    window.apply(JSON.stringify(branch), {
      source: 'main', kind: 'edit', sequence: 6, mainEntryId: 10, transferredBranch: true,
    });
    expect(controller().getProject().name).toBe('Branch');
    expect(controller().getHistorySnapshot()).toEqual([{ kind: 'main', mainEntryId: 10 }]);
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 10 });
    expect(window.pushes).toEqual([]);
    expect(historyReports[historyReports.length - 1]?.undo)
      .toEqual([{ kind: 'main', mainEntryId: 10 }]);

    // The identity is registered now, so a replay keeps ordinary dedupe.
    window.apply(JSON.stringify(branch), {
      source: 'main', kind: 'edit', sequence: 7, mainEntryId: 10,
    });
    expect(controller().getHistorySnapshot()).toEqual([{ kind: 'main', mainEntryId: 10 }]);

    // And the delegated undo names the synthetic step, not the older base.
    useTimelineStore.getState().undo();
    await flushDelegation();
    expect(requestMainHistory).toHaveBeenCalledWith('undo', 10);
    expect(controller().getProject().name).toBe('Before branch');
    window.sync.dispose();
  });

  it('retains a synthetic echo identity arriving behind a cursor move and registers it at settle', async () => {
    const before = createEmptyProject('Before branch');
    const branch = projectWithWork('Branch');
    const requestMainHistory = vi.fn(async () => ({ success: true, data: before }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    window.pushes.length = 0;

    window.apply(JSON.stringify(branch), { source: 'renderer', sequence: 5 });
    expect(controller().getHistorySnapshot()).toEqual([]);

    // A cursor move arms a pending local write without publishing an entry,
    // and the synthetic echo arrives behind it. The identity must be
    // retained, not adopted over the cursor and not dropped: main stamps
    // the transfer marker exactly once.
    controller().setPlayhead(50);
    window.apply(JSON.stringify(branch), {
      source: 'main', kind: 'edit', sequence: 6, mainEntryId: 10, transferredBranch: true,
    });
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(controller().getProject().name).toBe('Branch');
    expect(controller().getProject().timeline.playheadFrame).toBe(50);
    expect(window.pushes).toEqual([]);

    // The cursor push settles: the retained identity registers in place,
    // preserving the latest local project (cursor included) exactly.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    await flushDelegation();
    expect(window.pushes).toHaveLength(1);
    expect(JSON.parse(window.pushes[0]!).timeline.playheadFrame).toBe(50);
    expect(controller().getHistorySnapshot()).toEqual([{ kind: 'main', mainEntryId: 10 }]);
    expect(controller().getProject().name).toBe('Branch');
    expect(controller().getProject().timeline.playheadFrame).toBe(50);

    // And the delegated undo names the synthetic step.
    useTimelineStore.getState().undo();
    await flushDelegation();
    expect(requestMainHistory).toHaveBeenCalledWith('undo', 10);
    expect(controller().getProject().name).toBe('Before branch');
    window.sync.dispose();
  });

  it('does not register a synthetic echo above an authored local edit', async () => {
    const branch = projectWithWork('Branch');
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    // The survivor adopts the panel branch silently, then authors its own
    // edit on top of it and settles that push.
    window.apply(JSON.stringify(branch), { source: 'renderer', sequence: 5 });
    controller().addTrack('video', 'Survivor edit');
    const trackCount = controller().getProject().timeline.tracks.length;
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    await flushDelegation();
    expect(controller().getHistorySnapshot().at(-1)?.kind).toBe('local');

    // The synthetic echo now arrives carrying the survivor's own confirmed
    // project. Registering it above the local edit would invert the undo
    // order (undoing the synthetic in main would restore the pre-panel
    // snapshot and discard the survivor edit), so it stays unregistered
    // and the local project is preserved exactly.
    window.apply(JSON.stringify(controller().getProject()), {
      source: 'main', kind: 'edit', sequence: 9, mainEntryId: 10, transferredBranch: true,
    });
    expect(controller().getHistorySnapshot().some(
      (entry) => entry.kind === 'main' && entry.mainEntryId === 10,
    )).toBe(false);
    expect(controller().getHistorySnapshot().at(-1)?.kind).toBe('local');
    expect(controller().getProject().timeline.tracks).toHaveLength(trackCount);
    window.sync.dispose();
  });

  it('settles the sole shadow when a main undo empties the stack', async () => {
    const before = createEmptyProject('Before only');
    const after = projectWithWork('Only entry');
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo') => (
      direction === 'undo'
        ? { success: true, data: before }
        : { success: true, data: after, entryId: 10 }
    ));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    window.pushes.length = 0;

    window.apply(JSON.stringify(after), { source: 'main', kind: 'edit', mainEntryId: 10 });
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 10 });

    // Agent undo in main emptied its stack: the broadcast names the entry
    // that moved to redo. The shadow settles across instead of the restored
    // snapshot stacking as a new local step over it.
    window.apply(JSON.stringify(before), {
      source: 'main', kind: 'edit', mainUndoneEntryId: 10,
    });
    expect(controller().getProject().name).toBe('Before only');
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(controller().getHistoryRedoSnapshot()).toEqual([{ kind: 'main', mainEntryId: 10 }]);
    expect(controller().canUndo()).toBe(false);
    expect(controller().canRedo()).toBe(true);
    expect(window.pushes).toEqual([]);

    // A later broadcast of the same transition carrying a changed snapshot
    // (a playhead move in main's window) must not publish over that redo:
    // the named entry is matched by id on redo and the project is adopted
    // entry-free, so the redo survives.
    window.apply(JSON.stringify({
      ...before,
      timeline: { ...before.timeline, playheadFrame: 42 },
    }), { source: 'main', kind: 'edit', mainUndoneEntryId: 10 });
    expect(controller().getProject().timeline.playheadFrame).toBe(42);
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(controller().getHistoryRedoSnapshot()).toEqual([{ kind: 'main', mainEntryId: 10 }]);
    expect(controller().canRedo()).toBe(true);

    // The UI redo delegates the settled step back to main.
    useTimelineStore.getState().redo();
    await flushDelegation();
    expect(requestMainHistory).toHaveBeenCalledWith('redo', 10);
    expect(controller().getProject().name).toBe('Only entry');
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 10 });
    window.sync.dispose();
  });

  it('settles a known redo entry when its replay broadcast echoes the current project', async () => {
    const before = createEmptyProject('Before only');
    const after = projectWithWork('Only entry');
    const window = mount();
    await window.sync.ready;
    window.pushes.length = 0;

    window.apply(JSON.stringify(after), { source: 'main', kind: 'edit', mainEntryId: 10 });
    window.apply(JSON.stringify(before), {
      source: 'main', kind: 'edit', mainUndoneEntryId: 10,
    });
    expect(controller().getHistoryRedoSnapshot()).toEqual([{ kind: 'main', mainEntryId: 10 }]);
    expect(controller().getProject()).toEqual(before);

    // Agent redo in main replays the entry: the payload is byte-identical
    // to the confirmed snapshot, so this arrives as an echo - but the
    // identity names the entry on redo, which settles forward by id
    // without touching the project.
    window.apply(JSON.stringify(before), { source: 'main', kind: 'edit', mainEntryId: 10 });
    expect(controller().getHistorySnapshot()).toEqual([{ kind: 'main', mainEntryId: 10 }]);
    expect(controller().getHistoryRedoSnapshot()).toEqual([]);
    expect(controller().canUndo()).toBe(true);
    expect(controller().canRedo()).toBe(false);
    expect(controller().getProject()).toEqual(before);
    expect(window.pushes).toEqual([]);
    window.sync.dispose();
  });

  it('keeps both stacks intact and shows main’s reason when it refuses', async () => {
    const after = projectWithWork('After agent');
    const reason = 'Cannot undo: the project changed since that step was applied, so undoing '
      + 'it would overwrite work done since. Undo it from the window instead.';
    const requestMainHistory = vi.fn(async () => (
      { success: false, data: after, error: reason }
    ));
    const window = mount({ requestMainHistory });
    await window.sync.ready;

    pushAgentEdit(window, after, 7);
    useTimelineStore.getState().undo();
    await flushDelegation();

    expect(requestMainHistory).toHaveBeenCalledWith('undo', 7);
    // Nothing was applied or moved: the refusal consumes nothing.
    expect(controller().getProject()).toEqual(after);
    expect(controller().canUndo()).toBe(true);
    expect(controller().canRedo()).toBe(false);
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 7 });
    // The reason is main's own sentence, kept verbatim for the app notice.
    expect(useProjectStore.getState().undoRefusal).toBe(reason);
    window.sync.dispose();
  });

  /** Deliver one collapsed agent turn naming every main entry it published. */
  function pushAgentGroup(
    window: Mounted,
    project: Project,
    mainEntryIds: number[],
  ): void {
    window.apply(JSON.stringify(project), {
      source: 'main',
      kind: 'edit',
      mainEntryId: mainEntryIds[mainEntryIds.length - 1],
      mainEntryIds,
    });
  }

  it('delegates a grouped turn whole in both directions against the real main stack', async () => {
    // Main owns one entry per command in the turn; the window holds one
    // grouped step for all three.
    const main = new EditorController(createEmptyProject('Main'));
    main.adoptProject({ ...main.getProject(), name: 'One' });
    main.adoptProject({ ...main.getProject(), name: 'Two' });
    main.adoptProject({ ...main.getProject(), name: 'Three' });
    const afterThree = main.getProject();
    const ids = [1, 2, 3];
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo') => {
      const success = direction === 'undo' ? main.undo() : main.redo();
      const refusal = success ? null : main.undoRefusalMessage(direction);
      return {
        success,
        data: main.getProject(),
        ...(success && direction === 'redo' ? { entryId: main.getUndoEntryId() } : {}),
        ...(refusal ? { error: refusal } : {}),
      };
    });
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    window.pushes.length = 0;

    pushAgentGroup(window, afterThree, ids);
    expect(controller().undoOrigin()).toEqual({
      origin: 'main', mainEntryId: 3, mainEntryIds: [1, 2, 3],
    });
    expect(controller().getProject().name).toBe('Three');

    useTimelineStore.getState().undo();
    await flushDelegation();

    // One press, three delegated undos in reverse order, each naming the
    // entry main must still hold on top for that call.
    expect(requestMainHistory.mock.calls).toEqual([
      ['undo', 3],
      ['undo', 2],
      ['undo', 1],
    ]);
    expect(controller().getProject().name).toBe('Main');
    expect(main.canUndo()).toBe(false);
    expect(controller().canUndo()).toBe(false);
    expect(controller().canRedo()).toBe(true);
    // The completed undo folds the settled singles back into one grouped
    // redo step, so the reverse press below is again a whole-group step.
    expect(controller().redoOrigin()).toEqual({
      origin: 'main', mainEntryId: 3, mainEntryIds: [1, 2, 3],
    });
    expect(window.pushes).toEqual([]);

    useTimelineStore.getState().redo();
    await flushDelegation();

    // Redo replays the same group forward, again as one press.
    expect(requestMainHistory.mock.calls.slice(3)).toEqual([
      ['redo', 1],
      ['redo', 2],
      ['redo', 3],
    ]);
    expect(controller().getProject().name).toBe('Three');
    expect(controller().getProject()).toEqual(afterThree);
    expect(controller().canUndo()).toBe(true);
    expect(controller().canRedo()).toBe(false);
    expect(controller().undoOrigin()).toEqual({
      origin: 'main', mainEntryId: 3, mainEntryIds: [1, 2, 3],
    });
    window.sync.dispose();
  });

  it('stops a grouped delegation at a mid-group refusal and adopts main current project', async () => {
    const afterTwo = projectWithWork('After two');
    const afterThree = projectWithWork('After three');
    const reason = 'Cannot undo: main refused the second step of the turn.';
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo', entryId?: number) => {
      if (direction === 'undo' && entryId === 9) {
        return { success: true, data: afterTwo };
      }
      return { success: false, data: afterTwo, error: reason };
    });
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    window.pushes.length = 0;

    pushAgentGroup(window, afterThree, [7, 8, 9]);
    useTimelineStore.getState().undo();
    await flushDelegation();

    // The third member was never delegated after the refusal.
    expect(requestMainHistory.mock.calls).toEqual([['undo', 9], ['undo', 8]]);
    // Main current project was adopted silently over the intermediate one,
    // and both stacks name exactly the prefix main still holds: 8 remains to
    // undo, 9 is the settled redo.
    expect(controller().getProject()).toEqual(afterTwo);
    expect(controller().getHistorySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
    ]);
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 8 });
    expect(controller().redoOrigin()).toEqual({ origin: 'main', mainEntryId: 9 });
    expect(useProjectStore.getState().undoRefusal).toBe(reason);
    expect(window.pushes).toEqual([]);
    window.sync.dispose();
  });

  it('aborts a grouped undo before any delegation when the split report cannot be delivered', async () => {
    const after = projectWithWork('After turn');
    const before = createEmptyProject('Before turn');
    let failReports = true;
    const reportHistory = vi.fn(async () => {
      if (failReports) throw new Error('ipc down');
      return { success: true };
    });
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo') => (
      direction === 'undo'
        ? { success: true, data: before }
        : { success: true, data: after }
    ));
    const window = mount({ requestMainHistory, reportHistory });
    await window.sync.ready;
    pushAgentGroup(window, after, [7, 8, 9]);

    useTimelineStore.getState().undo();
    await flushDelegation();
    await flushDelegation();

    // Main never accepted the split registration, so no member was ever
    // sent: the group was folded back whole and the refusal says why.
    expect(requestMainHistory).not.toHaveBeenCalled();
    expect(controller().undoOrigin()).toEqual({
      origin: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9],
    });
    expect(controller().getProject()).toEqual(after);
    expect(useProjectStore.getState().undoRefusal).toContain('could not confirm its history');

    // Failure rolled the dedup markers back, so the retry press resends the
    // split report and only then delegates the whole group.
    failReports = false;
    useTimelineStore.getState().undo();
    await flushDelegation();
    await flushDelegation();

    expect(requestMainHistory.mock.calls).toEqual([
      ['undo', 9],
      ['undo', 8],
      ['undo', 7],
    ]);
    expect(controller().getProject().name).toBe('Before turn');
    window.sync.dispose();
  });

  it('retries a rejected split report before sending the first grouped member', async () => {
    const after = projectWithWork('After turn');
    const before = createEmptyProject('Before turn');
    let failNextReport = false;
    const reportHistory = vi.fn(async () => {
      if (failNextReport) {
        failNextReport = false;
        return { success: false };
      }
      return { success: true };
    });
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo') => (
      direction === 'undo'
        ? { success: true, data: before }
        : { success: true, data: after }
    ));
    const window = mount({ requestMainHistory, reportHistory });
    await window.sync.ready;
    pushAgentGroup(window, after, [7, 8, 9]);
    reportHistory.mockClear();
    requestMainHistory.mockClear();
    failNextReport = true;

    useTimelineStore.getState().undo();
    await flushDelegation();
    await flushDelegation();

    // The { success: false } reply counts as non-delivery: the retry report
    // lands before the first member call is issued.
    expect(reportHistory.mock.invocationCallOrder[1]).toBeLessThan(
      requestMainHistory.mock.invocationCallOrder[0],
    );
    expect(requestMainHistory.mock.calls).toEqual([
      ['undo', 9],
      ['undo', 8],
      ['undo', 7],
    ]);
    expect(controller().getProject().name).toBe('Before turn');
    window.sync.dispose();
  });

  it('keeps settled progress and stops when a mid-group settle report cannot be delivered', async () => {
    const afterTwo = projectWithWork('After two');
    const afterOne = projectWithWork('After one');
    const before = createEmptyProject('Before turn');
    const afterThree = projectWithWork('After three');
    let failReports = false;
    const reportHistory = vi.fn(async () => {
      if (failReports) throw new Error('ipc down');
      return { success: true };
    });
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo', entryId?: number) => {
      if (direction !== 'undo') return { success: false, data: afterThree };
      if (entryId === 9) {
        // Delivery starts failing exactly at this member's settle report.
        failReports = true;
        return { success: true, data: afterTwo };
      }
      if (entryId === 8) return { success: true, data: afterOne };
      return { success: true, data: before };
    });
    const window = mount({ requestMainHistory, reportHistory });
    await window.sync.ready;
    pushAgentGroup(window, afterThree, [7, 8, 9]);

    useTimelineStore.getState().undo();
    await flushDelegation();
    await flushDelegation();

    // Only the first member was delegated; its settlement stands, the rest
    // stay on the stack, and no further member was sent against a stale
    // ledger.
    expect(requestMainHistory.mock.calls).toEqual([['undo', 9]]);
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 8 });
    expect(controller().redoOrigin()).toEqual({ origin: 'main', mainEntryId: 9 });
    expect(controller().getProject()).toEqual(afterTwo);
    expect(useProjectStore.getState().undoRefusal).toContain('only partly undone');

    failReports = false;
    useTimelineStore.getState().undo();
    await flushDelegation();
    expect(requestMainHistory.mock.calls).toEqual([['undo', 9], ['undo', 8]]);
    expect(controller().getProject()).toEqual(afterOne);
    window.sync.dispose();
  });

  it('reconciles an intervening main entry named by a mid-group mismatch refusal', async () => {
    const afterTwo = projectWithWork('After two');
    const afterThree = projectWithWork('After three');
    const afterTen = projectWithWork('After ten');
    const reason = 'Cannot undo: main history moved since that step was shown.';
    const holder: { window: Mounted | null } = { window: null };
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo', entryId?: number) => {
      if (direction === 'undo' && entryId === 9) {
        // An intervening publish lands while the delegation is in flight:
        // its push is held behind the delegation, exactly as in production.
        holder.window!.apply(JSON.stringify(afterTen), {
          source: 'main', kind: 'edit', mainEntryId: 10,
        });
        return { success: true, data: afterTwo };
      }
      if (direction === 'undo' && entryId === 8) {
        return { success: false, data: afterTen, error: reason, entryId: 10 };
      }
      if (direction === 'undo' && entryId === 10) {
        return { success: true, data: afterTwo };
      }
      return { success: false, data: afterTwo, error: reason };
    });
    const window = mount({ requestMainHistory });
    holder.window = window;
    await window.sync.ready;
    pushAgentGroup(window, afterThree, [7, 8, 9]);

    useTimelineStore.getState().undo();
    await flushDelegation();
    await flushDelegation();

    expect(requestMainHistory.mock.calls).toEqual([['undo', 9], ['undo', 8]]);
    expect(controller().getProject()).toEqual(afterTen);
    // Entry 10 was registered from the refusal identity, so the held push
    // replayed as an echo without duplicating it - and the next undo targets
    // entry 10, not the refused member 8.
    expect(controller().getHistorySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
      { kind: 'main', mainEntryId: 10 },
    ]);
    // The intervening publish truncates redo on both sides (main's redo
    // stack clears on publish, and adopting entry 10 mirrors that here).
    expect(controller().redoOrigin()).toBeNull();
    expect(controller().canRedo()).toBe(false);
    expect(useProjectStore.getState().undoRefusal).toBe(reason);

    useTimelineStore.getState().undo();
    await flushDelegation();
    expect(requestMainHistory.mock.calls).toEqual([
      ['undo', 9],
      ['undo', 8],
      ['undo', 10],
    ]);
    expect(controller().getProject()).toEqual(afterTwo);
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 8 });
    window.sync.dispose();
  });

  it('undoes an untagged burst locally from its snapshot, without delegating', async () => {
    // The eligibility fallback for bursts that cannot be stamped as a group
    // (diverged ledger, missing base prefix, sibling windows): the adopted
    // step carries no main origin, so Undo reverses the snapshot here and
    // never asks main - the working path those bursts keep.
    const requestMainHistory = vi.fn(async () => ({
      success: true,
      data: createEmptyProject('Never adopted'),
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    const before = controller().getProject();

    window.apply(JSON.stringify(projectWithWork('Burst result')), {
      source: 'main', kind: 'edit',
    });
    expect(controller().undoOrigin()).toBeNull();
    expect(controller().getProject().name).toBe('Burst result');

    useTimelineStore.getState().undo();
    await flushDelegation();

    expect(requestMainHistory).not.toHaveBeenCalled();
    expect(controller().getProject()).toEqual(before);
    expect(controller().canRedo()).toBe(true);
    window.sync.dispose();
  });

  it('leaves an ordinary UI edit on the local stack', async () => {
    const requestMainHistory = vi.fn(async () => ({
      success: true,
      data: createEmptyProject('Never adopted'),
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;

    const before = controller().getTracks().map((track) => track.id);
    controller().addTrack('video', 'Local edit');
    expect(controller().getTracks()).toHaveLength(before.length + 1);

    useTimelineStore.getState().undo();

    expect(requestMainHistory).not.toHaveBeenCalled();
    expect(controller().getTracks().map((track) => track.id)).toEqual(before);
    expect(controller().canRedo()).toBe(true);
    window.sync.dispose();
  });

  it('does not resurrect a stale main snapshot after a UI edit followed the agent', async () => {
    // Main's real history, so the guard that refuses is the one under test and
    // not a stub.
    const main = new EditorController(createEmptyProject('Main'));
    main.addClip({ assetId: 'asset-1', trackId: 'v1', startFrame: 0, durationFrames: 30 });
    const preAgent = main.getProject();
    main.adoptProject({ ...main.getProject(), name: 'Agent edit' });
    const agentState = main.getProject();
    const agentEntryId = main.getUndoEntryId()!;

    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo') => {
      const success = direction === 'undo' ? main.undo() : main.redo();
      const refusal = success ? null : main.undoRefusalMessage(direction);
      return { success, data: main.getProject(), ...(refusal ? { error: refusal } : {}) };
    });
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, agentState, agentEntryId);

    // The user edits after the agent, and the edit reaches main as the mirror
    // write it is: main's agent entry now holds an inverse of a project that
    // no longer exists.
    controller().addTrack('video', 'User edit');
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    main.setProjectFromMirror(JSON.parse(window.pushes[window.pushes.length - 1]));

    // The first press undoes the user's own edit locally, and is mirrored too.
    useTimelineStore.getState().undo();
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    main.setProjectFromMirror(JSON.parse(window.pushes[window.pushes.length - 1]));

    // The second reaches the agent step, and main refuses it.
    useTimelineStore.getState().undo();
    await flushDelegation();

    expect(requestMainHistory).toHaveBeenCalledWith('undo', agentEntryId);
    expect(main.getUndoRefusal()).toBe('stale');
    expect(useProjectStore.getState().undoRefusal).toBe(main.undoRefusalMessage('undo'));
    // The pre-agent project was NOT adopted over the live one...
    expect(controller().getProject()).toEqual(main.getProject());
    expect(controller().getProject().name).not.toBe(preAgent.name);
    // ...and the step is still there, unconsumed.
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: agentEntryId });
    window.sync.dispose();
  });

  it('applies nothing when the window is disposed during the round trip', async () => {
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    useTimelineStore.getState().undo();
    // Torn down while main is still answering: the reply must not reach the
    // store, whose controller may already belong to a later mount.
    window.sync.dispose();
    resolveReply!({ success: true, data: createEmptyProject('Never adopted') });
    await flushDelegation();

    expect(controller().getProject().name).toBe('After agent');
    expect(controller().canUndo()).toBe(true);
  });

  it('queues a second press behind the delegated one instead of running it locally', async () => {
    const replies: Array<(reply: unknown) => void> = [];
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      replies.push(resolve);
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    // A local step sits on redo, so a naive redo press would reapply it while
    // the delegated undo is still in flight.
    controller().addTrack('video', 'Local redoable');
    controller().undo();
    const localRedoTop = controller().getProject();
    expect(controller().canRedo()).toBe(true);
    // Let the local push settle: the press waits for it by design.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    useTimelineStore.getState().undo();
    useTimelineStore.getState().redo();
    replies[0]({ success: true, data: createEmptyProject('After delegated undo') });
    await flushDelegation();

    // The AI step moved to redo, and the queued press delegated it rather than
    // replaying the local step underneath.
    expect(requestMainHistory).toHaveBeenCalledTimes(2);
    expect(requestMainHistory).toHaveBeenNthCalledWith(1, 'undo', 7);
    expect(requestMainHistory).toHaveBeenNthCalledWith(2, 'redo', 7);
    expect(controller().getProject()).not.toEqual(localRedoTop);

    replies[1]({ success: true, data: projectWithWork('After agent') });
    await flushDelegation();
    expect(controller().getProject().name).toBe('After agent');
    window.sync.dispose();
  });

  it('reconciles the latest local snapshot when a delegation ends after a mid-flight ack deferred it', async () => {
    let releaseWrite: (() => void) | null = null;
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseWrite = resolve;
          });
          return { success: true, sequence: 2 };
        }
        return { success: true, sequence: calls === 3 ? 10 : calls };
      },
      requestMainHistory,
    });
    await window.sync.ready;
    window.pushes.length = 0;
    useProjectStore.setState({ droppedSync: null });
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    // The delegation starts, then a local write is sent and undone back to
    // the exact confirmed snapshot while both its ack and the delegation
    // reply are still outstanding.
    useTimelineStore.getState().undo();
    const withClip = new EditorController(controller().getProject());
    withClip.addClip({ assetId: 'local', trackId: 'v1', startFrame: 42 });
    controller().adoptProject(withClip.getProject());
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(controller().undo()).toBe(true);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // A held main push based on the in-flight write, then its ack lands
    // while the delegation is still in flight: reconcile defers.
    const agent = new EditorController(withClip.getProject());
    agent.moveClip(agent.getClips()[0].id, 99);
    window.apply(JSON.stringify(agent.getProject()), {
      source: 'main',
      kind: 'edit',
      sequence: 5,
    });
    releaseWrite!();
    await flushDelegation();

    // The delegation is refused, so nothing adopts over the undone state —
    // but main still holds the acknowledged write until the latest local
    // snapshot is reconciled to it at delegation end.
    resolveReply!({
      success: false,
      data: controller().getProject(),
      error: 'Cannot undo: newer work is in the way.',
    });
    await flushDelegation();
    await flushDelegation();

    expect(window.pushes).toHaveLength(2);
    expect(JSON.parse(window.pushes[1]).timeline.clips[0].startFrame).toBe(30);
    expect(controller().getProject().name).toBe('After agent');
    expect(controller().getClips()[0].startFrame).toBe(30);
    expect(useProjectStore.getState().droppedSync).toEqual({ kind: 'edit', dropped: 1 });
    expect(useProjectStore.getState().undoRefusal).toBe('Cannot undo: newer work is in the way.');
    window.sync.dispose();
  });

  it('cancels a press queued behind a cursor write that fails, instead of replaying it after a later delegation', async () => {
    let calls = 0;
    const requestMainHistory = vi.fn(async () => ({
      success: true,
      data: createEmptyProject('Before agent'),
      sequence: 5,
    }));
    const window = mount({
      reply: async () => {
        calls += 1;
        return calls === 2
          ? { success: false, error: 'rejected' }
          : { success: true, sequence: calls };
      },
      requestMainHistory,
    });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    // A cursor write is outstanding; the undo press queues behind it.
    controller().setPlayhead(10);
    useTimelineStore.getState().undo();
    expect(requestMainHistory).not.toHaveBeenCalled();

    // The cursor write fails: the queued press is settled visibly with it.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(useProjectStore.getState().undoRefusal).toContain('cancelled');

    // A fresh press delegates exactly once — the cancelled press is not
    // replayed behind it to move a second step.
    useTimelineStore.getState().undo();
    await flushDelegation();
    await flushDelegation();
    expect(requestMainHistory).toHaveBeenCalledTimes(1);
    expect(controller().getProject().name).toBe('Before agent');

    // The successful reply superseded the failed cursor snapshot: the
    // unsent hold is released, so a newer main edit now applies at once.
    window.apply(JSON.stringify(projectWithWork('Later agent')), {
      source: 'main',
      kind: 'edit',
      sequence: 9,
    });
    expect(controller().getProject().name).toBe('Later agent');
    window.sync.dispose();
  });

  it('applies a held agent edit broadcast after a delegated undo instead of reconciling the undo result over it', async () => {
    let releaseCursor: (() => void) | null = null;
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseCursor = resolve;
          });
          return { success: true, sequence: 2 };
        }
        return { success: true, sequence: calls };
      },
      requestMainHistory,
    });
    await window.sync.ready;
    window.pushes.length = 0;
    useProjectStore.setState({ droppedSync: null });
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    // A cursor write goes out and its ack is held; moving back to the
    // confirmed playhead clears pendingLocal through the needsPush settle.
    controller().setPlayhead(10);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    controller().setPlayhead(0);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // The delegated undo settles while the cursor ack is still outstanding,
    // and a further agent edit broadcast after the reply is held behind
    // the delegation.
    useTimelineStore.getState().undo();
    const agent = new EditorController(projectWithWork('After agent'));
    agent.moveClip(agent.getClips()[0].id, 99);
    window.apply(JSON.stringify(agent.getProject()), {
      source: 'main',
      kind: 'edit',
      sequence: 5,
    });
    resolveReply!({
      success: true,
      data: createEmptyProject('Before agent'),
      sequence: 4,
    });
    await flushDelegation();

    // The late cursor ack lands: its recorded snapshot must not turn the
    // settled undo result into an unconfirmed snapshot to push over the
    // held agent edit. The held edit applies first; nothing is re-pushed.
    releaseCursor!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(window.pushes).toHaveLength(1);
    expect(controller().getProject().name).toBe('After agent');
    expect(controller().getClips()[0].startFrame).toBe(99);
    expect(useProjectStore.getState().droppedSync).toBeNull();
    window.sync.dispose();
  });

  it('applies a held sibling snapshot sequenced after a delegated undo instead of reconciling the undo result over it', async () => {
    let releaseCursor: (() => void) | null = null;
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseCursor = resolve;
          });
          return { success: true, sequence: 2 };
        }
        return { success: true, sequence: calls };
      },
      requestMainHistory,
    });
    await window.sync.ready;
    window.pushes.length = 0;
    useProjectStore.setState({ droppedSync: null });
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    controller().setPlayhead(10);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    controller().setPlayhead(0);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    // Delegated undo settles (sequence 4) while the cursor ack is held; a
    // sibling snapshot sequenced after it (5) is held behind the delegation.
    useTimelineStore.getState().undo();
    const sibling = new EditorController(createEmptyProject('Before agent'));
    sibling.setPlayhead(77);
    window.apply(JSON.stringify(sibling.getProject()), { source: 'renderer', sequence: 5 });
    resolveReply!({
      success: true,
      data: createEmptyProject('Before agent'),
      sequence: 4,
    });
    await flushDelegation();

    // The late cursor ack lands: the held sibling snapshot drains before
    // any reconcile push, so nothing resends the undo result over it.
    releaseCursor!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(window.pushes).toHaveLength(1);
    expect(controller().getProject().name).toBe('Before agent');
    expect(controller().getPlayhead()).toBe(77);
    expect(useProjectStore.getState().droppedSync).toBeNull();
    window.sync.dispose();
  });

  it('does not send a chain-queued snapshot superseded by a delegated undo', async () => {
    let releaseCursor: (() => void) | null = null;
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    let calls = 0;
    const window = mount({
      reply: async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseCursor = resolve;
          });
          return { success: true, sequence: 2 };
        }
        return { success: true, sequence: calls === 3 ? 10 : calls };
      },
      requestMainHistory,
    });
    await window.sync.ready;
    window.pushes.length = 0;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    // Cursor 10 is in flight (ack held); cursor 20 queues behind it on the
    // transmission chain with a history registration naming the shadow.
    controller().setPlayhead(10);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    controller().setPlayhead(20);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(1);

    // Back to the confirmed playhead: pendingLocal clears, and the delegated
    // undo can start and settle over the queued cursor-20 snapshot.
    controller().setPlayhead(0);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    useTimelineStore.getState().undo();
    resolveReply!({
      success: true,
      data: createEmptyProject('Before agent'),
      sequence: 4,
    });
    await flushDelegation();

    // The cursor-10 ack lands: reconcile pushes the undo result, and the
    // superseded cursor-20 snapshot is never sent — main never sees the
    // pre-undo project with a registration it can no longer line up.
    releaseCursor!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(window.pushes).toHaveLength(2);
    expect(JSON.parse(window.pushes[0]).timeline.playheadFrame).toBe(10);
    expect(JSON.parse(window.pushes[1]).name).toBe('Before agent');
    expect(JSON.parse(window.pushes[1]).timeline.playheadFrame).toBe(0);
    expect(controller().getProject().name).toBe('Before agent');
    window.sync.dispose();
  });

  it('does not let a held cursor push restore content older than the settled undo', async () => {
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    useTimelineStore.getState().undo();
    // Sent before main processed the undo: it carries the pre-undo document
    // plus a cursor, and it is held until the reply. It carries no sequence,
    // so the legacy seq-absent content heuristic is what drops it.
    const stale = new EditorController(controller().getProject());
    stale.setPlayhead(45);
    window.apply(JSON.stringify(stale.getProject()), { source: 'main', kind: 'playhead' });
    resolveReply!({ success: true, data: createEmptyProject('Settled') });
    await flushDelegation();

    // A cursor is not work: the older document it came with is dropped, and
    // only the settled project stands.
    expect(controller().getProject().name).toBe('Settled');
    window.sync.dispose();
  });

  it('does not apply a held main edit at or below the reply sequence', async () => {
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    useTimelineStore.getState().undo();
    // Broadcast before main processed the undo, so it carries the pre-step
    // document in an edit snapshot, held until the reply. Its sequence is the
    // reply's own watermark: at the gate, therefore stale.
    window.apply(JSON.stringify(projectWithWork('Stale held edit')), {
      source: 'main',
      kind: 'edit',
      sequence: 5,
    });
    resolveReply!({ success: true, data: createEmptyProject('Settled'), sequence: 5 });
    await flushDelegation();

    // Only the settled project stands, and the held edit left no undo step.
    expect(controller().getProject().name).toBe('Settled');
    expect(controller().canUndo()).toBe(false);
    expect(controller().canRedo()).toBe(true);
    window.sync.dispose();
  });

  it('applies a held main edit above the reply sequence', async () => {
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    useTimelineStore.getState().undo();
    // Broadcast after main processed the step, so it is newer than the reply
    // and must survive the drain even though it arrived during the flight.
    window.apply(JSON.stringify(projectWithWork('Newer held edit')), {
      source: 'main',
      kind: 'edit',
      sequence: 6,
    });
    resolveReply!({ success: true, data: createEmptyProject('Settled'), sequence: 5 });
    await flushDelegation();

    expect(controller().getProject().name).toBe('Newer held edit');
    expect(controller().canUndo()).toBe(true);
    window.sync.dispose();
  });

  it('adopts the reply file path when the held push announcing it is gated out', async () => {
    const resolvers: Array<(reply: unknown) => void> = [];
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolvers.push(resolve);
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    // Settle the step onto the redo stack first, so the press under test is a
    // delegated redo of the adopted main step.
    useTimelineStore.getState().undo();
    resolvers[0]({ success: true, data: createEmptyProject('Before agent') });
    await flushDelegation();
    expect(controller().canRedo()).toBe(true);
    // A loaded window follows the session document; an unloaded one waits for
    // its pull and would (correctly) not adopt the reply's path here.
    useProjectStore.setState({ isLoaded: true, filePath: 'C:\\projects\\before.vproj' });
    window.reports.length = 0;

    useTimelineStore.getState().redo();
    // Broadcast before main processed the redo: gated out at drain by the
    // reply watermark, but it is the broadcast carrying the switched file's
    // announcement — another window applying it would spend that announcement
    // for the session, so the path must arrive with the reply instead.
    window.apply(JSON.stringify(projectWithWork('Stale held edit')), {
      source: 'main',
      kind: 'edit',
      sequence: 5,
      filePath: 'C:\\projects\\switched.vproj',
    });
    resolvers[1]({
      success: true,
      data: createEmptyProject('Settled by redo'),
      sequence: 5,
      filePath: 'C:\\projects\\switched.vproj',
    });
    await flushDelegation();

    // The settled project stands, named and filed as the reply's document,
    // and the gated edit left no step of its own.
    expect(controller().getProject().name).toBe('Settled by redo');
    expect(useProjectStore.getState().filePath).toBe('C:\\projects\\switched.vproj');
    expect(useProjectStore.getState().name).toBe('Settled by redo');
    // Adopted locally only: the reply path was never reported back, so it
    // cannot re-arm in main if the session record has since moved on (a
    // new_project after the reply was produced, say). Local path changes
    // still report and arm, as the path-reporting suites pin.
    expect(window.reports).toEqual([]);
    expect(controller().undoOrigin()).toEqual({ origin: 'main', mainEntryId: 7 });
    window.sync.dispose();
  });

  it('keeps a sibling edit that arrives while the undo is in flight', async () => {
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    useTimelineStore.getState().undo();
    // Main accepted another window's edit after processing the undo, and that
    // snapshot reaches this window before the undo reply does.
    window.apply(JSON.stringify(createEmptyProject('Sibling edit')), {
      source: 'renderer',
      sequence: 9,
    });
    resolveReply!({ success: true, data: createEmptyProject('Post undo') });
    await flushDelegation();

    // The reply predates the sibling snapshot, so it must not replace it.
    expect(controller().getProject().name).toBe('Sibling edit');
    window.sync.dispose();
  });

  it('rejects a held sibling snapshot that predates the delegated step', async () => {
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    const window = mount({ requestMainHistory });
    // The mount push is acknowledged as sequence 1.
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    useTimelineStore.getState().undo();
    // A sibling cursor snapshot main accepted BEFORE it processed the undo:
    // it still carries the clip the undo removes.
    window.apply(JSON.stringify(projectWithWork('Stale sibling')), {
      source: 'renderer',
      sequence: 2,
    });
    // Main had accepted up to sequence 5 when it applied the step.
    resolveReply!({ success: true, data: createEmptyProject('Post undo'), sequence: 5 });
    await flushDelegation();

    expect(controller().getProject().name).toBe('Post undo');

    // A sibling edit accepted AFTER the step is newer, and still applies.
    window.apply(JSON.stringify(createEmptyProject('Newer sibling')), {
      source: 'renderer',
      sequence: 6,
    });
    expect(controller().getProject().name).toBe('Newer sibling');
    window.sync.dispose();
  });

  it('does not raise a refusal for a step the document no longer holds', async () => {
    let resolveReply: ((reply: unknown) => void) | null = null;
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveReply = resolve;
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);

    useTimelineStore.getState().undo();
    // The user opens another project while the press is in flight.
    controller().loadProject(createEmptyProject('Other document'));
    resolveReply!({
      success: false,
      data: projectWithWork('After agent'),
      error: 'Cannot undo: the project changed since that step was applied.',
    });
    await flushDelegation();

    // The refusal belongs to the document that was replaced, not this one.
    expect(useProjectStore.getState().undoRefusal).toBeNull();
    window.sync.dispose();
  });

  it('restores a delegated agent step exactly once on redo', async () => {
    const main = new EditorController(createEmptyProject('Main'));
    main.adoptProject({ ...main.getProject(), name: 'Agent edit' });
    const agentState = main.getProject();
    const agentEntryId = main.getUndoEntryId()!;
    const requestMainHistory = vi.fn(async (direction: 'undo' | 'redo') => {
      const success = direction === 'undo' ? main.undo() : main.redo();
      const refusal = success ? null : main.undoRefusalMessage(direction);
      return {
        success,
        data: main.getProject(),
        entryId: success ? main.getUndoEntryId() : undefined,
        ...(refusal ? { error: refusal } : {}),
      };
    });
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, agentState, agentEntryId);

    useTimelineStore.getState().undo();
    await flushDelegation();
    useTimelineStore.getState().redo();
    await flushDelegation();

    expect(requestMainHistory).toHaveBeenNthCalledWith(1, 'undo', agentEntryId);
    expect(requestMainHistory).toHaveBeenNthCalledWith(2, 'redo', agentEntryId);
    expect(controller().getProject()).toEqual(main.getProject());
    // One shadow entry, not a duplicate appended by the redo.
    expect(controller().getHistorySnapshot()).toEqual([
      { kind: 'main', mainEntryId: agentEntryId },
    ]);
    window.sync.dispose();
  });

  it('queues an empty-stack redo behind the pending push and surfaces main’s refusal', async () => {
    const reason = 'Cannot redo: newer edits or undone steps are in the way.';
    let calls = 0;
    const requestMainHistory = vi.fn(async (
      direction: 'undo' | 'redo',
      entryId?: number,
    ) => {
      calls += 1;
      if (calls === 1) return { success: true, data: createEmptyProject('After delegated undo') };
      expect(direction).toBe('redo');
      expect(entryId).toBeUndefined();
      return { success: false, data: controller().getProject(), error: reason };
    });
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    pushAgentEdit(window, projectWithWork('After agent'), 7);
    useTimelineStore.getState().undo();
    await flushDelegation();
    expect(requestMainHistory).toHaveBeenCalledTimes(1);

    // A local edit clears this window's redo, but main still holds the step.
    controller().addTrack('video', 'Local edit');
    useTimelineStore.getState().redo();
    // The push is still pending, so the press waits for it instead of racing it.
    expect(requestMainHistory).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    await flushDelegation();

    expect(requestMainHistory).toHaveBeenCalledTimes(2);
    expect(requestMainHistory).toHaveBeenNthCalledWith(2, 'redo', undefined);
    // Main's reason reaches the app-level notice, and nothing moved locally.
    expect(useProjectStore.getState().undoRefusal).toBe(reason);
    expect(controller().canUndo()).toBe(true);
    expect(controller().canRedo()).toBe(false);
    window.sync.dispose();
  });

  it('rejects an empty-redo reply after a newer local edit', async () => {
    const replies: Array<(reply: unknown) => void> = [];
    const requestMainHistory = vi.fn(() => new Promise<unknown>((resolve) => {
      replies.push(resolve);
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    const before = controller().getTracks().length;

    // Nothing local to redo, so the press asks main.
    useTimelineStore.getState().redo();
    expect(requestMainHistory).toHaveBeenCalledTimes(1);

    // The user edits while main is answering: the reply describes a state
    // this window has already left.
    controller().addTrack('video', 'Local edit');
    replies[0]({ success: true, data: createEmptyProject('Redone by main'), entryId: 9 });
    await flushDelegation();

    expect(controller().getProject().name).not.toBe('Redone by main');
    expect(controller().getTracks()).toHaveLength(before + 1);
    // No main step was appended from the stale reply.
    expect(controller().getHistorySnapshot()).toEqual([
      expect.objectContaining({ kind: 'local' }),
    ]);
    window.sync.dispose();
  });

  it('redoes a local entry locally, without asking main', async () => {
    const requestMainHistory = vi.fn(async () => ({
      success: true,
      data: createEmptyProject('Never adopted'),
    }));
    const window = mount({ requestMainHistory });
    await window.sync.ready;
    const before = controller().getTracks().length;

    controller().addTrack('video', 'Local edit');
    controller().undo();
    useTimelineStore.getState().redo();

    expect(requestMainHistory).not.toHaveBeenCalled();
    expect(controller().getTracks()).toHaveLength(before + 1);
    window.sync.dispose();
  });
});

describe('flushPending (await the armed mirror push, PR #185)', () => {
  it('pushes the armed snapshot immediately instead of waiting out the debounce', async () => {
    const window = mount({ pull: async () => projectWithWork('Pre-reload work') });
    await window.sync.ready;

    controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
    // The debounce is still armed: main has not seen the edit yet.
    expect(window.pushes).toHaveLength(0);

    await window.sync.flushPending();

    expect(window.pushes).toHaveLength(1);
    expect(JSON.parse(window.pushes[0]).timeline.clips).toHaveLength(2);
    // The cancelled timer must not push a duplicate when it would have fired.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushes).toHaveLength(1);
    window.sync.dispose();
  });

  it('resolves without pushing when nothing is armed', async () => {
    const window = mount({ pull: async () => projectWithWork('Pre-reload work') });
    await window.sync.ready;

    await window.sync.flushPending();
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(window.pushes).toHaveLength(0);
    window.sync.dispose();
  });

  it('retries a snapshot whose earlier send was refused', async () => {
    let refuseNext = false;
    let sequence = 0;
    const window = mount({
      pull: async () => projectWithWork('Pre-reload work'),
      reply: async () => {
        if (refuseNext) {
          refuseNext = false;
          return { success: false };
        }
        sequence += 1;
        return { success: true, sequence };
      },
    });
    await window.sync.ready;

    controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
    refuseNext = true;
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    // The debounce push was refused: main still holds the pre-edit project.
    expect(window.pushes).toHaveLength(1);

    await window.sync.flushPending();

    expect(window.pushes).toHaveLength(2);
    expect(JSON.parse(window.pushes[1]).timeline.clips).toHaveLength(2);
    // Main holds it now, so the next flush sends nothing.
    await window.sync.flushPending();
    expect(window.pushes).toHaveLength(2);
    window.sync.dispose();
  });

  it('also sends a snapshot armed while the flush waits on main', async () => {
    let releaseFirst: (() => void) | null = null;
    let sequence = 0;
    const window = mount({
      pull: async () => projectWithWork('Pre-reload work'),
      reply: async () => {
        sequence += 1;
        if (sequence === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { success: true, sequence };
      },
    });
    await window.sync.ready;

    controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
    const flushing = window.sync.flushPending();
    await vi.advanceTimersByTimeAsync(0);
    expect(window.pushes).toHaveLength(1);

    // An edit lands while the first send is still unacknowledged.
    controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 300 });
    releaseFirst!();
    await flushing;

    expect(window.pushes).toHaveLength(2);
    expect(JSON.parse(window.pushes[1]).timeline.clips).toHaveLength(3);
    window.sync.dispose();
  });

  it('rejects when the armed send and its retry are both refused, then resolves once acknowledged', async () => {
    let refuseAll = true;
    let sequence = 0;
    const window = mount({
      pull: async () => projectWithWork('Pre-reload work'),
      reply: async () => {
        if (refuseAll) return { success: false };
        sequence += 1;
        return { success: true, sequence };
      },
    });
    await window.sync.ready;

    controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
    // The armed send is refused and so is the flush's retry of the unsent
    // snapshot: the flush must say so instead of resolving as if main held
    // the edit (a caller resolving a track index against main would then
    // read the pre-edit timeline).
    await expect(window.sync.flushPending()).rejects.toThrow(/sync/i);
    expect(window.pushes).toHaveLength(2);

    // Retry eligibility survives the refusal: once main accepts again, a
    // later flush pushes the same snapshot and resolves.
    refuseAll = false;
    await window.sync.flushPending();
    expect(window.pushes).toHaveLength(3);
    expect(JSON.parse(window.pushes[2]).timeline.clips).toHaveLength(2);
    await window.sync.flushPending();
    expect(window.pushes).toHaveLength(3);
    window.sync.dispose();
  });

  it('resolves after playhead-only drift once every send was accepted', async () => {
    // Playback ticks keep moving the serialized playhead after each accepted
    // send. That drift is not a refused send: once main holds the editorial
    // snapshot, the flush must resolve instead of rejecting on the retry
    // flag (CodeRabbit #185 follow-up).
    const releases: Array<(() => void) | undefined> = [];
    let calls = 0;
    const window = mount({
      pull: async () => projectWithWork('Pre-reload work'),
      reply: async () => {
        calls += 1;
        const call = calls;
        if (call === 1 || call === 2) {
          await new Promise<void>((resolve) => {
            releases[call] = resolve;
          });
        }
        return { success: true, sequence: call };
      },
    });
    await window.sync.ready;

    controller().addClip({ assetId: 'asset-2', trackId: 'v1', startFrame: 200 });
    const flushing = window.sync.flushPending();
    await vi.advanceTimersByTimeAsync(0);
    expect(window.pushes).toHaveLength(1);

    // Tick A arms the next pending snapshot while send 1 is unacknowledged.
    controller().setPlayhead(10);
    releases[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(window.pushes).toHaveLength(2);

    // Tick B lands while send 2 is held (timer armed: subscriber ignores it,
    // but the serialized playhead has moved past send 2, so the flush loop
    // next sees needsPush true with no pending snapshot and no refusal).
    controller().setPlayhead(20);
    releases[2]!();

    // Every send was accepted and only the playhead drifted past send 2, so
    // the flush resolves on the drift check without a retry - and crucially
    // without rejecting as if a send had been refused.
    await expect(flushing).resolves.toBeUndefined();
    expect(window.pushes).toHaveLength(2);
    window.sync.dispose();
  });
});

