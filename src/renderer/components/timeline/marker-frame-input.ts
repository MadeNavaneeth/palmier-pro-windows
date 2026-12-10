/**
 * Parse a marker editor time field: plain frames (`250`) or SMPTE timecode
 * (`HH:MM:SS:FF`). Returns null when the text is unusable, so the editor can
 * refuse it with a message instead of writing frame 0.
 *
 * Plain frames exist because a four-part timecode is a clumsy way to type a
 * small nudge; the timecode form matches the ruler labels. Range checks
 * mirror SMPTE: minutes and seconds below 60, frames below the project rate.
 */

/**
 * Parse a marker duration field: seconds (`1.5`), a timecode
 * (`HH:MM:SS:FF`), or an empty field / `-` for a point marker (0 frames).
 * This matches upstream's Index duration field, which shows seconds and a
 * dash for point markers. Returns null for anything unusable.
 */
export function parseMarkerDurationInput(text: string, fps: number): number | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed === '-') return 0;
  if (trimmed.includes(':')) return parseMarkerFrameInput(trimmed, fps);
  if (fps <= 0) return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const frames = Math.round(seconds * fps);
  return Number.isSafeInteger(frames) ? frames : null;
}

export function parseMarkerFrameInput(text: string, fps: number): number | null {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) {
    const frames = Number(trimmed);
    return Number.isSafeInteger(frames) ? frames : null;
  }
  const parts = trimmed.split(':');
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part))) return null;
  const [hours, minutes, seconds, frames] = parts.map(Number);
  if (minutes >= 60 || seconds >= 60) return null;
  if (fps <= 0 || frames >= Math.max(1, Math.round(fps))) return null;
  return (hours * 3600 + minutes * 60 + seconds) * Math.round(fps) + frames;
}
