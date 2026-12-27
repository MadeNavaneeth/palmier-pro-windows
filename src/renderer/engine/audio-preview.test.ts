import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject, type Clip, type Project } from '../../shared/types/project';
import { AudioPreviewManager } from './audio-preview';
import { EditorController } from '../../shared/editor/controller';
import { resolveRenderTimeline } from '../../shared/editor/compound';

const { getState } = vi.hoisted(() => ({ getState: vi.fn() }));
vi.mock('../store/timeline', () => ({ useTimelineStore: { getState } }));

class FakeAudio {
  src = '';
  preload = '';
  private clock = 0;
  private rate = 1;
  duration = Infinity;
  volume = 1;
  paused = true;
  seekWrites = vi.fn((value: number) => { this.clock = value; });
  rateWrites = vi.fn((value: number) => { this.rate = value; });
  get currentTime() { return this.clock; }
  set currentTime(value: number) { this.seekWrites(value); }
  get playbackRate() { return this.rate; }
  set playbackRate(value: number) { this.rateWrites(value); }
  advanceNativeClock(value: number) { this.clock = value; }
  play = vi.fn(async () => { this.paused = false; });
  pause = vi.fn(() => { this.paused = true; });
  removeAttribute = vi.fn((name: string) => { if (name === 'src') this.src = ''; });
  load = vi.fn();
}
let el: FakeAudio;
let elements: FakeAudio[];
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

function overlappingClips(secondDuration = 60): [Clip, Clip] {
  const first: Clip = { ...state.project.timeline.clips[0]!, id: 'first',
    speed: 1, outPoint: 90, volume: .25, pan: -1 };
  const second: Clip = { ...state.project.timeline.clips[0]!, id: 'second',
    trackId: 'a2', speed: 2, inPoint: 90, outPoint: 90 + 2 * secondDuration,
    durationFrames: secondDuration, volume: .75, pan: 1 };
  state.project.timeline.tracks.push({
    ...state.project.timeline.tracks.find(t => t.id === 'a1')!, id: 'a2', name: 'Audio 2',
  });
  state.project.timeline.clips = [first, second];
  return [first, second];
}

