import { describe, expect, it } from 'vitest';
import { EditorController } from '../editor/controller';
import type { MediaAsset } from '../types/project';
import { applyFcpxmlPlan } from './apply';
import { exportFcpxml } from './exporter';
import { parseFcpxml } from './importer';

function sourceFor(mediaPath: string) {
  const source = new EditorController();
  const asset: MediaAsset = { id: 'source', path: mediaPath, filename: 'Music & Mix.wav', type: 'audio', duration: 300, fileSize: 1, addedAt: '2026-12-27T00:00:00Z' };
  source.addMedia(asset);
  source.addClip({ assetId: 'source', trackId: 'a1', startFrame: 30, durationFrames: 90 });
  return { asset, xml: exportFcpxml(source.getProject()) };
}

describe('FCPXML outbound media URL sub-delimiters (public GPL mediaSrc parity)', () => {
  it.each([
    ["C:/Media/John's (A&B)+mix, take;=1!$.wav", 'file:///C:/Media/John%27s%20%28A%26B%29%2Bmix%2C%20take%3B%3D1%21%24.wav'],
    ["/tmp/!$&'()*+,;=.wav", 'file:///tmp/%21%24%26%27%28%29%2A%2B%2C%3B%3D.wav'],
    ['C:/Media/100% & #tag.wav', 'file:///C:/Media/100%25%20%26%20%23tag.wav'],
    ['C:/Media/literal %26 %2F.wav', 'file:///C:/Media/literal%20%2526%20%252F.wav'],
    ['C:/Media/Éclair 🌟.wav', 'file:///C:/Media/%C3%89clair%20%F0%9F%8C%9F.wav'],
    ['C:/Media/plain.wav', 'file:///C:/Media/plain.wav'],
    [String.raw`C:\Media\A&B.wav`, 'file:///C:/Media/A%26B.wav'],
  ])('writes and reimports %s as %s', (mediaPath, expectedUrl) => {
    const { asset, xml } = sourceFor(mediaPath);
    expect(/src="([^"]*)"/.exec(xml)?.[1]).toBe(expectedUrl);
    // Non-path attribute escaping is NOT altered.
    expect(xml).toContain('name="Music &amp; Mix.wav"');
    const expectedPath = mediaPath.replace(/\\/g, '/');
    const plan = parseFcpxml(xml);
    expect(plan.assets[0]?.path).toBe(expectedPath);
    const target = new EditorController();
    target.addMedia({ ...asset, id: 'target', path: expectedPath });
    const result = applyFcpxmlPlan(target, plan, new Map([[expectedPath, 'target']]));
    expect(result).toMatchObject({ placedClips: 1, skippedOffline: 0 });
    expect(target.getClips()[0]).toMatchObject({ assetId: 'target', startFrame: 30, durationFrames: 90 });
  });
  it.each([
    [String.raw`\\server\Share & Mix\F (final) #01.wav`, 'file://server/Share%20%26%20Mix/F%20%28final%29%20%2301.wav'],
    ['//server/share/plain.wav', 'file://server/share/plain.wav'],
  ])('keeps the UNC authority on the wire for %s', (mediaPath, expectedUrl) => {
    // Existing reader limitation is unchanged, deliberately not a round-trip.
    const { xml } = sourceFor(mediaPath);
    expect(/src="([^"]*)"/.exec(xml)?.[1]).toBe(expectedUrl);
    expect(xml).toContain('name="Music &amp; Mix.wav"');
  });
});
