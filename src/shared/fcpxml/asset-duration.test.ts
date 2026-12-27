import { describe, expect, it } from 'vitest';
import { EditorController } from '../editor/controller';
import { assetDurationSeconds, secondsToProjectFrames } from '../media/source-time';
import { createEmptyProject, type MediaAsset } from '../types/project';
import { applyFcpxmlPlan } from './apply';
import { exportFcpxml } from './exporter';
import { parseFcpxml, parseFcpxmlTime } from './importer';

const SOURCE_SECONDS = 0.48;
const SOURCE_FPS = 25;
const SOURCE_PATH = 'X:/media/synthetic.mp4';

function editorAtFps(fps: number): EditorController {
  const project = createEmptyProject('Asset duration');
  project.settings.fps = fps;
  return new EditorController(project);
}

/** Model shape produced by the MediaBin import: real probe seconds rounded
 * to the PROJECT clock; the original stream rate is separate metadata. */
function videoAsset(fps: number, overrides: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id: 'source', path: SOURCE_PATH, filename: 'synthetic.mp4', type: 'video',
    duration: secondsToProjectFrames(SOURCE_SECONDS, fps), fps: SOURCE_FPS,
    width: 128, height: 72, codec: 'mpeg4', fileSize: 1,
    addedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  };
}

function wireDuration(xml: string, element: 'asset' | 'timecode'): number | null {
  const opening = new RegExp('<' + element + '\\b[^>]*>').exec(xml)?.[0];
  const raw = opening?.match(/\bduration="([^"]+)"/)?.[1];
  return raw === undefined ? null : parseFcpxmlTime(raw);
}

function timeMapSourceEnd(xml: string): number | null {
  const points = [...xml.matchAll(/<timept time="([^"]+)" value="([^"]+)"/g)];
  const raw = points.at(-1)?.[2];
  return raw === undefined ? null : parseFcpxmlTime(raw);
}

describe('FCPXML source resource duration uses project-frame seconds (#154)', () => {
  it.each([[25, 12, 0.48], [30, 14, 14 / 30], [60, 29, 29 / 60]])('declares the actual model duration in flat and compound exports at %s fps', (fps, frames, expected) => {
    const source = editorAtFps(fps);
    const asset = videoAsset(fps);
    expect(asset.duration).toBe(frames);
    source.importMediaAssets([asset]);
    const span = Math.floor(asset.duration / 3);
    const id = source.addClip({ assetId: asset.id, trackId: 'v1', startFrame: 2, durationFrames: span });
    source.trimClip(id, 1, 1 + span);
    source.setClipSpeed(id, 2);
    const original = source.getClips().find((clip) => clip.id === id)!;
    expect(original.outPoint).toBeLessThanOrEqual(asset.duration);
    expect(original.inPoint).toBe(1);
    expect(original.speed).toBe(2);

    expect(assetDurationSeconds(asset, fps)).toBeCloseTo(expected, 12);
    // 0.48 sec is projected to nearest project frame; the source's 25 fps is
    // NOT the divisor for the stored frame count on a 30/60 fps timeline.
    expect(Math.abs(expected - SOURCE_SECONDS)).toBeLessThanOrEqual(0.5 / fps);
    for (const compound of [false, true]) {
      if (compound) source.nestClips([id], { name: 'Nested' });
      const xml = exportFcpxml(source.getProject());
      const plan = parseFcpxml(xml);
      expect(plan.assets).toHaveLength(1);
      expect(wireDuration(xml, 'asset')).toBeCloseTo(expected, 6);
      expect(plan.assets[0].durationSec).toBeCloseTo(expected, 6);
      // A whole-media retime already used the correct project-frame seconds;
      // the declared source resource and the source-axis endpoint must agree.
      expect(timeMapSourceEnd(xml)).toBeCloseTo(expected, 6);
      expect(wireDuration(xml, 'asset')).toBe(timeMapSourceEnd(xml));

      const target = editorAtFps(fps);
      target.importMediaAssets([{ ...asset, id: 'reprobed' }]);
      const result = applyFcpxmlPlan(target, plan, new Map([[asset.path, 'reprobed']]),
        new Map([[asset.path, { width: asset.width, height: asset.height }]]));
      expect(result.placedClips).toBe(1);
      const carrier = target.getClips()[0]!;
      const imported = compound ? target.getProject().timelines?.[carrier.compoundTimelineId!]?.clips[0] : carrier;
      expect(imported).toMatchObject({ type: 'video', inPoint: original.inPoint, outPoint: original.outPoint,
        durationFrames: original.durationFrames });
      expect(imported?.speed).toBeCloseTo(2, 5);
    }
  });

  it('uses the same converted duration for the flat asset and its timecode child', () => {
    const fps = 60;
    const source = editorAtFps(fps);
    const asset = videoAsset(fps, { startTimecode: '01:00:00:00' });
    source.importMediaAssets([asset]);
    source.addClip({ assetId: asset.id, trackId: 'v1', startFrame: 0, durationFrames: 10 });
    const xml = exportFcpxml(source.getProject());
    const expected = assetDurationSeconds(asset, fps);
    expect(xml).toContain('<timecode start="3600.000000s"');
    expect(wireDuration(xml, 'asset')).toBeCloseTo(expected, 6);
    expect(wireDuration(xml, 'timecode')).toBe(wireDuration(xml, 'asset'));
    expect(parseFcpxml(xml).assets[0]).toMatchObject({ startTimecode: '01:00:00:00',
      durationSec: expect.closeTo(expected, 6) });
  });

  it('declares audio-only source duration using the timeline clock without a source fps', () => {
    const source = editorAtFps(30);
    const sound: MediaAsset = { id: 'sound', path: 'X:/media/silent.wav', filename: 'silent.wav', type: 'audio',
      duration: 90, audioCodec: 'pcm_s16le', sampleRate: 48000, channels: 1,
      fileSize: 1, addedAt: '2026-01-01T00:00:00.000Z' };
    source.importMediaAssets([sound]);
    source.addClip({ assetId: sound.id, trackId: 'a1', startFrame: 15, durationFrames: 30 });
    const xml = exportFcpxml(source.getProject());
    expect(wireDuration(xml, 'asset')).toBe(3);
    expect(parseFcpxml(xml).assets[0]).toMatchObject({ hasAudio: true, hasVideo: false, durationSec: 3 });
    expect(parseFcpxml(xml).clips[0]).toMatchObject({ kind: 'audio', startFrame: 15, durationFrames: 30 });
  });

  it.each([false, true])('preserves the zero-duration still resource (compound=%s)', (compound) => {
    const source = editorAtFps(30);
    const still: MediaAsset = { id: 'still', path: 'X:/media/still.png', filename: 'still.png',
      type: 'image', duration: 0, width: 128, height: 72, fileSize: 1,
      addedAt: '2026-01-01T00:00:00.000Z' };
    source.importMediaAssets([still]);
    const id = source.addClip({ assetId: still.id, trackId: 'v1', startFrame: 0, durationFrames: 60 });
    if (compound) source.nestClips([id], { name: 'Still nest' });
    const xml = exportFcpxml(source.getProject());
    expect(xml.match(/<asset\b[^>]*>/)?.[0]).toContain('duration="0s"');
    expect(parseFcpxml(xml).assets[0].durationSec).toBe(0);
    expect(xml).toContain('<video ');
  });
});
