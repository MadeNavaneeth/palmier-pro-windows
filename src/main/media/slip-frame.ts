/**
 * Bounded, aspect-preserving source frame output for slip two-up (#301).
 * PAM is uncompressed RGBA with a tiny dimension header; unlike fixed-size
 * rawvideo it can describe the source's actual display aspect after FFmpeg
 * autorotation and sample-aspect-ratio correction. No temporary image files.
 */

import { MAX_SLIP_SOURCE_SIDE } from '../../shared/media/slip-preview-ipc';

export const MAX_SLIP_FRAME_SIDE = MAX_SLIP_SOURCE_SIDE;
export const MAX_SLIP_PAM_HEADER = 256;
export const MAX_SLIP_PAM_BYTES = MAX_SLIP_FRAME_SIDE * MAX_SLIP_FRAME_SIDE * 4 + MAX_SLIP_PAM_HEADER;

export interface SlipFramePixels {
  width: number;
  height: number;
  data: Buffer;
}

/**
 * Only call with an already-authorized local video asset path. The slip IPC
 * resolver, not this argument builder, owns path and source-window validation.
 * Limit input protocols and demuxers to the editor's supported video containers.
 */
export function decodeSlipFrameArgs(assetPath: string, sourceSeconds: number): string[] {
  const side = MAX_SLIP_FRAME_SIDE;
  // dar includes SAR; autorotation runs before this filter. Express the sizing
  // in terms of DAR because older FFmpeg builds predate scale's reset_sar.
  const filter = `scale=w='if(gte(dar,1),${side},max(1,round(${side}*dar)))':h='if(gte(dar,1),max(1,round(${side}/dar)),${side})':flags=bicubic,setsar=1,format=rgba`;
  return [
    '-nostdin', '-loglevel', 'error',
    '-ss', sourceSeconds.toFixed(4),
    '-protocol_whitelist', 'file,pipe',
    '-format_whitelist', 'mov,matroska,webm,avi,asf',
    '-i', assetPath,
    '-map', '0:v:0', '-frames:v', '1', '-an',
    '-vf', filter, '-f', 'image2pipe', '-c:v', 'pam', '-pix_fmt', 'rgba', 'pipe:1',
  ];
}

/**
 * Parse exactly the known FFmpeg P7/RGB_ALPHA header, with both dimensions
 * and total bytes capped. The returned view shares the pipe buffer; no RGBA
 * copy and no trust in an unbounded/nonnumeric image descriptor.
 */
export function parseSlipPam(buffer: Buffer): SlipFramePixels | null {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_SLIP_PAM_BYTES) return null;
  const marker = 'ENDHDR\n';
  const markerAt = buffer.subarray(0, MAX_SLIP_PAM_HEADER).indexOf(marker);
  if (markerAt < 0) return null;
  const dataOffset = markerAt + marker.length;
  // latin1 preserves non-ASCII bytes instead of masking their high bit.
  const header = buffer.toString('latin1', 0, dataOffset);
  const match = /^P7\nWIDTH ([1-9]\d{0,2})\nHEIGHT ([1-9]\d{0,2})\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n$/.exec(header);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width > MAX_SLIP_FRAME_SIDE || height > MAX_SLIP_FRAME_SIDE
    || buffer.length - dataOffset !== width * height * 4) return null;
  return { width, height, data: buffer.subarray(dataOffset) };
}
