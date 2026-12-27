import { describe, expect, it } from 'vitest';
import { EditorController } from '../editor/controller';
import type { MediaAsset } from '../types/project';
import { applyFcpxmlPlan } from './apply';
import { exportFcpxml } from './exporter';
import { parseFcpxml } from './importer';

const cases: Array<[string, string?]> = [
  ['C:/Media/A&B.wav'],
  ['C:/Media/literal &amp;.wav'],
  ['C:/Media/100% & #tag.wav'],
  ['/tmp/A&B.wav'],
  ['C:/Media/A&B.wav', 'file:///C:/Media/A&#38;B.wav'],
  ['C:/Media/A&B.wav', 'file:///C:/Media/A&#x26;B.wav'],
  ['C:/Media/literal &amp;.wav', 'file:///C:/Media/literal%20%26amp%3B.wav'],
  ["C:/Media/John's.wav", 'file:///C:/Media/John&apos;s.wav'],
  ['/tmp/𝄞.wav', 'file:///tmp/&#x1D11E;.wav'],
  ['C:/Media/plain.wav'],
  ['/tmp/%ZZ', 'file:///tmp/%ZZ'],
  ['/tmp/&#0;.wav', 'file:///tmp/&#0;.wav'],
];

describe('FCPXML media-path XML/URL escaping', () => {
  it.each(cases)('resolves and places %s (wire override %s)', (mediaPath, wire) => {
    const source = new EditorController();
    const target = new EditorController();
    const asset: MediaAsset = { id: 'source', path: mediaPath, filename: 'audio.wav', type: 'audio', duration: 300, fileSize: 1, addedAt: '2026-12-27T00:00:00Z' };
    source.addMedia(asset);
    source.addClip({ assetId: 'source', trackId: 'a1', startFrame: 30, durationFrames: 90 });
    target.addMedia({ ...asset, id: 'target' });
    let xml = exportFcpxml(source.getProject());
    if (wire !== undefined) xml = xml.replace(/src="[^"]*"/, () => `src="${wire}"`);
    const plan = parseFcpxml(xml);
    expect(plan.assets[0]?.path).toBe(mediaPath);
    expect(plan.clips[0]).toMatchObject({ assetPath: mediaPath, startFrame: 30, durationFrames: 90 });
    const result = applyFcpxmlPlan(target, plan, new Map([[mediaPath, 'target']]));
    expect(result).toMatchObject({ placedClips: 1, skippedOffline: 0 });
    expect(target.getClips()[0]).toMatchObject({ assetId: 'target', startFrame: 30, durationFrames: 90 });
  });
});
