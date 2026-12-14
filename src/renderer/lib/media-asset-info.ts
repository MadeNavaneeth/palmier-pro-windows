/**
 * File-info rows and generation provenance for a selected media asset
 * (upstream PR #491, "Redesign selected media inspector").
 *
 * Upstream's asset inspector is a header plus an Info popover holding the
 * file rows below, with the generation Input card under it. The Windows
 * slice keeps the header and the same rows, shown inline in the Inspector
 * panel: this port has no AI-edit asset actions to prioritise over the file
 * rows, and no popover surface in the panel. Only rows the stored probe
 * fields can honestly fill are produced -- a field the model does not carry
 * (upstream's generation prompt, aspect ratio, resolution and reference
 * asset list) is omitted, never invented.
 *
 * Row order and conditions mirror upstream's `fileSection`: Type always;
 * Dimensions for visual assets with both sides probed; FPS when probed
 * above zero; Duration for timed, non-image assets. Codec rows are the
 * Windows model's own probe fields (upstream's popover does not show them).
 */

import type { MediaAsset } from '../../shared/types/project';
import type { MessageKey } from '../../shared/localization/messages';
import { formatDuration } from '../../shared/utils/time';

export interface MediaAssetInfoRow {
  /** Catalog key (the English source string); resolved through t() at render. */
  label: MessageKey;
  value: string;
}

/** Bytes as the panel shows them: `512 B`, `12 KB`, `1.5 MB`, `2.0 GB`. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** `29.97 fps` / `30 fps`: up to three decimals, trailing zeros dropped. */
function formatFps(fps: number): string {
  return `${Number(fps.toFixed(3))} fps`;
}

function mediaTypeLabel(type: MediaAsset['type']): string {
  return type.charAt(0).toUpperCase() + type.slice(1);
}

/** The file-info rows for `asset`, in upstream popover order. */
export function mediaAssetInfoRows(asset: MediaAsset, fps: number): MediaAssetInfoRow[] {
  const rows: MediaAssetInfoRow[] = [{ label: 'Type', value: mediaTypeLabel(asset.type) }];

  if (
    asset.type !== 'audio'
    && typeof asset.width === 'number' && asset.width > 0
    && typeof asset.height === 'number' && asset.height > 0
  ) {
    rows.push({ label: 'Dimensions', value: `${asset.width} \u00d7 ${asset.height}` });
  }

  if (typeof asset.fps === 'number' && Number.isFinite(asset.fps) && asset.fps > 0) {
    rows.push({ label: 'FPS', value: formatFps(asset.fps) });
  }

  if (asset.duration > 0 && asset.type !== 'image' && fps > 0) {
    rows.push({ label: 'Duration', value: formatDuration(asset.duration, fps) });
  }

  if (asset.codec?.trim()) rows.push({ label: 'Video codec', value: asset.codec.trim() });
  if (asset.audioCodec?.trim()) {
    rows.push({ label: 'Audio codec', value: asset.audioCodec.trim() });
  }

  if (typeof asset.fileSize === 'number' && asset.fileSize > 0) {
    rows.push({ label: 'Size', value: formatFileSize(asset.fileSize) });
  }

  rows.push({ label: 'Path', value: asset.path });
  return rows;
}

export interface MediaAssetProvenance {
  /** `provider / model`, the wording the clip Inspector already uses. */
  modelLine: string;
  costCredits?: number;
  /** File name of the reference image, when the run was conditioned on one. */
  referenceName?: string;
  /** Full stored path behind `referenceName`, kept reachable as a tooltip. */
  referencePath?: string;
}

/**
 * Generation provenance the pinned model can honestly show, or null when the
 * asset was imported rather than generated. The Windows model stores the
 * provider, model, cost and one reference image path -- there is no prompt,
 * aspect ratio, resolution, generation duration or reference list to show,
 * so unlike upstream's Input card none of those are presented.
 */
export function mediaAssetProvenance(asset: MediaAsset): MediaAssetProvenance | null {
  if (!asset.generatedBy) return null;
  const { provider, model, costCredits, referenceImagePath } = asset.generatedBy;
  const referencePath = referenceImagePath?.trim() ?? '';
  const referenceName = referencePath ? referencePath.split(/[\\/]/).pop() : '';
  return {
    modelLine: `${provider} / ${model}`,
    ...(typeof costCredits === 'number' && Number.isFinite(costCredits)
      ? { costCredits }
      : {}),
    ...(referenceName ? { referenceName, referencePath } : {}),
  };
}
