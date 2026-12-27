import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
let project: Project;
beforeEach(() => {
  el = new FakeAudio();
  project = createEmptyProject();
  project.settings.fps = 30;
  project.media = [{ id: 'a', path: 'C:/media/fade-fixture.wav', filename: 'fade-fixture.wav', type: 'audio',
    duration: 300, fps: 30, fileSize: 1, addedAt: '2026-12-27T00:00:00Z' }];
  const clip: Clip = {
    id: 'c', assetId: 'a', type: 'audio', trackId: 'a1', startFrame: 300,
    durationFrames: 60, inPoint: 30, outPoint: 90,
    x: 0, y: 0, width: 1, height: 1, rotation: 0, scaleX: 1, scaleY: 1,
    opacity: 1, anchorX: 0, anchorY: 0, volume: 0.8, muted: false, fadeInFrames: 15, fadeOutFrames: 15,
  };
  project.timeline.clips = [clip];
  getState.mockImplementation(() => ({ project, isPlaying: true, playbackRate: 1,
    offlinePaths: new Set<string>(), getProjectFps: () => 30 }));
  vi.stubGlobal('document', { createElement: vi.fn(() => el) });
  vi.stubGlobal('AudioContext', class { constructor() { throw new Error('No audio device in test'); } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('audio preview fade gain routing', () => {
  it('drives the actual media-element fallback from head to tail and pauses at the half-open end', () => {
    const manager = new AudioPreviewManager();
    manager.sync(300, true);
    expect(el.currentTime).toBe(1); // trimmed source time is unchanged
    expect(el.volume).toBe(0);
    manager.sync(305, true);
    expect(el.volume).toBeCloseTo(0.8 / 3, 6);
    manager.sync(315, true);
    expect(el.volume).toBe(0.8);
    manager.sync(350, true);
    expect(el.volume).toBeCloseTo(0.8 * 10 / 15, 6);
    manager.sync(359, true);
    expect(el.volume).toBeCloseTo(0.8 / 15, 6);
    expect(el.play).toHaveBeenCalledTimes(1);
    manager.sync(360, true);
    expect(el.paused).toBe(true);
  });

  it('sends faded boosted automation to the Web Audio output gain, not element volume', () => {
    // Exercise the actual graph routing/updates without opening an audio
    // device. Stub only the browser node constructors, not the gain plan.
    const outputGains: Array<{ value: number }> = [];
    class FakeNode { connect = vi.fn(); }
    const param = () => ({ value: 1 });
    vi.stubGlobal('AudioContext', class {
      destination = new FakeNode();
      createMediaElementSource() { return new FakeNode(); }
    });
    vi.stubGlobal('StereoPannerNode', class extends FakeNode { pan = param(); });
    vi.stubGlobal('BiquadFilterNode', class extends FakeNode { gain = param(); frequency = param(); });
    vi.stubGlobal('DynamicsCompressorNode', class extends FakeNode {
      threshold = param(); ratio = param(); attack = param(); release = param(); knee = param();
    });
    vi.stubGlobal('GainNode', class extends FakeNode {
      gain = param();
      constructor() { super(); outputGains.push(this.gain); }
    });
    const clip = project.timeline.clips[0]!;
    clip.volume = 0.1;
    clip.volumeDb = [{ frame: 300, value: 12 }, { frame: 360, value: 12 }];
    const boost = Math.pow(10, 12 / 20);
    const manager = new AudioPreviewManager();
    manager.sync(300, true);
    expect(outputGains).toHaveLength(2); // compressor makeup, then clip gain
    expect(outputGains[1].value).toBe(0);
    expect(el.volume).toBe(1);
    manager.sync(305, true);
    expect(outputGains[1].value).toBeCloseTo(boost / 3, 6);
    expect(outputGains[1].value).toBeGreaterThan(1);
    manager.sync(350, true);
    expect(outputGains[1].value).toBeCloseTo(boost * 10 / 15, 6);
    expect(el.volume).toBe(1);
    expect(el.play).toHaveBeenCalledTimes(1);
  });
});
