/**
 * Captions audio-track picker helpers (upstream PR #429). The repository has
 * no DOM test setup, so the option labels, the narrowed track list, the
 * option -> trackIndex mapping and the pre-transcribe revalidation are pinned
 * as pure functions; the rendered markup is covered separately in
 * MediaBin.captions-track.test.ts.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUDIO_TRACK_VALUE,
  audioTrackSelectOptions,
  formatAudioTrackLabel,
  narrowAudioTracks,
  selectedAudioTrackIndex,
  trackSelectionStillValid,
} from './audio-track-picker';

describe('narrowAudioTracks', () => {
  it('keeps valid tracks, their display fields and their identity', () => {
    expect(narrowAudioTracks([
      { trackIndex: 0, streamIndex: 1, streamId: '0x1', codec: 'aac', channels: 2, language: 'en', title: 'Dialogue' },
      { trackIndex: 1, streamIndex: 3, codec: 'ac3', channels: 6, language: 'de' },
    ])).toEqual([
      { trackIndex: 0, streamIndex: 1, streamId: '0x1', codec: 'aac', channels: 2, language: 'en' },
      { trackIndex: 1, streamIndex: 3, codec: 'ac3', channels: 6, language: 'de' },
    ]);
  });

  it('drops malformed entries instead of rendering broken options', () => {
    expect(narrowAudioTracks([
      null,
      42,
      {},
      { trackIndex: -1, streamIndex: 0 },
      { trackIndex: 0.5, streamIndex: 0 },
      { trackIndex: '1', streamIndex: 0 },
      // No absolute stream index: no identity to revalidate later.
      { trackIndex: 1 },
      { trackIndex: 1, streamIndex: -2 },
      { trackIndex: 2, streamIndex: 4 },
    ])).toEqual([{ trackIndex: 2, streamIndex: 4 }]);
  });

  it('ignores non-array payloads', () => {
    expect(narrowAudioTracks(undefined)).toEqual([]);
    expect(narrowAudioTracks(null)).toEqual([]);
    expect(narrowAudioTracks({ tracks: [] })).toEqual([]);
  });
});

describe('formatAudioTrackLabel', () => {
  it('reads as track position plus the details the probe knows', () => {
    expect(formatAudioTrackLabel({ trackIndex: 0, streamIndex: 1, codec: 'aac', channels: 2, language: 'en' }))
      .toBe('Track 0 - aac, 2 ch, en');
  });

  it('leaves out details the probe did not report', () => {
    expect(formatAudioTrackLabel({ trackIndex: 1, streamIndex: 3, codec: 'ac3' })).toBe('Track 1 - ac3');
    expect(formatAudioTrackLabel({ trackIndex: 2, streamIndex: 4 })).toBe('Track 2');
  });
});

describe('audioTrackSelectOptions', () => {
  it('puts Default first so the omission stays the default choice', () => {
    expect(audioTrackSelectOptions([
      { trackIndex: 0, streamIndex: 1, codec: 'aac', channels: 2, language: 'en' },
      { trackIndex: 1, streamIndex: 3, codec: 'ac3', channels: 6 },
    ])).toEqual([
      { value: DEFAULT_AUDIO_TRACK_VALUE, label: 'Default' },
      { value: '0', label: 'Track 0 - aac, 2 ch, en' },
      { value: '1', label: 'Track 1 - ac3, 6 ch' },
    ]);
  });

  it('is just Default when the file has no audio at all', () => {
    expect(audioTrackSelectOptions([])).toEqual([{ value: '', label: 'Default' }]);
  });
});

describe('selectedAudioTrackIndex', () => {
  it('maps Default to omission, not to stream 0', () => {
    expect(selectedAudioTrackIndex(DEFAULT_AUDIO_TRACK_VALUE)).toBeUndefined();
  });

  it('maps an explicit option to its positional index', () => {
    expect(selectedAudioTrackIndex('0')).toBe(0);
    expect(selectedAudioTrackIndex('3')).toBe(3);
  });

  it('treats a malformed value as Default rather than sending NaN', () => {
    expect(selectedAudioTrackIndex('two')).toBeUndefined();
    expect(selectedAudioTrackIndex('-1')).toBeUndefined();
    expect(selectedAudioTrackIndex('1.5')).toBeUndefined();
    // Number(' ') is 0: whitespace must not silently select stream 0.
    expect(selectedAudioTrackIndex(' ')).toBeUndefined();
  });
});

describe('trackSelectionStillValid', () => {
  const previous = [
    { trackIndex: 0, streamIndex: 1, streamId: '0x1', language: 'en' },
    { trackIndex: 1, streamIndex: 3, streamId: '0x3', language: 'fr' },
  ];

  it('accepts the same stream at the same position', () => {
    expect(trackSelectionStillValid(previous, previous, 1)).toBe(true);
    // Metadata can be rewritten without changing which stream it is.
    expect(trackSelectionStillValid(
      previous,
      [{ trackIndex: 0, streamIndex: 1, streamId: '0x1' }, { trackIndex: 1, streamIndex: 3, streamId: '0x3', language: 'de' }],
      1,
    )).toBe(true);
  });

  it('rejects a selection whose position now names a different stream', () => {
    // Same-path remux: position 1 is now English on another stream.
    const remuxed = [
      { trackIndex: 0, streamIndex: 1, streamId: '0x1', language: 'en' },
      { trackIndex: 1, streamIndex: 4, streamId: '0x4', language: 'en' },
    ];
    expect(trackSelectionStillValid(previous, remuxed, 1)).toBe(false);
  });

  it('falls back to the absolute stream index when the container has no id', () => {
    const noIds = [{ trackIndex: 0, streamIndex: 2 }, { trackIndex: 1, streamIndex: 5 }];
    expect(trackSelectionStillValid(noIds, [{ trackIndex: 0, streamIndex: 2 }, { trackIndex: 1, streamIndex: 5 }], 1)).toBe(true);
    expect(trackSelectionStillValid(noIds, [{ trackIndex: 0, streamIndex: 2 }, { trackIndex: 1, streamIndex: 6 }], 1)).toBe(false);
  });

  it('prefers the container id over a shifted absolute index', () => {
    // An inserted subtitle stream shifts indices but not the audio identity.
    const shifted = [
      { trackIndex: 0, streamIndex: 2, streamId: '0x1' },
      { trackIndex: 1, streamIndex: 4, streamId: '0x3' },
    ];
    expect(trackSelectionStillValid(previous, shifted, 1)).toBe(true);
  });

  it('rejects an out-of-range or missing position on either side', () => {
    expect(trackSelectionStillValid(previous, previous, 2)).toBe(false);
    expect(trackSelectionStillValid([], previous, 1)).toBe(false);
    expect(trackSelectionStillValid(previous, [], 1)).toBe(false);
  });
});
