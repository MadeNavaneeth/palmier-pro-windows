/**
 * Multi-session preview isolation (#137 Slice 3).
 *
 * Each session owns its PreviewCompositor instance (getPreviewCompositorFor),
 * so two windows previewing different projects get separate current-project
 * state, latest-request gates, and caches. The regression this pins: under
 * the Slice 1 process singleton, ANY session's setProject called
 * invalidateAll() and dropped every window's in-flight frame (and one shared
 * gate key meant a thumbnail request from A superseded B's).
 *
 * The IPC registrar is exercised through a captured `ipcMain.handle` with an
 * Electron stub: sender → session → compositor is the wiring Slice 3 adds.
 * Frame-decoder is mocked so one session's request can be held genuinely
 * in-flight while the other session runs to completion; empty projects
 * composite a transparent canvas without touching the decoder at all.
 */
import { describe, it, expect, vi } from 'vitest';
import { createEmptyProject } from '../../shared/types/project';
import type { Clip, Project } from '../../shared/types/project';
import { createSession, addWindow, getSessionForSender, removeSession, type Session } from '../sessions';
import type { PreviewFrameStamp, PreviewHistogramEvent } from '../../shared/preview/histogram-wire';
import {
  disposePreviewCompositor,
  getPreviewCompositorFor,
  registerPreviewHandlers,
  type PreviewCompositor,
} from './preview-compositor';

type IpcHandler = (...args: unknown[]) => unknown;

const { ipcHandlers, fromWebContents, decodeWaiters } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, IpcHandler>(),
  fromWebContents: vi.fn(),
  decodeWaiters: [] as Array<(frame: unknown) => void>,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: IpcHandler) => {
      ipcHandlers.set(channel, listener);
    },
  },
  BrowserWindow: { fromWebContents },
  app: undefined,
  default: {},
}));

vi.mock('./frame-decoder', () => ({
  getFrameDecoder: () => ({
    getFrame: () =>
      new Promise((resolve) => {
        decodeWaiters.push(resolve);
      }),
    prefetch: async () => {},
  }),
}));

function fakeWin(contentsId: number): {
  win: Parameters<PreviewCompositor['compositeFrame']>[1];
  send: ReturnType<typeof vi.fn>;
} {
  const send = vi.fn();
  const win = {
    webContents: { id: contentsId, send, isDestroyed: () => false },
    isDestroyed: () => false,
  };
  return { win: win as unknown as Parameters<PreviewCompositor['compositeFrame']>[1], send };
}

/** Lengths of every `preview:frame` buffer a fake window received. */
function frameLengths(send: ReturnType<typeof vi.fn>): number[] {
  return send.mock.calls
    .filter((call) => call[0] === 'preview:frame')
    .map((call) => (call[1] as Buffer).length);
}

/** A project whose single video clip forces a (mocked) decoder round-trip. */
function projectWithVideoClip(): Project {
  const project = createEmptyProject();
  project.media = [{
    id: 'm1',
    path: 'C:/media/clip.mp4',
    filename: 'clip.mp4',
    type: 'video',
    duration: 300,
    fps: 30,
    fileSize: 1,
    addedAt: new Date().toISOString(),
  }];
  project.timeline.clips = [{
    id: 'c1',
    assetId: 'm1',
    type: 'video',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 30,
    inPoint: 0,
    outPoint: 30,
    x: 0,
    y: 0,
    width: 64,
    height: 64,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0,
    anchorY: 0,
    volume: 1,
    muted: false,
  } as Clip];
  return project;
}

