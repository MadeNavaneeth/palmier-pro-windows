/** Compound navigation is local view state; it must not fabricate unsaved
 * editorial work, reset pending write/recovery timers, or appear on IPC. */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditorController, type StateChangeKind } from '../../shared/editor/controller';
import { createEmptyProject, type Project } from '../../shared/types/project';
import { useTimelineStore } from '../../renderer/store/timeline';
import { useProjectStore } from '../../renderer/store/project';
import { createEditorSync } from '../../renderer/hooks/useEditorSync';
import { subscribeAutosaveChanges, useAutosave } from '../../renderer/hooks/useAutosave';
import { addWindow, createSession, resetSessions, type SessionWindow } from '../sessions';
import { consumeSessionProjectPathAnnouncement, recordSessionProjectPath } from '../session-project-path';
import { attachSessionEditorPush, registerEditorSyncHandlers } from './editor-sync';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
const mocks = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => null },
}));
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));

function invoke(channel: string, id: number, ...args: unknown[]): unknown {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error('Missing handler ' + channel);
  return handler({ sender: { id } }, ...args);
}

function fixture() {
  const p = createEmptyProject('Scope-only navigation');
  p.media = [{ id: 'A', type: 'video', filename: 'A.webm', path: 'C:/fixture/A.webm',
    duration: 300, width: 160, height: 96, fileSize: 1, addedAt: '2026-12-27T00:00:00Z' }];
  const c = new EditorController(p);
  const clip = c.addClip({ assetId: 'A', trackId: 'v1', startFrame: 0, durationFrames: 180 });
  const outer = c.nestClips([clip], { name: 'Outer' });
  c.openCompoundClip(outer.compoundClipId);
  c.setPlayhead(17);
  const inner = c.nestClips([clip], { name: 'Inner' });
  c.openCompoundClip(inner.compoundClipId);
  c.setPlayhead(4);
  c.navigateToScope(null);
  c.setPlayhead(80);
  return { project: c.getProject(), outer, inner };
}

function mountMain(project: Project) {
  const session = createSession();
  session.controller.loadProject(project);
  recordSessionProjectPath(session, '/synthetic/scope.vproj');
  const events: Array<{ receiver: number; metadata: Record<string, unknown>; payload: string }> = [];
  let listener: ((payload: unknown, metadata?: unknown) => void) | undefined;
  function windowFor(id: number): SessionWindow {
    return { id, isDestroyed: () => false, send: (channel, payload, raw) => {
      if (channel !== 'editor:apply-from-main') return;
      events.push({ receiver: id, metadata: raw as Record<string, unknown>, payload: payload as string });
      if (id === 1) listener?.(payload, raw);
    } };
  }
  addWindow(session.id, windowFor(1));
  addWindow(session.id, windowFor(2));
  registerEditorSyncHandlers();
  attachSessionEditorPush(session);
  const mainState = () => invoke('editor:get-state', 1) as {
    data: Project; filePath: string | null; documentEpoch: number; sequence: number;
    mainHistory: { undo: number[]; redo: number[] };
  };
  return { session, events, mainState, onApply: (cb: (payload: unknown, metadata?: unknown) => void) => {
    listener = cb; return () => { listener = undefined; };
  } };
}

