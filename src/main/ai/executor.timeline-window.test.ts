import { describe, expect, it } from 'vitest';
import { ToolExecutor } from './executor';
import { toolsToJsonSchema, isReadOnlyTool } from './tools';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject, type Clip, type Project, type Timeline, type Track } from '../../shared/types/project';
import type { TimelineMarker } from '../../shared/editor/markers';
import { MAX_FRAME } from '../../shared/utils/safe-number';

interface ReadResult extends Timeline {
  tracks: Array<Track & { totalClips?: number }>;
  window?: [number, number];
  totalFrames?: number;
  durationSeconds?: number;
  scopeTimelineId: string | null;
}

function clip(id: string, trackId: string, startFrame: number, durationFrames: number, patch: Partial<Clip> = {}): Clip {
  return {
    id, assetId: 'synthetic', type: 'video', trackId, startFrame, durationFrames,
    inPoint: 5, outPoint: 5 + durationFrames, x: 0, y: 0, width: 160, height: 96,
    rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0,
    volume: 1, muted: false, ...patch,
  };
}
function marker(id: string, startFrame: number, durationFrames: number): TimelineMarker {
  return { id, name: id, startFrame, durationFrames, comment: 'synthetic', color: '#007AFF', status: 'open' };
}
function fixture(): Project {
  const p = createEmptyProject('Window QA');
  p.settings.width = 160; p.settings.height = 96; p.settings.fps = 30;
  p.media = [{
    id: 'synthetic', path: 'C:/synthetic/not-read.mov', filename: 'synthetic.mov',
    type: 'video', duration: 100, addedAt: '2026-12-27T00:00:00.000Z', fileSize: 1,
  }];
  p.timeline.tracks.push({ id: 'v2', name: 'Video 2', type: 'video', visible: false, locked: true, order: 2 });
  p.timeline.clips = [
    clip('ends-at-start', 'v1', 0, 10),
    clip('inside-title', 'v1', 10, 5, { type: 'title', assetId: '__title__', text: 'Synthetic', titleAlign: 'left', x: 32 }),
    clip('starts-at-end', 'v1', 20, 10),
    clip('far', 'v1', 60, 10),
    clip('crosses-left', 'v2', 5, 8, { linkGroupId: 'linked' }),
    clip('crosses-right', 'v2', 17, 8),
    clip('audio-left', 'a1', 0, 10, { type: 'audio', linkGroupId: 'linked' }),
    clip('audio-inside', 'a1', 12, 6, { type: 'audio' }),
    clip('audio-after', 'a1', 20, 7, { type: 'audio' }),
  ];
  p.timeline.markers = [
    marker('range-ending-at-start', 0, 10), marker('range-crosses-left', 4, 10),
    marker('point-at-start', 10, 0), marker('point-inside', 12, 0),
    marker('range-crosses-right', 19, 5), marker('point-at-end', 20, 0),
    marker('range-starting-at-end', 20, 5), marker('past-content', 100, 0),
  ];
  p.timeline.playheadFrame = 25;
  p.timeline.inFrame = 8;
  p.timeline.outFrame = 32;
  return p;
}
function harness(project = fixture()) {
  const editor = new EditorController(project);
  return { editor, executor: new ToolExecutor(editor) };
}
async function read(executor: ToolExecutor, args: Record<string, unknown> = {}): Promise<ReadResult> {
  const result = await executor.execute('get_timeline', args);
  expect(result.success).toBe(true);
  return result.data as ReadResult;
}
const ids = (items: readonly { id: string }[] = []) => items.map(item => item.id).sort();
function snapshot(editor: EditorController) {
  return {
    bytes: editor.serialize(), epoch: editor.getHistoryEpoch(), revision: editor.getHistoryRevision(),
    undo: editor.getHistorySnapshot(), redo: editor.getHistoryRedoSnapshot(),
    activeScope: editor.getActiveTimelineId(),
  };
}