describe('per-session preview compositors (#137 Slice 3)', () => {
  it('keys compositor instances by session id and drops them on dispose', () => {
    const first = getPreviewCompositorFor('reg-a');
    expect(getPreviewCompositorFor('reg-a')).toBe(first);
    const other = getPreviewCompositorFor('reg-b');
    expect(other).not.toBe(first);

    disposePreviewCompositor('reg-a');
    expect(getPreviewCompositorFor('reg-a')).not.toBe(first);
    disposePreviewCompositor('reg-a');
    disposePreviewCompositor('reg-b');
  });

  it('composites each session from that session’s own project', async () => {
    const a = getPreviewCompositorFor('own-a');
    const b = getPreviewCompositorFor('own-b');
    const projectA = createEmptyProject(); // 1920x1080 default canvas
    const projectB = createEmptyProject();
    projectB.settings.width = 640;
    projectB.settings.height = 360;
    a.setProject(projectA);
    b.setProject(projectB);
    const { win: winA, send: sendA } = fakeWin(31);
    const { win: winB, send: sendB } = fakeWin(32);

    await a.compositeFrame(0, winA);
    await b.compositeFrame(0, winB);

    expect(frameLengths(sendA)).toEqual([1920 * 1080 * 4]);
    expect(frameLengths(sendB)).toEqual([640 * 360 * 4]);
    disposePreviewCompositor('own-a');
    disposePreviewCompositor('own-b');
  });

  it('drops an in-flight frame only when its own session replaces the project', async () => {
    const a = getPreviewCompositorFor('inval-a');
    a.setProject(createEmptyProject());
    const { win: winA, send: sendA } = fakeWin(41);

    const run = a.compositeFrame(0, winA);
    // The session's own subsequent write mints a new project object, so the
    // stale in-flight frame must not publish over it.
    a.setProject(createEmptyProject());
    await run;

    expect(frameLengths(sendA)).toHaveLength(0);
    disposePreviewCompositor('inval-a');
  });

  it('keeps one session’s in-flight frame alive when another session sets its project', async () => {
    const a = getPreviewCompositorFor('keep-a');
    const b = getPreviewCompositorFor('keep-b');
    a.setProject(createEmptyProject());
    b.setProject(createEmptyProject());
    const { win: winA, send: sendA } = fakeWin(51);

    const runA = a.compositeFrame(0, winA);
    // B's own edit must not invalidate A's request (the shared-instance bug).
    b.setProject(createEmptyProject());
    await runA;

    expect(frameLengths(sendA)).toHaveLength(1);
    disposePreviewCompositor('keep-a');
    disposePreviewCompositor('keep-b');
  });

  it('delivers a late frame only to the window that asked, never another session’s', async () => {
    const a = getPreviewCompositorFor('late-a');
    const b = getPreviewCompositorFor('late-b');
    a.setProject(projectWithVideoClip()); // blocks on the mocked decoder
    const projectB = createEmptyProject();
    projectB.settings.width = 640;
    projectB.settings.height = 360;
    b.setProject(projectB);
    const { win: winA, send: sendA } = fakeWin(61);
    const { win: winB, send: sendB } = fakeWin(62);

    const runA = a.compositeFrame(0, winA);
    expect(decodeWaiters).toHaveLength(1); // A is genuinely in flight

    const runB = b.compositeFrame(0, winB);
    await runB;
    expect(frameLengths(sendB)).toEqual([640 * 360 * 4]);
    expect(frameLengths(sendA)).toHaveLength(0); // A's decode still pending

    // A's frame finishes late — it lands on A's window only. The mock's
    // getFrame parked this resolve; calling it delivers the decoded frame.
    decodeWaiters.shift()!({
      assetPath: 'C:/media/clip.mp4',
      sourceSeconds: 0,
      width: 64,
      height: 64,
      data: Buffer.alloc(64 * 64 * 4, 96),
      decodedAt: Date.now(),
    });
    await runA;
    // A's frame is the no-addon fallback (this file never loads one): the
    // decoded layer on the session's own 1920x1080 canvas. It used to publish
    // the 64x64 layer buffer, which PreviewCanvas drops as mis-sized.
    expect(frameLengths(sendA)).toEqual([1920 * 1080 * 4]);
    expect(frameLengths(sendB)).toEqual([640 * 360 * 4]);
    disposePreviewCompositor('late-a');
    disposePreviewCompositor('late-b');
  });

  it('routes preview IPC to the requesting session’s compositor', async () => {
    const projectA = createEmptyProject(); // 1920x1080
    const projectB = createEmptyProject();
    projectB.settings.width = 640;
    projectB.settings.height = 360;
    registerPreviewHandlers((sender) => {
      if (sender.id === 1) return { sessionId: 'ipc-a', project: projectA };
      if (sender.id === 2) return { sessionId: 'ipc-b', project: projectB };
      return null;
    });
    const { win: winA, send: sendA } = fakeWin(1);
    const { win: winB, send: sendB } = fakeWin(2);
    fromWebContents.mockImplementation((wc: { id: number }) => (wc.id === 1 ? winA : winB));
    const composite = ipcHandlers.get('preview:composite-frame')!;

    // Overlapping requests from both sessions: each must composite its own
    // project into its own window. On the Slice 1 shared instance, B's
    // setProject here invalidated A's request and winA received nothing.
    const runA = composite({ sender: { id: 1 } }, 0, []);
    const runB = composite({ sender: { id: 2 } }, 0, []);
    await Promise.all([runA, runB]);

    expect(frameLengths(sendA)).toEqual([1920 * 1080 * 4]);
    expect(frameLengths(sendB)).toEqual([640 * 360 * 4]);
    disposePreviewCompositor('ipc-a');
    disposePreviewCompositor('ipc-b');
  });
});

