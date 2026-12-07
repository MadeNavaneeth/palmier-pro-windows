/**
 * The ffprobe JSON boundary in probe.ts: parseFfprobeOutput keeps only the
 * fields probeMedia consumes, with ffprobe's own optionality.
 */
import { describe, it, expect } from 'vitest';
import { parseFfprobeOutput } from './probe';

describe('parseFfprobeOutput', () => {
  it('keeps the stream and format fields probeMedia reads', () => {
    const data = parseFfprobeOutput({
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1920,
          height: 1080,
          r_frame_rate: '30000/1001',
          tags: { timecode: '01:00:00:00' },
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          sample_rate: '48000',
          channels: 2,
          tags: { language: 'en' },
        },
      ],
      format: { duration: '12.345000', tags: { timecode: '01:00:00:00' } },
    });
    expect(data.streams?.[0]).toEqual({
      codec_type: 'video',
      codec_name: 'h264',
      width: 1920,
      height: 1080,
      r_frame_rate: '30000/1001',
      sample_rate: undefined,
      channels: undefined,
      tags: { timecode: '01:00:00:00' },
    });
    expect(data.streams?.[1]).toEqual({
      codec_type: 'audio',
      codec_name: 'aac',
      width: undefined,
      height: undefined,
      r_frame_rate: undefined,
      sample_rate: '48000',
      channels: 2,
      tags: { language: 'en' },
    });
    expect(data.format).toEqual({ duration: '12.345000', tags: { timecode: '01:00:00:00' } });
  });

  it('reads misshapen sections as absent', () => {
    expect(parseFfprobeOutput(null)).toEqual({});
    expect(parseFfprobeOutput('not json')).toEqual({});
    expect(parseFfprobeOutput({ streams: 'nope', format: 42 })).toEqual({
      streams: undefined,
      format: undefined,
    });
  });

  it('drops fields of the wrong type instead of trusting the boundary', () => {
    const data = parseFfprobeOutput({
      streams: [{ codec_type: 'video', width: '1920', channels: '2', tags: { timecode: 5, title: 'ok' } }],
      format: { duration: 12.5, tags: { timecode: false } },
    });
    expect(data.streams?.[0]).toEqual({
      codec_type: 'video',
      codec_name: undefined,
      width: undefined,
      height: undefined,
      r_frame_rate: undefined,
      sample_rate: undefined,
      channels: undefined,
      tags: { title: 'ok' },
    });
    expect(data.format).toEqual({ duration: undefined, tags: {} });
  });
});
