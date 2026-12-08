/**
 * Selection resolution shared by the timeline store and the Inspector.
 *
 * `selectedClipIds` is a set of ids; every consumer that needs the clips
 * themselves resolves it against the open timeline. Resolving separately in
 * the store getters, the Inspector and the multi-clip Inspector is one full
 * scan of the timeline per consumer per render, and a marquee drag repeats
 * that render on every mousemove. One memoized pass per (clips, ids) pair
 * makes it O(clips) once and O(1) for every other consumer.
 *
 * The cache is keyed by array and set identity: the editor publishes project
 * state as immutable snapshots and every selection change allocates a new set,
 * so an unchanged pair means an unchanged answer. Callers must not mutate
 * either in place.
 */

import type { Clip, Timeline } from '../../shared/types/project';

const EMPTY_SELECTION: readonly Clip[] = Object.freeze([]);

interface ResolveEntry {
  ids: ReadonlySet<string>;
  clips: readonly Clip[];
}

/**
 * Recent resolutions per clips array, newest first, bounded so a marquee
 * drag's per-move sets cannot accumulate. A handful of slots is enough for the
 * live selection and the marquee-anchored one to coexist.
 */
const resolveCache = new WeakMap<readonly Clip[], ResolveEntry[]>();
const MAX_CACHED_SELECTIONS = 4;

/** Selected clips in timeline order, resolved in one pass and memoized. */
export function resolveSelectedClips(
  clips: readonly Clip[],
  selectedIds: ReadonlySet<string>,
): readonly Clip[] {
  if (selectedIds.size === 0) return EMPTY_SELECTION;

  let entries = resolveCache.get(clips);
  if (!entries) {
    entries = [];
    resolveCache.set(clips, entries);
  } else {
    const cached = entries.find((entry) => entry.ids === selectedIds);
    if (cached) return cached.clips;
  }

  const resolved: Clip[] = [];
  for (const clip of clips) {
    if (selectedIds.has(clip.id)) resolved.push(clip);
  }
  entries.unshift({ ids: selectedIds, clips: resolved });
  if (entries.length > MAX_CACHED_SELECTIONS) entries.pop();
  return resolved;
}

/**
 * The clip the single-clip Inspector edits: the one selected clip, or the
 * visual half of a single linked A/V pair. Null for an empty selection, and
 * for a multi-clip selection that is not exactly one link group.
 */
export function primarySelectedClip(selected: readonly Clip[]): Clip | null {
  if (selected.length === 1) return selected[0];
  if (selected.length === 0) return null;

  const linkGroupId = selected[0].linkGroupId;
  if (!linkGroupId || selected.some((clip) => clip.linkGroupId !== linkGroupId)) return null;
  return selected.find((clip) => clip.type !== 'audio') || selected[0];
}

/** The selection-derived state the Inspector reads. */
export interface SelectionRegionState {
  selectedClipIds: ReadonlySet<string>;
  /**
   * Selection held while a marquee drag is live (the pre-drag set), or null.
   * The drag keeps publishing to `selectedClipIds` so the timeline overlay
   * stays live; the Inspector follows this instead, so the panel syncs once at
   * drag end rather than on every mousemove.
   */
  marqueeAnchorIds: ReadonlySet<string> | null;
  getScopeTimeline: () => Timeline;
}

/** The ids the Inspector should display right now. */
export function deferredSelectionIds(
  state: Pick<SelectionRegionState, 'selectedClipIds' | 'marqueeAnchorIds'>,
): ReadonlySet<string> {
  return state.marqueeAnchorIds ?? state.selectedClipIds;
}

/**
 * The Inspector's selected region. Subscribed with shallow comparison, so
 * editing an unrelated clip (which leaves these clip objects untouched) does
 * not invalidate the panel.
 */
export function selectedRegion(state: SelectionRegionState): readonly Clip[] {
  return resolveSelectedClips(state.getScopeTimeline().clips, deferredSelectionIds(state));
}