function mountRenderer(main: ReturnType<typeof mountMain>) {
  const local = useTimelineStore.getState().controller;
  const snapshot = main.mainState();
  local.loadProject(structuredClone(snapshot.data));
  useTimelineStore.getState().syncFromController();
  useProjectStore.setState({
    name: snapshot.data.name, filePath: snapshot.filePath, isLoaded: true, hasUnsavedChanges: false,
    sessionIdentityUnverified: false, droppedSync: null, undoRefusal: null,
  });
  const pushes: string[] = [];
  const reports: unknown[] = [];
  const sync = createEditorSync({
    controller: local,
    pullSessionState: async () => {
      const live = main.mainState();
      return { project: live.data, filePath: live.filePath, documentEpoch: live.documentEpoch,
        sequence: live.sequence, mainHistory: live.mainHistory };
    },
    pushSnapshot: async (payload, filePath, history) => {
      pushes.push(payload);
      return invoke('editor:sync-from-renderer', 1, payload, filePath, history);
    },
    onApply: main.onApply,
    reportSessionPath: async (filePath) => {
      consumeSessionProjectPathAnnouncement(main.session, filePath);
      return { success: true };
    },
    reportHistory: async (registration) => {
      reports.push(registration);
      return invoke('editor:report-history', 1, registration);
    },
  });
  return { local, sync, pushes, reports };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetSessions();
  mocks.handlers.clear();
});
afterEach(() => {
  resetSessions();
  if (vi.isFakeTimers()) {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it('updates real root/nested breadcrumbs without dirty/sync/recovery and keeps a nested edit on its original deadlines', async () => {
  const { project, outer, inner } = fixture();
  const main = mountMain(project);
  const beforeStore = useTimelineStore.getState();
  const beforeProject = beforeStore.controller.getProject();
  const beforeSession = useProjectStore.getState();
  const { local, sync, pushes, reports } = mountRenderer(main);
  let unsubscribe: (() => void) | undefined;
  let releaseNotifications: (() => void) | undefined;

  // The real recovery hook runs on a real client fiber. Only DOM and the
  // recovery IPC write endpoint are controlled; no user file is written.
  const autosave = vi.fn(async (_name: string, _file: string | null, _data: string) => ({ success: true }));
  const doc = {
    nodeType: 9, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    activeElement: null, body: {}, documentElement: {}, defaultView: null as unknown,
  };
  const win = { document: doc, HTMLIFrameElement: class {}, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    palmier: { project: { autosave, recoveryClear: vi.fn(async () => ({ success: true })) } } };
  doc.defaultView = win;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc,
    addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLElement;
  const errors: string[] = [];
  const root = createRoot(container, { onUncaughtError: (err) => errors.push(String(err)) });
  function Harness() { useAutosave(4000); return null; }
  const store = () => useTimelineStore.getState();
  const view = (scopeId: string | null, names: string[]) => {
    expect(store().activeTimelineId).toBe(scopeId);
    expect(store().timelinePath.map((crumb) => crumb.name)).toEqual(names);
    expect(local.getActiveTimelineId()).toBe(scopeId);
  };

  try {
    await sync.ready;
    await vi.advanceTimersByTimeAsync(0);
    pushes.length = 0; reports.length = 0; main.events.length = 0;
    flushSync(() => root.render(React.createElement(Harness)));
    const scheduled = vi.fn();
    unsubscribe = subscribeAutosaveChanges(local, scheduled);
    const events: StateChangeKind[] = [];
    releaseNotifications = local.subscribe((_snapshot, kind) => events.push(kind));
    const before = local.getProject(), bytes = local.serialize(), revision = local.getHistoryRevision(), epoch = local.getHistoryEpoch();
    expect(before.timeline.playheadFrame).toBe(80);
    expect(before.timelines?.[outer.timelineId]?.playheadFrame).toBe(17);
    expect(before.timelines?.[inner.timelineId]?.playheadFrame).toBe(4);
    view(null, ['Main']);

    // Use the production store navigation wrappers (the same paths as
    // compound-body double-click and clickable breadcrumb buttons).
    store().selectClip(outer.compoundClipId);
    expect(store().openCompoundClip(outer.compoundClipId)).toBe(true);
    view(outer.timelineId, ['Main', 'Outer']);
    expect(store().selectedClipIds.size).toBe(0);
    expect(store().openCompoundClip(inner.compoundClipId)).toBe(true);
    view(inner.timelineId, ['Main', 'Outer', 'Inner']);
    expect(store().navigateScopeTo(outer.timelineId)).toBe(true);
    view(outer.timelineId, ['Main', 'Outer']);
    expect(store().openScope(inner.timelineId)).toBe(true);
    view(inner.timelineId, ['Main', 'Outer', 'Inner']);
    expect(store().navigateScopeUp()).toBe(true);
    view(outer.timelineId, ['Main', 'Outer']);
    expect(store().navigateScopeTo(null)).toBe(true);
    view(null, ['Main']);
    expect(store().navigateScopeUp()).toBe(false);
    expect(store().navigateScopeTo(inner.timelineId)).toBe(false);
    await vi.advanceTimersByTimeAsync(4001);
    expect(local.getProject()).toBe(before);
    expect(local.serialize()).toBe(bytes);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(local.getHistoryEpoch()).toBe(epoch);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
    expect(local.canUndo()).toBe(false);
    expect(local.canRedo()).toBe(false);
    expect(events).toEqual(Array(6).fill('scope'));
    expect(pushes).toHaveLength(0);
    expect(reports).toHaveLength(0);
    expect(main.events).toHaveLength(0);
    expect(scheduled).not.toHaveBeenCalled();
    expect(autosave).not.toHaveBeenCalled();

    // A genuine nested mutation still authors exactly one history step and
    // schedules both actual sync and the real recovery hook. Scope changes
    // 10ms before each deadline must not postpone or replace that work.
    expect(store().openCompoundClip(outer.compoundClipId)).toBe(true);
    const rootTrack = before.timeline.tracks.find((track) => track.id === 'v1')!;
    expect(local.setTrackName('v1', 'Edited nested lane')).toBe(true);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
    expect(local.getHistoryRevision()).toBe(revision + 1);
    expect(scheduled).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(290);
    expect(pushes).toHaveLength(0);
    expect(store().openCompoundClip(inner.compoundClipId)).toBe(true);
    expect(store().navigateScopeUp()).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(pushes).toHaveLength(1);
    const sent = JSON.parse(pushes[0]!) as Project;
    expect(sent.timeline.tracks.find((track) => track.id === 'v1')).toEqual(rootTrack);
    expect(sent.timelines?.[outer.timelineId]?.tracks.find((track) => track.id === 'v1')?.name).toBe('Edited nested lane');
    expect(main.session.controller.getProject()).toEqual(sent);
    expect(main.session.controller.getActiveTimelineId()).toBeNull();
    expect(main.events.every((event) => event.metadata.kind !== 'scope')).toBe(true);
    await vi.advanceTimersByTimeAsync(3690);
    expect(autosave).not.toHaveBeenCalled();
    expect(store().navigateScopeTo(null)).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(pushes).toHaveLength(1);
    expect(autosave).toHaveBeenCalledTimes(1);
    expect(JSON.parse(autosave.mock.calls[0]![2])).toEqual(sent);
    expect(local.getProject().timeline.playheadFrame).toBe(80);
    expect(local.getProject().timelines?.[outer.timelineId]?.playheadFrame).toBe(17);
    expect(local.getProject().timelines?.[inner.timelineId]?.playheadFrame).toBe(4);
    expect(local.getHistoryRevision()).toBe(revision + 1);
    expect(local.canUndo()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    unsubscribe?.();
    releaseNotifications?.();
    flushSync(() => root.unmount());
    sync.dispose();
    useTimelineStore.getState().loadProject(beforeProject);
    useTimelineStore.setState({ isPlaying: beforeStore.isPlaying, selectedClipIds: beforeStore.selectedClipIds,
      selectedMarkerIds: beforeStore.selectedMarkerIds, selectedGap: beforeStore.selectedGap });
    useProjectStore.setState(beforeSession, true);
    // React scheduling callbacks can outlive an unmount in the controlled DOM.
    vi.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.unstubAllGlobals();
  }
});

it('does not broadcast main-local scope changes or postpone pending edit and playhead wire pushes', async () => {
  const { project, outer, inner } = fixture();
  const { session, events, mainState } = mountMain(project);
  const c = session.controller;
  const before = c.getProject(), revision = c.getHistoryRevision(), sequence = mainState().sequence;
  c.openCompoundClip(outer.compoundClipId);
  c.openCompoundClip(inner.compoundClipId);
  c.navigateToScope(outer.timelineId);
  await vi.advanceTimersByTimeAsync(30);
  expect(events).toHaveLength(0);
  expect(c.getProject()).toBe(before);
  expect(c.getHistoryRevision()).toBe(revision);
  expect(mainState().sequence).toBe(sequence);

  expect(c.setTrackName('v1', 'Main nested edit')).toBe(true);
  const entry = c.getUndoEntryId();
  await vi.advanceTimersByTimeAsync(29);
  c.navigateToScope(null);
  await vi.advanceTimersByTimeAsync(1);
  expect(events).toHaveLength(2);
  for (const event of events) {
    expect(event.metadata).toMatchObject({ source: 'main', kind: 'edit', mainEntryId: entry, sequence: sequence + 1 });
    expect((JSON.parse(event.payload) as Project).timelines?.[outer.timelineId]?.tracks.find((t) => t.id === 'v1')?.name).toBe('Main nested edit');
  }
  events.length = 0;
  c.setPlayheadInScope(90, null);
  await vi.advanceTimersByTimeAsync(29);
  c.openNestedTimeline(inner.timelineId);
  await vi.advanceTimersByTimeAsync(1);
  expect(events).toHaveLength(2);
  for (const event of events) {
    expect(event.metadata).toMatchObject({ source: 'main', kind: 'playhead', sequence: sequence + 2 });
    expect(event.metadata.mainEntryId).toBeUndefined();
    expect((JSON.parse(event.payload) as Project).timeline.playheadFrame).toBe(90);
  }
  expect(c.getHistoryRevision()).toBe(revision + 1);
});

it('does not consume a queued autosave fallback for a genuinely changed silent project when navigating scope', async () => {
  const { project, outer } = fixture();
  const controller = useTimelineStore.getState().controller;
  const original = controller.getProject();
  useTimelineStore.getState().loadProject(project);
  const scheduled = vi.fn();
  const dispose = subscribeAutosaveChanges(controller, scheduled);
  try {
    controller.setProjectSilent({ ...controller.getProject(), name: 'Verified silent peer edit' });
    useTimelineStore.getState().syncFromController();
    expect(useTimelineStore.getState().openCompoundClip(outer.compoundClipId)).toBe(true);
    expect(scheduled).not.toHaveBeenCalled(); // pending store-only microtask
    await Promise.resolve();
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(controller.getProject().name).toBe('Verified silent peer edit');
  } finally {
    dispose();
    useTimelineStore.getState().loadProject(original);
  }
});
