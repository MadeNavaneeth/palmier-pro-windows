import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject, type Clip, type Project } from '../../shared/types/project';
import { AudioPreviewManager } from './audio-preview';

const { getState } = vi.hoisted(() => ({ getState: vi.fn() }));
vi.mock('../store/timeline', () => ({ useTimelineStore: { getState } }));

class FakeAudio {
  src = '';
  preload = '';
  currentTime = 0;
  playbackRate = 1;
  volume = 1;
  paused = true;
  play = vi.fn(async () => { this.paused = false; });
  pause = vi.fn(() => { this.paused = true; });
}
let el: FakeAudio;
let createElement: ReturnType<typeof vi.fn>;
let state: {
  project: Project; playbackRate: number; isPlaying: boolean;
  offlinePaths: Set<string>; getProjectFps: () => number;
};
function makeProject(): Project {
  const project = createEmptyProject();
  project.settings.fps = 30;
  project.media = [{ id: 'a', path: 'C:/media/test.wav', filename: 'test.wav', type: 'audio', duration: 300, fps: 30, fileSize: 1, addedAt: new Date().toISOString() }];
  const clip: Clip = {
    id: 'c', assetId: 'a', type: 'audio', trackId: 'a1', startFrame: 300,
    durationFrames: 60, inPoint: 30, outPoint: 150, speed: 2,
    x: 0, y: 0, width: 1, height: 1, rotation: 0, scaleX: 1, scaleY: 1,
    opacity: 1, anchorX: 0, anchorY: 0, volume: 1, muted: false,
  };
  project.timeline.clips = [clip];
  return project;
}
function setSpeed(speed: number) {
  state.project = { ...state.project, timeline: { ...state.project.timeline, clips: state.project.timeline.clips.map(c => ({ ...c, speed, outPoint: c.inPoint + Math.round(c.durationFrames * speed) })) } };
}

beforeEach(() => {
  el = new FakeAudio();
  createElement = vi.fn(() => el);
  state = { project: makeProject(), isPlaying: true, playbackRate: 1, offlinePaths: new Set(), getProjectFps: () => 30 };
  getState.mockImplementation(() => state);
  vi.stubGlobal('document', { createElement });
  // Exercise the actual direct-media-element fallback.
  vi.stubGlobal('AudioContext', class { constructor() { throw new Error('No audio device in test'); } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('preview audio media-element clock', () => {
  it('sets clip rate and source-time offset before starting audible playback', () => {
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    expect(createElement).toHaveBeenCalledWith('audio');
    expect(el.playbackRate).toBe(2);
    expect(el.currentTime).toBe(3);
    expect(el.play).toHaveBeenCalledTimes(1);
  });
  it('re-anchors a rate change even when ordinary drift is below the seek threshold', () => {
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    setSpeed(0.5);
    el.currentTime = 1.55;
    manager.sync(330, true);
    expect(el.playbackRate).toBe(0.5);
    expect(el.currentTime).toBe(1.5);
    expect(el.play).toHaveBeenCalledTimes(1);
    setSpeed(1);
    el.currentTime = 2.05;
    manager.sync(330, true);
    expect(el.playbackRate).toBe(1);
    expect(el.currentTime).toBe(2);
    expect(el.play).toHaveBeenCalledTimes(1);
  });
  it('does not start audio on a paused seek even if a stale tick says to play', () => {
    const manager = new AudioPreviewManager();
    state.isPlaying = false;
    manager.sync(330, true);
    expect(createElement).not.toHaveBeenCalled();
    expect(el.play).not.toHaveBeenCalled();
  });
  it('stops an already active element if the transport pauses before the tick runs', () => {
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    state.isPlaying = false;
    manager.sync(331, true);
    expect(el.paused).toBe(true);
    expect(el.pause).toHaveBeenCalled();
    expect(el.play).toHaveBeenCalledTimes(1);
  });
  it.each([-1, -2, 0.5, 2])('keeps unsupported transport rate %s silent', rate => {
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    state.playbackRate = rate;
    manager.sync(331, true);
    expect(el.paused).toBe(true);
    expect(el.play).toHaveBeenCalledTimes(1);
  });
  it('uses the same final voice for overlapping clips of a source without repeated rate writes and seeks', () => {
    const first = { ...state.project.timeline.clips[0]!, id: 'first', speed: 1, outPoint: 90 };
    const second = { ...state.project.timeline.clips[0]!, id: 'second', trackId: 'a2', speed: 2, outPoint: 150 };
    state.project.timeline.tracks.push({ ...state.project.timeline.tracks.find(t => t.id === 'a1')!, id: 'a2', name: 'Audio 2' });
    state.project.timeline.clips = [first, second];
    let clock = 0;
    let rate = 1;
    const setClock = vi.fn((value: number) => { clock = value; });
    const setRate = vi.fn((value: number) => { rate = value; });
    Object.defineProperty(el, 'currentTime', { get: () => clock, set: setClock });
    Object.defineProperty(el, 'playbackRate', { get: () => rate, set: setRate });
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    expect(setRate.mock.calls).toEqual([[2]]);
    expect(setClock.mock.calls).toEqual([[3]]);
    expect(el.play).toHaveBeenCalledTimes(1);
    // Simulate normal source-clock progression between frames, not a seek.
    clock = 3 + 2 / 30;
    manager.sync(331, true);
    expect(setRate).toHaveBeenCalledTimes(1);
    expect(setClock).toHaveBeenCalledTimes(1);
    expect(el.play).toHaveBeenCalledTimes(1);
  });

  it('pauses an unsupported imported rate and recovers when a supported rate returns', () => {
    let rate = 1;
    Object.defineProperty(el, 'playbackRate', {
      get: () => rate,
      set: (value: number) => { if (value === 99) throw new Error('unsupported media rate'); rate = value; },
    });
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    expect(el.play).toHaveBeenCalledTimes(1);
    setSpeed(99);
    expect(() => manager.sync(330, true)).not.toThrow();
    expect(el.paused).toBe(true);
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(el.currentTime).toBe(3);
    setSpeed(0.5);
    manager.sync(330, true);
    expect(el.playbackRate).toBe(0.5);
    expect(el.currentTime).toBe(1.5);
    expect(el.play).toHaveBeenCalledTimes(2);
  });

});
