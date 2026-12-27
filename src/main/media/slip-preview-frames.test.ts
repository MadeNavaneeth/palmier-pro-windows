import path from 'path';
import { createHash } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import type { SlipSourceFrameRequest } from '../../shared/media/slip-preview-ipc';
import type { Project } from '../../shared/types/project';
import { timelineInScope } from '../../shared/editor/compound';
import { slipSourceIdentityMaterial } from '../../shared/media/slip-preview';
import type { DecodeRequest, DecodedFrame } from './frame-decoder';
import type { PreviewRequestContext } from './preview-compositor';
import { createSlipSourceFrameHandler, isSlipLocalVideoPath, narrowSlipSourceFrameRequest } from './slip-preview-frames';

const local = (name: string) => path.resolve('synthetic-fixtures', name + '.mp4');

function fixture(name: string) {
  const controller = new EditorController();
  controller.addMedia({
    id: 'same-asset', path: local(name), filename: name + '.mp4', type: 'video',
    duration: 300, fps: 60, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  const id = controller.addClip({ assetId: 'same-asset', trackId: 'v1', startFrame: 100, durationFrames: 100 });
  controller.trimClip(id, 30, 130);
  const project = controller.getProject();
  // Reused IDs across sessions are intentional: sender, not ID, owns media.
  const named = {
    ...project,
    timeline: { ...project.timeline, clips: project.timeline.clips.map(clip => ({ ...clip, id: 'same-clip' })) },
  };
  return { context: { sessionId: name, project: named }, request: requestFor(named) };
}

function requestFor(project: Project, scopeId: string | null = null): SlipSourceFrameRequest {
  const clip = timelineInScope(project, scopeId).clips.find(clip => clip.id === 'same-clip')!;
  const asset = project.media.find(asset => asset.id === 'same-asset')!;
  const sourceIdentity = createHash('sha256').update(slipSourceIdentityMaterial(scopeId, clip, asset, project.settings.fps), 'utf8').digest('hex');
  return {
    scopeId, clipId: 'same-clip', assetId: 'same-asset',
    projectCreatedAt: project.createdAt, projectUpdatedAt: project.updatedAt, projectFps: project.settings.fps,
    firstSourceFrame: 20, lastSourceFrame: 119, sourceIdentity,
  };
}

function pixels(request: DecodeRequest): DecodedFrame {
  const data = Buffer.from(new ArrayBuffer(32), 8, 8);
  data.fill(128);
  return {
    assetPath: request.assetPath, sourceSeconds: request.sourceSeconds,
    width: 2, height: 1, data, decodedAt: 0,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
async function turns(n = 8) { for (let i = 0; i < n; i++) await Promise.resolve(); }

describe('slip source request boundary', () => {
  it('strictly narrows exact scalar fields and refuses protocol/device/non-video paths', () => {
    const { request } = fixture('one');
    expect(narrowSlipSourceFrameRequest(request)).toEqual(request);
    for (const malformed of [
      null, [], {}, { ...request, path: local('other') }, { ...request, width: 480 },
      { ...request, sessionId: 'one' }, { ...request, assetPath: local('other') },
      { ...request, clipId: '' }, { ...request, clipId: 'x'.repeat(257) },
      { ...request, scopeId: undefined }, { ...request, projectFps: Infinity },
      { ...request, firstSourceFrame: -1 }, { ...request, firstSourceFrame: NaN },
      { ...request, firstSourceFrame: 1.5 }, { ...request, lastSourceFrame: Infinity },
      { ...request, firstSourceFrame: 120 }, { ...request, sourceIdentity: 'short' },
      { ...request, sourceIdentity: undefined }, { ...request, sourceIdentity: 'X'.repeat(64) },
    ]) expect(narrowSlipSourceFrameRequest(malformed)).toBeNull();
    expect(isSlipLocalVideoPath(local('ok'))).toBe(true);
    for (const bad of ['relative.mp4', 'https://example.test/a.mp4', 'file:///a.mp4', 'pipe:0',
      'concat:a.mp4|b.mp4', path.resolve('a.m3u8'), path.resolve('a.wav'),
      local('nul') + '\0', '\\\\.\\pipe\\a.mp4', '\\\\server\\share\\a.mp4', '\\\\?\\GLOBALROOT\\device\\a.mp4']) {
      expect(isSlipLocalVideoPath(bad)).toBe(false);
    }
  });

  it('requires fully qualified Windows drives and blocks alternate streams and DOS devices', () => {
    for (const valid of ['C:\\media\\clip.mp4', 'c:/media/clip.MOV', '\\\\?\\C:\\media\\clip.mp4']) {
      expect(isSlipLocalVideoPath(valid, 'win32')).toBe(true);
    }
    for (const bad of [
      '\\media\\clip.mp4', '/media/clip.mp4', 'C:clip.mp4',
      '\\\\server\\share\\clip.mp4', '\\\\?\\UNC\\server\\share\\clip.mp4',
      '\\\\.\\C:\\clip.mp4', '\\\\?\\GLOBALROOT\\device\\clip.mp4',
      'C:\\media\\clip.mp4:alternate.mp4', '\\\\?\\C:\\media\\clip.mp4:alternate.mp4',
      'C:\\media\\NUL.mp4', 'C:\\AUX\\clip.mp4', 'C:\\media\\COM1.mp4',
      'C:\\media\\LPT¹.mp4', 'C:\\media\\CON .mp4', 'C:\\media\\clip?.mp4',
    ]) expect(isSlipLocalVideoPath(bad, 'win32')).toBe(false);
    expect(isSlipLocalVideoPath('/synthetic-fixtures/clip.mp4', 'linux')).toBe(true);
    expect(isSlipLocalVideoPath('//server/share/clip.mp4', 'linux')).toBe(false);
  });

  it('refuses unknown/stale sessions, wrong bindings, malformed source windows and locked tracks before I/O', async () => {
    const { context, request } = fixture('one');
    let current = context;
    const stamp = vi.fn(async () => 'file-1');
    const read = vi.fn(async (r: DecodeRequest) => pixels(r));
    const handle = createSlipSourceFrameHandler(sender => sender.id === 1 ? current : null, { fileStamp: stamp, readFrame: read });
    expect(await handle({ id: 99 }, request)).toEqual({ status: 'unavailable' });
    expect(await handle({ id: 1 }, { ...request, path: local('other') })).toEqual({ status: 'invalid' });
    expect(await handle({ id: 1 }, { ...request, projectFps: 60 })).toEqual({ status: 'stale' });
    expect(await handle({ id: 1 }, { ...request, projectUpdatedAt: 'old' })).toEqual({ status: 'stale' });
    for (const invalid of [
      { ...request, assetId: 'other' }, { ...request, clipId: 'other' },
      { ...request, scopeId: 'missing' }, { ...request, lastSourceFrame: 120 },
      { ...request, firstSourceFrame: 250, lastSourceFrame: 349 },
    ]) expect(await handle({ id: 1 }, invalid)).toEqual({ status: 'unavailable' });

    const p = context.project;
    for (const changed of [
      { ...p, timeline: { ...p.timeline, clips: [...p.timeline.clips, p.timeline.clips[0]] } },
      { ...p, timeline: { ...p.timeline, clips: p.timeline.clips.map(c => ({ ...c, type: 'title' as const })) } },
      { ...p, timeline: { ...p.timeline, tracks: p.timeline.tracks.map(t => ({ ...t, locked: true })) } },
      { ...p, media: [...p.media, p.media[0]] },
      { ...p, media: p.media.map(a => ({ ...a, type: 'audio' as const })) },
      { ...p, media: p.media.map(a => ({ ...a, path: 'https://example.test/a.mp4' })) },
    ]) {
      current = { ...context, project: changed };
      expect(await handle({ id: 1 }, request)).toEqual({ status: 'unavailable' });
    }
    current = { ...context, project: { ...p, timelines: { orphan: p.timeline } } };
    expect(await handle({ id: 1 }, { ...request, scopeId: 'orphan' })).toEqual({ status: 'unavailable' });
    expect(stamp).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('does not decode the old path when the desired relink reused IDs, timestamps, fps and trim bounds', async () => {
    const { context, request } = fixture('old');
    const p = context.project;
    const newProject = { ...p, media: p.media.map(asset => ({ ...asset, path: local('new') })) };
    const desired = requestFor(newProject);
    expect(desired.sourceIdentity).not.toBe(request.sourceIdentity);
    expect({ ...desired, sourceIdentity: request.sourceIdentity }).toEqual(request);
    let current = context;
    const read = vi.fn(async (r: DecodeRequest) => pixels(r));
    const stamp = vi.fn(async () => 'file-1');
    const handle = createSlipSourceFrameHandler(() => current, { fileStamp: stamp, readFrame: read });
    expect(await handle({ id: 1 }, desired)).toEqual({ status: 'stale' });
    expect(stamp).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    current = { ...context, project: newProject };
    expect((await handle({ id: 1 }, desired)).status).toBe('ready');
    expect(read.mock.calls.map(([r]) => r.assetPath)).toEqual([local('new'), local('new')]);
    expect(await handle({ id: 1 }, request)).toEqual({ status: 'stale' });
  });

  it('selects the exact reachable nested scope, never the root fallback', async () => {
    const { context } = fixture('nested');
    const c = new EditorController(context.project);
    const receipt = c.nestClips(['same-clip'], { name: 'Take' });
    const project = c.getProject();
    const read = vi.fn(async (r: DecodeRequest) => pixels(r));
    const handle = createSlipSourceFrameHandler(() => ({ ...context, project }), {
      fileStamp: async () => 'file-1', readFrame: read,
    });
    const request = requestFor(project, receipt.timelineId);
    expect(await handle({ id: 1 }, { ...request, scopeId: null })).toEqual({ status: 'unavailable' });
    expect((await handle({ id: 1 }, request)).status).toBe('ready');
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.map(([r]) => r.assetPath)).toEqual([local('nested'), local('nested')]);
  });

  it('honors the sender session, source FPS and exact-sized IPC bytes, and deduplicates one-frame pairs', async () => {
    const a = fixture('a'), b = fixture('b');
    const read = vi.fn(async (r: DecodeRequest) => pixels(r));
    const sessions = new Map([[1, a.context], [2, b.context]]);
    const handle = createSlipSourceFrameHandler(sender => sessions.get(sender.id) ?? null, {
      fileStamp: async () => 'same-stamp', readFrame: read,
    });
    const pair = await handle({ id: 2 }, b.request);
    expect(pair.status).toBe('ready');
    if (pair.status !== 'ready') throw Error('expected ready pair');
    expect(read.mock.calls.map(([r]) => [r.assetPath, r.sourceSeconds, r.fit, r.width, r.height, r.sourceVersion]))
      .toEqual([[local('b'), 20 / 30, 'contain', 480, 480, 'same-stamp'],
        [local('b'), 119 / 30, 'contain', 480, 480, 'same-stamp']]);
    expect(pair.first?.rgba.byteLength).toBe(8);
    expect(pair.first?.rgba.buffer.byteLength).toBe(8);
    expect(JSON.stringify(pair)).not.toContain(local('b'));

    const p = a.context.project;
    const one = { ...p, timeline: { ...p.timeline, clips: p.timeline.clips.map(c =>
      ({ ...c, durationFrames: 1, outPoint: c.inPoint + 1 })) } };
    sessions.set(1, { ...a.context, project: one });
    const single = await handle({ id: 1 }, { ...requestFor(one), lastSourceFrame: 20 });
    expect(single.status).toBe('ready');
    if (single.status !== 'ready') throw Error('expected one-frame pair');
    expect(single.first).toBe(single.last);
    expect(read.mock.calls).toHaveLength(3);
    expect(read.mock.calls[2][0].assetPath).toBe(local('a'));
  });
});

describe('bounded slip source scheduler', () => {
  it('keeps one pair per session and two globally, holding slots through partial rejection', async () => {
    const a = fixture('a'), b = fixture('b'), c = fixture('c');
    const sessions = new Map([[1, a.context], [2, a.context], [3, b.context], [4, c.context]]);
    const calls: { request: DecodeRequest; done: ReturnType<typeof deferred<DecodedFrame | null>> }[] = [];
    const stamp = vi.fn(async () => 'file-1');
    const handle = createSlipSourceFrameHandler(sender => sessions.get(sender.id) ?? null, {
      fileStamp: stamp,
      readFrame: request => {
        const done = deferred<DecodedFrame | null>();
        calls.push({ request, done });
        return done.promise;
      },
    });
    const first = handle({ id: 1 }, a.request);
    await turns();
    expect(calls).toHaveLength(2);
    expect(await handle({ id: 2 }, a.request)).toEqual({ status: 'busy' });
    const second = handle({ id: 3 }, b.request);
    await turns();
    expect(calls).toHaveLength(4);
    expect(await handle({ id: 4 }, c.request)).toEqual({ status: 'busy' });
    expect(stamp).toHaveBeenCalledTimes(2);

    calls[0].done.reject(new Error('private path must not escape'));
    await turns();
    expect(await handle({ id: 2 }, a.request)).toEqual({ status: 'busy' });
    expect(await handle({ id: 4 }, c.request)).toEqual({ status: 'busy' });
    calls[1].done.resolve(pixels(calls[1].request));
    const partial = await first;
    expect(partial.status).toBe('ready');
    if (partial.status !== 'ready') throw Error('expected partial ready');
    expect(partial.first).toBeNull();
    expect(partial.last?.rgba.byteLength).toBe(8);

    const third = handle({ id: 4 }, c.request);
    await turns();
    expect(calls).toHaveLength(6);
    for (const call of calls.slice(2)) call.done.resolve(pixels(call.request));
    expect((await second).status).toBe('ready');
    expect((await third).status).toBe('ready');
  });

  it('reserves capacity before stat and refuses a switched sender without decoding', async () => {
    const a = fixture('a'), b = fixture('b');
    let context: PreviewRequestContext | null = a.context;
    const pending = deferred<string | null>();
    const stamp = vi.fn(() => pending.promise);
    const read = vi.fn(async (r: DecodeRequest) => pixels(r));
    const handle = createSlipSourceFrameHandler(() => context, { fileStamp: stamp, readFrame: read });
    const run = handle({ id: 1 }, a.request);
    expect(await handle({ id: 1 }, a.request)).toEqual({ status: 'busy' });
    expect(stamp).toHaveBeenCalledTimes(1);
    context = b.context;
    pending.resolve('file-1');
    expect(await run).toEqual({ status: 'stale' });
    expect(read).not.toHaveBeenCalled();
    expect((await handle({ id: 1 }, b.request)).status).toBe('ready');
  });

  it('discards a late relink even with unchanged timestamps, and rejects a changed file stamp', async () => {
    const a = fixture('a');
    let context = a.context;
    const hold = deferred<DecodedFrame | null>();
    const read = vi.fn((_request: DecodeRequest) => hold.promise);
    const handle = createSlipSourceFrameHandler(() => context, { fileStamp: async () => 'file-1', readFrame: read });
    const run = handle({ id: 1 }, a.request);
    await turns();
    expect(read).toHaveBeenCalledTimes(2);
    context = { ...context, project: { ...context.project, media: context.project.media.map(m => ({ ...m, path: local('new') })) } };
    hold.resolve(pixels(read.mock.calls[0][0]));
    expect(await run).toEqual({ status: 'stale' });

    const stamp = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce('old').mockResolvedValueOnce('new');
    const changed = createSlipSourceFrameHandler(() => a.context, {
      fileStamp: stamp, readFrame: async r => pixels(r),
    });
    expect(await changed({ id: 1 }, a.request)).toEqual({ status: 'stale' });
  });

  it('keeps a cursor-only project replacement current but discards a closed session during the final stat', async () => {
    const a = fixture('a');
    let context: PreviewRequestContext | null = a.context;
    const after = deferred<string | null>();
    const stamps = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce('file-1').mockImplementationOnce(() => after.promise);
    const handle = createSlipSourceFrameHandler(() => context, {
      fileStamp: stamps, readFrame: async r => pixels(r),
    });
    const pending = handle({ id: 1 }, a.request);
    await turns(12);
    expect(stamps).toHaveBeenCalledTimes(2);
    const p = a.context.project;
    context = { ...a.context, project: { ...p, timeline: { ...p.timeline, playheadFrame: 55 } } };
    after.resolve('file-1');
    expect((await pending).status).toBe('ready');

    const afterClose = deferred<string | null>();
    stamps.mockResolvedValueOnce('file-1').mockImplementationOnce(() => afterClose.promise);
    const closing = handle({ id: 1 }, a.request);
    await turns(12);
    expect(stamps).toHaveBeenCalledTimes(4);
    context = null;
    afterClose.resolve('file-1');
    expect(await closing).toEqual({ status: 'stale' });
  });

  it('does not return oversized/mismatched decoder data or a failed file probe, and releases its slot', async () => {
    const a = fixture('a');
    const stamp = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce(null).mockResolvedValue('file-1');
    let invalid = true;
    const read = vi.fn(async (r: DecodeRequest) => invalid
      ? { ...pixels(r), width: 481 } : pixels(r));
    const handle = createSlipSourceFrameHandler(() => a.context, { fileStamp: stamp, readFrame: read });
    expect(await handle({ id: 1 }, a.request)).toEqual({ status: 'unavailable' });
    expect(read).not.toHaveBeenCalled();
    expect(await handle({ id: 1 }, a.request)).toEqual({ status: 'unavailable' });
    invalid = false;
    expect((await handle({ id: 1 }, a.request)).status).toBe('ready');
  });
});
