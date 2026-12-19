/**
 * Caption-group selection expansion (upstream captionGroupTextClipIds in
 * EditorViewModel+Captions.swift).
 *
 * A caption group is one generation or import batch sharing
 * Clip.captionGroupId. Upstream expands a selection to every text clip of
 * each selected clip's group so a group edit (text animation, highlight)
 * reaches the whole batch, while ids that belong to no group pass through
 * unchanged. In this port a caption is a title clip, so text means
 * `type === 'title'` (upstream `mediaType == .text`).
 *
 * Pure rules only: callers own what they write to the returned ids.
 */

import type { Clip } from '../types/project';

/** Title clips are this port's text clips (upstream mediaType == .text). */
function isTextClip(clip: Clip): boolean {
  return clip.type === 'title';
}

/**
 * Text clip ids in one caption group, in the given clip order (upstream
 * captionGroupTextClipIds(groupId:)). Empty when the group has no text.
 */
export function captionGroupTextClipIds(clips: readonly Clip[], groupId: string): string[] {
  return clips
    .filter((clip) => clip.captionGroupId === groupId && isTextClip(clip))
    .map((clip) => clip.id);
}

/**
 * One clip's group: every text clip id in its caption group, or just its
 * own id when it carries no group or the group has no text clips (upstream
 * captionGroupTextClipIds(for:)).
 */
export function captionGroupTargets(clips: readonly Clip[], clipId: string): string[] {
  const groupId = clips.find((clip) => clip.id === clipId)?.captionGroupId;
  if (groupId === undefined || groupId === '') return [clipId];
  const ids = captionGroupTextClipIds(clips, groupId);
  return ids.length === 0 ? [clipId] : ids;
}

/**
 * For each requested id, every text clip id in its caption group, in clip
 * order; ids outside any group keep their own id (upstream
 * captionGroupTextClipIds(expanding:), O(clips) rather than
 * O(selection x clips)). A requested non-text clip of a group that has
 * text clips is dropped, because the group's text clips already stand for
 * it. Ids not present in `clips` are appended in request order.
 */
export function expandCaptionGroupTextClipIds(
  clips: readonly Clip[],
  clipIds: readonly string[],
): string[] {
  const requested = new Set(clipIds);
  const groupByRequestedId = new Map<string, string>();
  for (const clip of clips) {
    // The stored-field sanitizer never keeps an empty group id, and
    // captionGroupTargets reads '' as ungrouped, so it is not a group here.
    if (requested.has(clip.id) && clip.captionGroupId !== undefined && clip.captionGroupId !== '') {
      groupByRequestedId.set(clip.id, clip.captionGroupId);
    }
  }
  const groups = new Set(groupByRequestedId.values());

  const seen = new Set<string>();
  const result: string[] = [];
  const groupsWithText = new Set<string>();
  for (const clip of clips) {
    let included: boolean;
    if (clip.captionGroupId !== undefined && groups.has(clip.captionGroupId)) {
      included = isTextClip(clip);
      if (included) groupsWithText.add(clip.captionGroupId);
    } else {
      included = requested.has(clip.id);
    }
    if (included && !seen.has(clip.id)) {
      seen.add(clip.id);
      result.push(clip.id);
    }
  }

  for (const id of clipIds) {
    if (seen.has(id)) continue;
    const group = groupByRequestedId.get(id);
    if (group !== undefined && groupsWithText.has(group)) continue;
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}