describe('get_timeline scoped read windows (public GPL contract)', () => {
  it('returns actual overlapping clips and markers without rebasing, and full track counts only where omitted', async () => {
    const { editor, executor } = harness();
    const full = await read(executor), before = snapshot(editor);
    const got = await read(executor, { startFrame: 10, endFrame: 20 });
    expect(got.window).toEqual([10, 20]); expect(got.totalFrames).toBe(70);
    expect(got.durationSeconds).toBeCloseTo(70 / 30);
    expect(ids(got.clips)).toEqual(['audio-inside', 'crosses-left', 'crosses-right', 'inside-title'].sort());
    // Every surviving clip retains exact unwindowed properties, including
    // cross-boundary source trim and normalized title anchor readback.
    expect(got.clips).toEqual(full.clips.filter(c => ids(got.clips).includes(c.id)));
    expect(ids(got.markers)).toEqual(['point-at-start', 'point-inside', 'range-crosses-left', 'range-crosses-right'].sort());
    expect(got.markers).toEqual(full.markers?.filter(m => ids(got.markers).includes(m.id)));
    expect(got.tracks).toEqual(full.tracks.map(t => t.id === 'v1' ? { ...t, totalClips: 4 }
      : t.id === 'a1' ? { ...t, totalClips: 3 } : t));
    expect(got.playheadFrame).toBe(full.playheadFrame);
    expect(got.inFrame).toBe(full.inFrame); expect(got.outFrame).toBe(full.outFrame);
    expect(got.scopeTimelineId).toBeNull();
    expect(snapshot(editor)).toEqual(before);
  });

  it('keeps the original full read, plus optional marker shape, when no window is requested', async () => {
    const { executor } = harness();
    const full = await read(executor);
    expect(full).toEqual(await read(executor, { startFrame: 0 }));
    expect(full).not.toHaveProperty('window');
    expect(full).not.toHaveProperty('totalFrames');
    expect(full).not.toHaveProperty('durationSeconds');
    expect(full.tracks.every(t => !Object.hasOwn(t, 'totalClips'))).toBe(true);
    expect(full.clips).toHaveLength(9);
    const empty = createEmptyProject('No markers');
    // Legacy optional markers property should not appear when absent.
    delete empty.timeline.markers;
    const noMarkers = await read(harness(empty).executor, { startFrame: 1, endFrame: 2 });
    expect(noMarkers).not.toHaveProperty('markers');
    expect(noMarkers.clips).toEqual([]);
    expect(noMarkers.tracks.every(t => !Object.hasOwn(t, 'totalClips'))).toBe(true);
  });

  it('supports one-sided and beyond-content reads without losing review points or inventing a reversed window', async () => {
    const { executor } = harness();
    const before = await read(executor, { endFrame: 10 });
    expect(before.window).toEqual([0, 10]);
    expect(ids(before.clips)).toEqual(['audio-left','crosses-left','ends-at-start'].sort());
    expect(ids(before.markers)).toEqual(['range-ending-at-start','range-crosses-left'].sort());
    const from = await read(executor, { startFrame: 20 });
    expect(from.window).toEqual([20, 101]); expect(from.totalFrames).toBe(70);
    expect(ids(from.clips)).toEqual(['audio-after','crosses-right','far','starts-at-end'].sort());
    expect(ids(from.markers)).toEqual(['past-content','point-at-end','range-crosses-right','range-starting-at-end'].sort());
    const after = await read(executor, { startFrame: 90, endFrame: 110 });
    expect(after.window).toEqual([90, 110]); expect(after.totalFrames).toBe(70);
    expect(after.clips).toEqual([]); expect(ids(after.markers)).toEqual(['past-content']);
    expect(after.tracks.map(t => [t.id,t.totalClips])).toEqual([['v1',4],['a1',3],['v2',2]]);
    const empty = await read(executor, { startFrame: 120 });
    expect(empty.window).toEqual([120, 120]); expect(empty.clips).toEqual([]); expect(empty.markers).toEqual([]);
  });

  it('round-trips the exclusive sentinel after the largest legal point without expanding editable frame bounds', async () => {
    const { editor, executor } = harness(createEmptyProject('Maximum frame'));
    const created = await executor.execute('manage_markers', {
      action: 'create', name: 'Last legal point', startFrame: MAX_FRAME,
    });
    expect(created.success).toBe(true);
    expect(editor.getMarkers()).toHaveLength(1);
    expect(editor.getMarkers()[0]).toMatchObject({ startFrame: MAX_FRAME, durationFrames: 0 });
    const before = snapshot(editor);
    const implicit = await read(executor, { startFrame: MAX_FRAME });
    expect(implicit.window).toEqual([MAX_FRAME, MAX_FRAME + 1]);
    expect(implicit.markers).toEqual(editor.getMarkers());
    expect(await read(executor, { startFrame: MAX_FRAME, endFrame: MAX_FRAME + 1 })).toEqual(implicit);
    const excludesLastPoint = await read(executor, { startFrame: MAX_FRAME - 1, endFrame: MAX_FRAME });
    expect(excludesLastPoint.markers).toEqual([]);
    expect((await executor.execute('manage_markers', {
      action: 'create', name: 'Invalid frame', startFrame: MAX_FRAME + 1,
    })).success).toBe(false);
    expect(snapshot(editor)).toEqual(before);
  });

  it('includes the last representable clip in a round-trippable read without iterating the frame span', async () => {
    const { editor, executor } = harness();
    const created = await executor.execute('add_clip', {
      assetId: 'synthetic', trackId: 'v1', startFrame: MAX_FRAME, durationFrames: 1,
    });
    expect(created.success).toBe(true);
    const { clipId } = created.data as { clipId: string };
    const before = snapshot(editor);
    let notifications = 0;
    const unsubscribe = editor.subscribe(() => { notifications++; });
    try {
      const implicit = await read(executor, { startFrame: MAX_FRAME });
      expect(implicit.window).toEqual([MAX_FRAME, MAX_FRAME + 1]);
      expect(implicit.totalFrames).toBe(MAX_FRAME + 1);
      expect(ids(implicit.clips)).toEqual([clipId]);
      expect(implicit.clips[0]).toMatchObject({ startFrame: MAX_FRAME, durationFrames: 1 });
      expect(await read(executor, { startFrame: MAX_FRAME, endFrame: MAX_FRAME + 1 })).toEqual(implicit);
      expect((await read(executor, { endFrame: MAX_FRAME + 1 })).totalFrames).toBe(MAX_FRAME + 1);
      expect(notifications).toBe(0);
      expect(snapshot(editor)).toEqual(before);
    } finally {
      unsubscribe();
    }
  });

  it('refuses window metadata for an actual placement whose bounded inputs have an overflowing content end', async () => {
    const { editor, executor } = harness();
    // Both parameters pass their ordinary schema; the current legacy
    // placement method does not bound their sum.
    const created = await executor.execute('add_clip', {
      assetId: 'synthetic', trackId: 'v1', startFrame: MAX_FRAME, durationFrames: 2,
    });
    expect(created.success).toBe(true);
    const { clipId } = created.data as { clipId: string };
    const placed = editor.getClips().find(c => c.id === clipId)!;
    expect(placed.startFrame + placed.durationFrames).toBe(MAX_FRAME + 2);
    const before = snapshot(editor);
    const full = await read(executor);
    expect(ids(full.clips).includes(clipId)).toBe(true);
    expect(full).not.toHaveProperty('totalFrames');
    let notifications = 0;
    const unsubscribe = editor.subscribe(() => { notifications++; });
    try {
      // Even a disjoint explicit window promises the true scope extent.
      for (const args of [
        { startFrame: MAX_FRAME }, { startFrame: 10, endFrame: 20 },
        { startFrame: MAX_FRAME - 1, endFrame: MAX_FRAME + 1 },
      ]) {
        const result = await executor.execute('get_timeline', args);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/invalid timeline window.*clip frame geometry/i);
        expect(result.data).toBeUndefined();
      }
      expect(await read(executor)).toEqual(full);
      expect(await read(executor, { startFrame: 0 })).toEqual(full);
      expect(notifications).toBe(0);
      expect(snapshot(editor)).toEqual(before);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { startFrame: Number.MAX_VALUE, durationFrames: Number.MAX_VALUE },
    { startFrame: MAX_FRAME + 1, durationFrames: 1 },
    { startFrame: 0, durationFrames: MAX_FRAME + 1 },
    { startFrame: -1, durationFrames: 5 },
    { startFrame: 3, durationFrames: 0 },
    { startFrame: 1.5, durationFrames: 5 },
    { startFrame: 1, durationFrames: 1.5 },
  ])('refuses invalid persisted clip geometry only in the affected read scope %j', async geometry => {
    const p = fixture();
    p.timeline.clips = [clip('root', 'v1', 0, 10),
      clip('nested-link', 'v1', 15, 10, { type: 'compound', assetId: '__compound__', compoundTimelineId: 'legacy' })];
    p.timelines = { legacy: {
      ...p.timeline, clips: [clip('legacy-invalid', 'v1', geometry.startFrame, geometry.durationFrames)],
    } };
    // Real persisted-project decoding, with finite individual JSON inputs
    // including a pair whose sum is Infinity in JS.
    const editor = EditorController.deserialize(JSON.stringify(p));
    const executor = new ToolExecutor(editor);
    const before = snapshot(editor);
    const full = await read(executor, { scopeTimelineId: 'legacy' });
    expect(full.clips[0]).toMatchObject(geometry);
    expect(full).not.toHaveProperty('totalFrames');
    expect(ids((await read(executor, { endFrame: 1 })).clips)).toEqual(['root']);
    for (const args of [{ startFrame: 1 }, { startFrame: 1, endFrame: 2 }]) {
      const result = await executor.execute('get_timeline', { scopeTimelineId: 'legacy', ...args });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/invalid timeline window.*clip frame geometry/i);
      expect(result.data).toBeUndefined();
    }
    expect(await read(executor, { scopeTimelineId: 'legacy' })).toEqual(full);
    expect(snapshot(editor)).toEqual(before);
  });

  it.each([
    {startFrame:20,endFrame:20}, {startFrame:20,endFrame:10}, {endFrame:0},
    {startFrame:-1,endFrame:20}, {startFrame:1.5,endFrame:20}, {endFrame:NaN},
    {endFrame:Infinity}, {startFrame:'10',endFrame:20}, {endFrame:null},
    {startFrame:MAX_FRAME+1}, {endFrame:MAX_FRAME+2},
  ])('refuses a malformed or inverted explicit range %j rather than dumping the whole timeline', async args => {
    const { editor, executor } = harness(), before = snapshot(editor);
    const result = await executor.execute('get_timeline', args);
    expect(result.success).toBe(false); expect(result.error).toMatch(/validation|window/i);
    expect(result.data).toBeUndefined(); expect(snapshot(editor)).toEqual(before);
  });

  it('uses actual nested scope extent and filtering without changing the current editor scope', async () => {
    const editor = new EditorController();
    editor.addMedia(fixture().media[0]!);
    const a = editor.addClip({ assetId: 'synthetic', trackId: 'v1', startFrame: 10, durationFrames: 10 });
    const b = editor.addClip({ assetId: 'synthetic', trackId: 'v1', startFrame: 30, durationFrames: 20 });
    const executor = new ToolExecutor(editor);
    const nest = await executor.execute('nest_clips', { clipIds: [a,b] });
    expect(nest.success).toBe(true);
    const { compoundClipId, timelineId } = nest.data as { compoundClipId: string; timelineId: string };
    editor.openCompoundClip(compoundClipId);
    const before = snapshot(editor);
    const full = await read(executor, { scopeTimelineId: timelineId });
    const window = await read(executor, { scopeTimelineId: timelineId, startFrame: 20, endFrame: 21 });
    expect(window.window).toEqual([20,21]); expect(window.totalFrames).toBe(40);
    expect(window.scopeTimelineId).toBe(timelineId);
    expect(window.clips).toEqual(full.clips.filter(c=>c.startFrame<21 && c.startFrame+c.durationFrames>20));
    expect(ids(window.clips)).toEqual([b]);
    const rootRead = await read(executor, { startFrame:20,endFrame:21 });
    expect(rootRead.scopeTimelineId).toBeNull(); expect(ids(rootRead.clips)).toEqual([compoundClipId]);
    expect(rootRead.totalFrames).toBe(50);
    expect((await executor.execute('get_timeline',{scopeTimelineId:'missing',startFrame:0,endFrame:1})).success).toBe(false);
    expect(snapshot(editor)).toEqual(before);
  });

  it('keeps the actual shared agent/MCP discoverable input and reduces large focused response bytes', async () => {
    const schema = toolsToJsonSchema().find(t=>t.name==='get_timeline')!.inputSchema;
    expect(schema).toMatchObject({ type:'object', properties:{
      startFrame:{ type:'number', optional:true },endFrame:{ type:'number', optional:true },
      scopeTimelineId:{ type:'string', optional:true },
    }});
    expect(isReadOnlyTool('get_timeline')).toBe(true);
    const p = fixture();
    p.timeline.clips = Array.from({length:5000},(_,i)=>clip('synthetic-'+i,'v1',i,1));
    const { executor, editor } = harness(p), before = snapshot(editor);
    const full = await read(executor);
    const small = await read(executor,{startFrame:2500,endFrame:2505});
    expect(small.clips).toHaveLength(5);
    expect(small.totalFrames).toBe(5000);
    expect(small.tracks.find(t=>t.id==='v1')?.totalClips).toBe(5000);
    expect(JSON.stringify(small).length).toBeLessThan(JSON.stringify(full).length/100);
    expect(snapshot(editor)).toEqual(before);
  });
});
