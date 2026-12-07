/**
 * One-pass selection resolution.
 *
 * The invariants that matter: one memoized scan serves every consumer of the
 * same (clips, ids) pair, the Inspector's region is stable when an unrelated
 * clip changes, and a live marquee drag defers the panel to the pre-drag
 * selection until the band ends.
 */

import { describe, it, expect } from 'vitest';
import type { Clip, Timeline } from '../../shared/types/project';
import {
  deferredSelectionIds,
  primarySelectedClip,
  resolveSelectedClips,
  selectedRegion,
} from './selection';

function clip(id: string, overrides: Partial<Clip> = {}): Clip {
  return {
    id,
    trackId: 'v1',
    type: 'video',
    assetId: 'a1',
    startFrame: 0,
    durationFrames: 100,
    inPoint: 0,
    outPoint: 100,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 960,
    anchorY: 540,
    volume: 1,
    muted: false,
    ...overrides,
  };
}

function regionState(clips: readonly Clip[], selected: Set<string>, anchor: Set<string> | null = null) {
  const timeline: Timeline = { tracks: [], clips: [...clips], playheadFrame: 0 };
  return {
    selectedClipIds: selected as ReadonlySet<string>,
    marqueeAnchorIds: anchor as ReadonlySet<string> | null,
    getScopeTimeline: () => timeline,
  };
}

describe('resolveSelectedClips', () => {
  const clips = [clip('a'), clip('b'), clip('c')];
  const ids = new Set(['c', 'a']);

  it('returns the selected clips in timeline order, ignoring unknown ids', () => {
    const resolved = resolveSelectedClips(clips, new Set(['c', 'a', 'missing']));
    expect(resolved.map((item) => item.id)).toEqual(['a', 'c']);
  });

  it('shares one resolution across consumers with the same inputs', () => {
    const first = resolveSelectedClips(clips, ids);
    const second = resolveSelectedClips(clips, ids);
    expect(second).toBe(first); // same array reference: the pass ran once
  });

  it('re-resolves when the selection set changes', () => {
    const first = resolveSelectedClips(clips, ids);
    const second = resolveSelectedClips(clips, new Set(['b']));
    expect(second).not.toBe(first);
    expect(second.map((item) => item.id)).toEqual(['b']);
  });

  it('returns an empty result without scanning for an empty selection', () => {
    expect(resolveSelectedClips(clips, new Set())).toEqual([]);
  });

  it('stays cheap when one selection is resolved many times (#372)', () => {
    const CLIPS = 20000;
    const RESOLUTIONS = 5000;
    const many = Array.from({ length: CLIPS }, (_, index) => clip(`c${index}`));
    const selected = new Set(Array.from({ length: 10 }, (_, index) => `c${index * 100}`));

    const started = performance.now();
    let seen = 0;
    for (let index = 0; index < RESOLUTIONS; index += 1) {
      seen += resolveSelectedClips(many, selected).length;
    }
    const elapsedMs = performance.now() - started;

    // Sanity: every resolution actually found the selection.
    expect(seen).toBe(10 * RESOLUTIONS);
    // One scan plus cache hits must stay trivially cheap; an unmemoized
    // resolver would repeat the 20k-clip scan 5000 times.
    expect(elapsedMs).toBeLessThan(250);
  });
});

describe('primarySelectedClip', () => {
  it('returns the only selected clip', () => {
    const only = clip('a');
    expect(primarySelectedClip([only])).toBe(only);
  });

  it('returns the visual half of one linked A/V pair', () => {
    const video = clip('v', { linkGroupId: 'g1' });
    const audio = clip('a', { type: 'audio', linkGroupId: 'g1' });
    expect(primarySelectedClip([audio, video])).toBe(video);
  });

  it('returns null for an empty or mixed-group selection', () => {
    expect(primarySelectedClip([])).toBeNull();
    expect(primarySelectedClip([clip('a'), clip('b')])).toBeNull();
    expect(
      primarySelectedClip([clip('a', { linkGroupId: 'g1' }), clip('b', { linkGroupId: 'g2' })]),
    ).toBeNull();
  });
});

describe('Inspector selection region', () => {
  const a = clip('a');
  const b = clip('b');
  const c = clip('c');
  const selectedA = new Set(['a']);

  it('is shallow-stable when an unrelated clip changes', () => {
    const before = selectedRegion(regionState([a, b, c], selectedA));
    const bEdited = clip('b', { opacity: 0.5 });
    const after = selectedRegion(regionState([a, bEdited, c], selectedA));

    // A new project array means a fresh resolution, but the selected clip
    // objects are untouched, so shallow comparison keeps the panel.
    expect(after).not.toBe(before);
    expect(after).toHaveLength(before.length);
    expect(after[0]).toBe(before[0]);
  });

  it('changes when the selected clip itself changes', () => {
    const before = selectedRegion(regionState([a, b, c], selectedA));
    const aEdited = clip('a', { opacity: 0.25 });
    const after = selectedRegion(regionState([aEdited, b, c], selectedA));
    expect(after[0]).toBe(aEdited);
    expect(after[0]).not.toBe(before[0]);
  });

  it('follows the pre-drag selection while a marquee is live', () => {
    const anchor = new Set(['a']);
    const dragging = regionState([a, b, c], new Set(['a', 'b']), anchor);
    expect(deferredSelectionIds(dragging)).toBe(anchor);
    expect(selectedRegion(dragging).map((item) => item.id)).toEqual(['a']);

    // Each band move publishes a new live set; the anchor is unchanged, so the
    // region is the same memoized array and the panel does not re-render.
    const regionBefore = selectedRegion(dragging);
    dragging.selectedClipIds = new Set(['a', 'b', 'c']);
    expect(selectedRegion(dragging)).toBe(regionBefore);

    // Band end drops the anchor and the panel syncs to the final selection.
    dragging.marqueeAnchorIds = null;
    expect(deferredSelectionIds(dragging)).toBe(dragging.selectedClipIds);
    expect(selectedRegion(dragging).map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });
});