beforeEach(() => {
  el = new FakeAudio();
  elements = [];
  createElement = vi.fn(() => {
    const next = elements.length === 0 ? el : new FakeAudio();
    elements.push(next);
    return next;
  });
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
  it('mixes simultaneous same-source lanes on independent clocks and preserves their leases across reorder', () => {
    const [first, second] = overlappingClips();
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    expect(elements).toHaveLength(2);
    const [a, b] = elements;
    expect(a.src).toBe(b.src);
    expect([a.currentTime, a.playbackRate, a.volume]).toEqual([2, 1, .25]);
    expect([b.currentTime, b.playbackRate, b.volume]).toEqual([5, 2, .75]);
    expect(a.play).toHaveBeenCalledTimes(1);
    expect(b.play).toHaveBeenCalledTimes(1);
    const writes = elements.map(e => [e.seekWrites.mock.calls.length, e.rateWrites.mock.calls.length]);
    a.advanceNativeClock(2 + 1 / 30);
    b.advanceNativeClock(5 + 2 / 30);
    state.project.timeline.clips = [second, first];
    manager.sync(331, true);
    expect(elements).toHaveLength(2);
    expect(elements.map(e => [e.seekWrites.mock.calls.length, e.rateWrites.mock.calls.length])).toEqual(writes);
    expect([a.volume, a.playbackRate, b.volume, b.playbackRate]).toEqual([.25, 1, .75, 2]);
    expect(a.play).toHaveBeenCalledTimes(1);
    expect(b.play).toHaveBeenCalledTimes(1);
  });

  it('stops only the muted, non-soloed or ended occurrence, and reuses its parked same-path element', () => {
    const [first, second] = overlappingClips(90);
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    const [a, b] = elements;
    expect(elements).toHaveLength(2);
    first.muted = true;
    manager.sync(331, true);
    expect(a.paused).toBe(true);
    expect(b.paused).toBe(false);
    expect(b.pause).not.toHaveBeenCalled();
    first.muted = false;
    manager.sync(332, true);
    expect(elements).toHaveLength(2);
    expect(a.paused).toBe(false);
    expect(a.play).toHaveBeenCalledTimes(2);

    const lane = state.project.timeline.tracks.find(t => t.id === 'a2')!;
    lane.soloed = true;
    manager.sync(333, true);
    expect(a.paused).toBe(true);
    expect(b.paused).toBe(false);
    expect(b.pause).not.toHaveBeenCalled();
    lane.soloed = false;
    manager.sync(334, true);
    expect(a.paused).toBe(false);
    expect(elements).toHaveLength(2);

    manager.sync(360, true);
    expect(first.durationFrames).toBe(60);
    expect(second.durationFrames).toBe(90);
    expect(a.paused).toBe(true); // first exact exclusive endpoint
    expect(b.paused).toBe(false);
    expect(b.pause).not.toHaveBeenCalled();
    manager.sync(390, true);
    expect(b.paused).toBe(true);
    expect(elements.filter(e => e.load.mock.calls.length > 0)).toHaveLength(1);
  });

  it('never starts a voice at known actual source EOF, but resumes on a valid earlier seek', () => {
    el.duration = 2.9;
    const manager = new AudioPreviewManager();
    manager.sync(330, true); // expected source clock is 3.0s
    expect(el.play).not.toHaveBeenCalled();
    expect(el.seekWrites).not.toHaveBeenCalled();
    manager.sync(320, true);
    expect(el.currentTime).toBeCloseTo(1 + 40 / 30, 8);
    expect(el.play).toHaveBeenCalledTimes(1);
  });

  it('does not repeatedly restart one source at actual EOF while another same-file occurrence plays', () => {
    overlappingClips();
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    const [a, b] = elements;
    a.duration = 5.05;
    b.duration = 5.05;
    manager.sync(333, true); // b's expected source clock 5.2 is past EOF; a's is 2.1
    expect(a.paused).toBe(false);
    expect(b.paused).toBe(true);
    const bWrites = b.seekWrites.mock.calls.length;
    manager.sync(334, true);
    expect(b.play).toHaveBeenCalledTimes(1);
    expect(b.seekWrites).toHaveBeenCalledTimes(bWrites);
    manager.sync(330, true); // real valid earlier seek
    expect(b.currentTime).toBe(5);
    expect(b.paused).toBe(false);
    expect(b.play).toHaveBeenCalledTimes(2);
    expect(a.pause).not.toHaveBeenCalled();
  });

  it('releases only the relinked voice, retires offline-path resources, and never plays a paused plan', () => {
    const [, second] = overlappingClips();
    const asset = state.project.media[0]!;
    second.assetId = 'b';
    state.project.media = [asset, { ...asset, id: 'b' }];
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    const [a, b] = elements;
    state.project.media = [{ ...asset, path: 'C:/media/relinked.wav' }, state.project.media[1]!];
    b.advanceNativeClock(5 + 2 / 30);
    manager.sync(331, true);
    expect(elements).toHaveLength(3);
    const replacement = elements[2]!;
    expect(replacement.src).toContain('relinked.wav');
    expect(replacement.currentTime).toBeCloseTo(2 + 1 / 30, 8);
    expect(a.paused).toBe(true);
    expect(b.paused).toBe(false);
    expect(b.pause).not.toHaveBeenCalled();
    expect(b.seekWrites).toHaveBeenCalledTimes(1);

    state.offlinePaths.add(asset.path);
    manager.sync(332, true);
    for (const old of [a, b]) {
      expect(old.paused).toBe(true);
      expect(old.removeAttribute).toHaveBeenCalledWith('src');
      expect(old.load).toHaveBeenCalledTimes(1);
    }
    expect(replacement.paused).toBe(false);
    state.isPlaying = false;
    manager.sync(333, true); // stale tick cannot restart it
    expect(replacement.paused).toBe(true);
    expect(replacement.play).toHaveBeenCalledTimes(1);
    manager.stopAll();
    expect(replacement.play).toHaveBeenCalledTimes(1);
  });

  it('distinguishes actual copied compound occurrences that retain the same nested leaf ID', () => {
    const controller = new EditorController(state.project);
    const title = controller.addTitleClip({ trackId: 'v1', startFrame: 300, durationFrames: 60, text: 'Fixture' });
    const nest = controller.nestClips(['c', title]);
    const dest = controller.addTrack('video', 'Second compound');
    expect(controller.copyClips([nest.compoundClipId])).toBe(1);
    const pasted = controller.pasteClips({ trackId: dest, startFrame: 300 });
    expect(pasted).toHaveLength(1);
    state.project = controller.getProject();
    const leaves = resolveRenderTimeline(state.project).clips.filter(c => c.type === 'audio');
    expect(leaves).toHaveLength(2);
    expect(leaves[0].id).toBe(leaves[1].id);
    expect(leaves[0].trackId).not.toBe(leaves[1].trackId);
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    expect(elements).toHaveLength(2);
    expect(elements.map(e => [e.currentTime, e.playbackRate])).toEqual([[3, 2], [3, 2]]);
    // Muting one actual outer occurrence must not mute its shared inner leaf
    // in the other compound instance.
    controller.applyClipProperties([nest.compoundClipId], 'Mute one occurrence', draft => {
      draft.muted = true;
      return true;
    });
    state.project = controller.getProject();
    manager.sync(331, true);
    expect(elements.filter(e => !e.paused)).toHaveLength(1);
    expect(elements.filter(e => e.paused)).toHaveLength(1);
  });

  it('reuses one same-file element across many sequential clip identities', () => {
    const clip = state.project.timeline.clips[0]!;
    state.project.timeline.clips = Array.from({ length: 40 }, (_, i) => ({
      ...clip, id: 'sequence-' + i, startFrame: 300 + i * 10, durationFrames: 10,
      inPoint: i % 5 * 10, outPoint: i % 5 * 10 + 10, speed: 1,
    }));
    const manager = new AudioPreviewManager();
    for (let i = 0; i < 40; i++) manager.sync(300 + i * 10, true);
    expect(elements).toHaveLength(1);
    expect(el.play).toHaveBeenCalledTimes(40);
    expect(el.load).not.toHaveBeenCalled();
    manager.stopAll();
    expect(el.paused).toBe(true);
  });

  it('bounds parked elements across paths and retires their native file handles', () => {
    const asset = state.project.media[0]!;
    const clip = state.project.timeline.clips[0]!;
    state.project.media = Array.from({ length: 20 }, (_, i) => ({
      ...asset, id: 'source-' + i, path: 'C:/media/voice-' + i + '.wav',
    }));
    state.project.timeline.clips = state.project.media.map((source, i) => ({
      ...clip, id: 'sequence-' + i, assetId: source.id, startFrame: 300 + i * 10,
      durationFrames: 10, inPoint: 0, outPoint: 10, speed: 1,
    }));
    const manager = new AudioPreviewManager();
    for (let i = 0; i < 20; i++) manager.sync(300 + i * 10, true);
    manager.stopAll();
    expect(elements).toHaveLength(20);
    expect(elements.filter(e => e.load.mock.calls.length > 0)).toHaveLength(4);
    expect(elements.every(e => e.paused)).toBe(true);
    expect(elements.slice(0, 4).every(e => e.src === '')).toBe(true);
    manager.sync(490, true); // recent path stays reusable
    expect(elements).toHaveLength(20);
    manager.sync(300, true); // oldest retired path requires a new element
    expect(elements).toHaveLength(21);
  });

  it('routes two independent same-file graphs through one AudioContext and disconnects only excess parked nodes', () => {
    const [first] = overlappingClips();
    const sources = new Map<FakeAudio, FakeNode>();
    const gains: Array<{ value: number }> = [];
    const pans: Array<{ value: number }> = [];
    class FakeNode { connect = vi.fn(); disconnect = vi.fn(); }
    const param = () => ({ value: 1 });
    let contexts = 0;
    vi.stubGlobal('AudioContext', class {
      destination = new FakeNode();
      constructor() { contexts++; }
      createMediaElementSource(audio: FakeAudio) {
        const node = new FakeNode(); sources.set(audio, node); return node;
      }
    });
    vi.stubGlobal('StereoPannerNode', class extends FakeNode {
      pan = param();
      constructor() { super(); pans.push(this.pan); }
    });
    vi.stubGlobal('BiquadFilterNode', class extends FakeNode { gain = param(); frequency = param(); });
    vi.stubGlobal('DynamicsCompressorNode', class extends FakeNode {
      threshold = param(); ratio = param(); attack = param(); release = param(); knee = param();
    });
    vi.stubGlobal('GainNode', class extends FakeNode {
      gain = param();
      constructor() { super(); gains.push(this.gain); }
    });
    const manager = new AudioPreviewManager();
    manager.sync(330, true);
    expect(contexts).toBe(1);
    expect(elements).toHaveLength(2);
    expect(sources.size).toBe(2);
    expect(pans.map(p => p.value)).toEqual([-1, 1]);
    expect(gains.map(g => g.value)).toEqual([1, .25, 1, .75]);
    expect(elements.map(e => e.volume)).toEqual([1, 1]);
    manager.stopAll();
    const retired = elements.find(e => e.load.mock.calls.length > 0)!;
    const retained = elements.find(e => e !== retired)!;
    expect(retired.removeAttribute).toHaveBeenCalledWith('src');
    expect(sources.get(retired)!.disconnect).toHaveBeenCalledTimes(1);
    expect(sources.get(retained)!.disconnect).not.toHaveBeenCalled();
    expect(retained.paused).toBe(true);
    state.project.timeline.clips = [first];
    manager.sync(330, true);
    expect(elements).toHaveLength(2);
    expect(contexts).toBe(1);
    expect(sources.size).toBe(2);
    expect(retained.paused).toBe(false);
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