it('routes painted-frame scopes only from the explicit primary to same-session subscribers', async () => {
  const a = createSession(), b = createSession();
  const ap = fakeWin(101), ad = fakeWin(102), bp = fakeWin(201), foreign = fakeWin(999);
  addWindow(a.id, ad.win.webContents); // intentionally before primary, no role inference
  addWindow(a.id, ap.win.webContents, 'primary'); addWindow(b.id, bp.win.webContents, 'primary');
  const raster = (s: Session, r: number, g: number) => {
    const p = createEmptyProject(); p.settings.width = 2; p.settings.height = 2;
    s.controller.adoptProject(p);
    const clipId = s.controller.addTitleClip({ trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Probe' });
    expect(clipId).toBeTruthy();
    return { clipId, width: 2, height: 2, x: 0, y: 0, rgba: Buffer.from(Array.from({length: 4}, () => [r,g,0,255]).flat()) };
  };
  const red = raster(a, 255, 0), green = raster(b, 0, 255);
  registerPreviewHandlers(sender => {
    const s = getSessionForSender(sender);
    return s ? { sessionId: s.id, project: s.controller.getProject() } : null;
  });
  const windows = new Map([ap, ad, bp, foreign].map(w => [w.win.webContents.id, w.win]));
  fromWebContents.mockImplementation((wc: {id:number}) => windows.get(wc.id));
  const invoke = (channel: string, w: typeof ap, ...args: unknown[]) =>
    ipcHandlers.get(channel)!({ sender: w.win.webContents }, ...args);
  const scopes = (w: typeof ap) => w.send.mock.calls.filter(c => c[0] === 'preview:histogram').map(c => c[1] as PreviewHistogramEvent);
  const frames = (w: typeof ap) => w.send.mock.calls.filter(c => c[0] === 'preview:frame');
  try {
    expect(invoke('preview:histogram-subscribe', ad, true, -1)).toBe(false);
    expect(invoke('preview:histogram-subscribe', ad, true, NaN)).toBe(false);
    expect(invoke('preview:histogram-subscribe', ad, true, '1')).toBe(false);
    expect(invoke('preview:histogram-subscribe', ad, true, 1)).toBe(true);
    expect(ad.send.mock.calls.at(-1)).toEqual(['preview:histogram', null, 1]);
    expect(invoke('preview:histogram-subscribe', bp, true)).toBe(true);
    expect(invoke('preview:histogram-subscribe', foreign, true)).toBe(false);
    expect(scopes(ad)).toEqual([null]); expect(scopes(bp)).toEqual([null]);
    const decodes = decodeWaiters.length;
    await invoke('preview:composite-frame', ap, 0, [red]);
    const stampA = frames(ap)[0]![2] as PreviewFrameStamp;
    expect(frames(ap)[0]![1]).toEqual(red.rgba); expect(stampA.frameIndex).toBe(0);
    expect(scopes(ad)).toEqual([null]);
    expect(invoke('preview:histogram-painted', ad, {kind:'painted',stamp:stampA})).toBe(false);
    expect(invoke('preview:histogram-painted', bp, {kind:'painted',stamp:stampA})).toBe(false);
    expect(invoke('preview:histogram-painted', foreign, {kind:'painted',stamp:stampA})).toBe(false);
    expect(invoke('preview:histogram-painted', ap, {kind:'painted',stamp:stampA,cacheKey:'foreign',cacheEntryId:999})).toBe(true);
    expect(scopes(ad).at(-1)?.bins?.y[54]).toBe(1);
    expect(ad.send.mock.calls.at(-1)?.[2]).toBe(1);
    expect(invoke('preview:histogram-subscribe', ad, true, 2)).toBe(true);
    expect(ad.send.mock.calls.at(-1)).toEqual(['preview:histogram', scopes(ad).at(-1), 2]);
    expect(scopes(ad).at(-1)?.bins?.y[54]).toBe(1);
    expect(scopes(bp)).toEqual([null]);
    expect(frames(ad)).toHaveLength(0);
    await invoke('preview:composite-frame', bp, 0, [green]);
    const stampB = frames(bp)[0]![2] as PreviewFrameStamp;
    expect(invoke('preview:histogram-painted', bp, {kind:'painted',stamp:stampB})).toBe(true);
    expect(scopes(bp).at(-1)?.bins?.y[182]).toBe(1);
    expect(scopes(ad).at(-1)?.bins?.y[54]).toBe(1);
    expect(invoke('preview:histogram-subscribe', ap, true)).toBe(true);
    expect(scopes(ap).at(-1)?.bins?.y[54]).toBe(1);
    const lastDetached = scopes(ad).length;
    expect(invoke('preview:histogram-subscribe', ad, false)).toBe(true);
    expect(invoke('preview:histogram-painted', ap, {kind:'clear',throughGeneration:stampA.generation})).toBe(true);
    expect(scopes(ap).at(-1)).toBeNull(); expect(scopes(ad)).toHaveLength(lastDetached);
    expect(scopes(foreign)).toEqual([]); expect(decodeWaiters.length).toBe(decodes);
  } finally { disposePreviewCompositor(a.id); disposePreviewCompositor(b.id); removeSession(a.id); removeSession(b.id); }
});
