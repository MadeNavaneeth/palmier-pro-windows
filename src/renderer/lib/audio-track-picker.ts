/**
 * Captions audio-track picker display and request mapping (upstream PR #429).
 *
 * The Captions tab transcribes one library asset through media:transcribe,
 * which accepts an optional positional trackIndex among the file's embedded
 * audio streams. This module owns the two pure halves the panel needs: the
 * narrowed track list it renders, and the option value -> trackIndex mapping
 * it sends. An empty value means "Default" - trackIndex is omitted and each
 * backend keeps its own default stream selection, which is not necessarily
 * stream 0 (local ffmpeg may pick the most-channels stream; a cloud endpoint
 * defines its own default).
 */

/** One embedded audio stream, narrowed from the main process's probe. */
export interface AudioTrackChoice {
  /** 0-based position among the file's audio streams. */
  trackIndex: number;
  /** Absolute ffprobe stream index - identity when the container has no id. */
  streamIndex: number;
  /** Container stream id (e.g. "0x2"), the stable identity when present. */
  streamId?: string;
  codec?: string;
  channels?: number;
  language?: string;
}

/** The "Default" option value: omit trackIndex from the request. */
export const DEFAULT_AUDIO_TRACK_VALUE = '';

/**
 * Narrow the IPC's tracks array on read, like every other UI payload: a
 * malformed entry is dropped rather than rendered as a broken option.
 */
export function narrowAudioTracks(value: unknown): AudioTrackChoice[] {
  if (!Array.isArray(value)) return [];
  const tracks: AudioTrackChoice[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const index = entry.trackIndex;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) continue;
    // Without an absolute stream index there is no identity to revalidate a
    // later selection against, so the entry is dropped rather than shown.
    const streamIndex = entry.streamIndex;
    if (typeof streamIndex !== 'number' || !Number.isInteger(streamIndex) || streamIndex < 0) continue;
    tracks.push({
      trackIndex: index,
      streamIndex,
      ...(typeof entry.streamId === 'string' && entry.streamId ? { streamId: entry.streamId } : {}),
      ...(typeof entry.codec === 'string' && entry.codec ? { codec: entry.codec } : {}),
      ...(typeof entry.channels === 'number' && Number.isFinite(entry.channels) && entry.channels > 0
        ? { channels: entry.channels }
        : {}),
      ...(typeof entry.language === 'string' && entry.language ? { language: entry.language } : {}),
    });
  }
  return tracks;
}

/** "Track 0 - aac, 2 ch, en"; missing details are simply left out. */
export function formatAudioTrackLabel(track: AudioTrackChoice): string {
  const details = [
    track.codec,
    track.channels ? `${track.channels} ch` : undefined,
    track.language,
  ].filter((part): part is string => Boolean(part));
  return details.length > 0
    ? `Track ${track.trackIndex} - ${details.join(', ')}`
    : `Track ${track.trackIndex}`;
}

/** Select options with "Default" first, then one row per embedded stream. */
export function audioTrackSelectOptions(
  tracks: readonly AudioTrackChoice[],
): Array<{ value: string; label: string }> {
  return [
    { value: DEFAULT_AUDIO_TRACK_VALUE, label: 'Default' },
    ...tracks.map((track) => ({
      value: String(track.trackIndex),
      label: formatAudioTrackLabel(track),
    })),
  ];
}

/** Stable identity of one enumerated stream within its file. */
function audioTrackIdentity(track: AudioTrackChoice): string {
  return track.streamId ?? `stream-${track.streamIndex}`;
}

/**
 * Whether a picker selection still names the stream the user chose.
 *
 * The path is not a version: a file can be remuxed in place, so the effect
 * that keys on the path does not refresh and position 1 can become another
 * stream. Main re-enumerates and accepts whatever position it finds, so the
 * renderer compares the stable identity at the selected position against a
 * fresh enumeration before transcribing. A missing position on either side
 * is stale by definition.
 */
export function trackSelectionStillValid(
  previous: readonly AudioTrackChoice[],
  fresh: readonly AudioTrackChoice[],
  trackIndex: number,
): boolean {
  const before = previous.find((track) => track.trackIndex === trackIndex);
  const after = fresh.find((track) => track.trackIndex === trackIndex);
  if (!before || !after) return false;
  return audioTrackIdentity(before) === audioTrackIdentity(after);
}

/**
 * Option value -> transcribe argument. "Default" (and any malformed value)
 * maps to undefined, which the caller must omit rather than send as 0.
 */
export function selectedAudioTrackIndex(value: string): number | undefined {
  // Only the decimal forms the options produce. A regex rather than
  // Number(), which would read ' ' as stream 0.
  if (!/^\d+$/.test(value)) return undefined;
  return Number(value);
}
