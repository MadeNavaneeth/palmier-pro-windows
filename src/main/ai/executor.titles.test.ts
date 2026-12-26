/**
 * Regression coverage for the add_texts and set_title_text agent tools
 * (R3): multi-entry placement, style overrides, refusal messages, and
 * text-only edits that never touch timing.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { ToolExecutor } from './executor';
import { parseToolArguments } from './openai-compatible';
import { EditorController } from '../../shared/editor/controller';
import { DEFAULT_TITLE_STYLE } from '../../shared/editor/title';
import type { GenerationProvider } from '../../main/generation/types';
import { setGenerationProviders } from '../../main/generation/manager';
import {
  assetDurationSeconds,
  isSourceSeekable,
  sourceSecondsForTimelineFrame,
} from '../../shared/media/source-time';

// Real ffprobe calls are subprocess-bound; keep their timeout explicit so a
// loaded parallel run does not inherit the 5 s default used by fast unit tests.
const REAL_PROCESS_TIMEOUT_MS = 30_000;

function executorWithTracks() {
  const editor = new EditorController();
  return { editor, executor: new ToolExecutor(editor) };
}

describe('add_texts tool (R3)', () => {
  it('adds multiple titles and reports their ids', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [
        { trackId: 'v1', startFrame: 0, durationFrames: 60, text: 'Opening title' },
        { trackId: 'v1', startFrame: 120, durationFrames: 90, text: 'Closing card' },
      ],
    });
    expect(result.success).toBe(true);
    const added = (result.data as { added: Array<{ text: string }> }).added;
    expect(added).toHaveLength(2);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(2);
  });

  it('applies fontSize/color via follow-up property edit', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30,
        text: 'Styled', fontSize: 72, color: '#ffcc00',
      }],
    });
    const clip = editor.getClips()[0];
    expect(clip.titleColor).toBe('#ffcc00');
    // titleSizeRatio = 72 / project height (1080)
    expect(clip.titleSizeRatio).toBeCloseTo(72 / 1080, 4);
  });

  it('reports partial success with per-entry errors', async () => {
    const { executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [
        { trackId: 'ghost-track', startFrame: 0, durationFrames: 30, text: 'Bad' },
        { trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Good' },
      ],
    });
    expect(result.success).toBe(true);
    const data = result.data as { added: unknown[]; errors: string[] };
    expect(data.added).toHaveLength(1);
    expect(data.errors[0]).toMatch(/ghost-track/);
  });

  it('fails when every entry is invalid', async () => {
    const { executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{ trackId: 'nope', startFrame: 0, durationFrames: 30, text: 'X' }],
    });
    expect(result.success).toBe(false);
  });
});

describe('title alignment anchors (#509/#507)', () => {
  // Default project is 1920x1080 and title boxes start full-canvas
  // (0, 0, 1920, 1080), so centre-aligned anchor (0.5, 0.5).
  async function timelineTitle(executor: ToolExecutor, clipId: string) {
    const result = await executor.execute('get_timeline', {});
    expect(result.success).toBe(true);
    const clips = (result.data as { clips: Array<Record<string, unknown>> }).clips;
    return clips.find((c) => c.id === clipId)!;
  }

  it('add_texts x/y position the aligned anchor and round-trip via get_timeline', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Anchored',
        align: 'left', x: 0.25, y: 0.75,
      }],
    });
    expect(result.success).toBe(true);
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    // Left anchor: box starts at x = 0.25 * 1920; y centres the box on 0.75 * 1080.
    expect(clip.x).toBeCloseTo(480);
    expect(clip.y).toBeCloseTo(810 - 540);

    const readback = await timelineTitle(executor, clip.id);
    expect(readback.anchorX).toBeCloseTo(0.25);
    expect(readback.anchorY).toBeCloseTo(0.75);
    // The raw pixel box is still reported alongside the anchor.
    expect(readback.x).toBeCloseTo(480);
  });

  it('add_texts centre/right anchors convert through the box centre/edge', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [
        { trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Centred', x: 0.25, y: 0.5 },
        { trackId: 'v1', startFrame: 60, durationFrames: 30, text: 'Right', align: 'right', x: 0.8, y: 0.5 },
      ],
    });
    const [centred, right] = editor.getClips().filter((c) => c.type === 'title');
    expect(centred.x).toBeCloseTo(480 - 960); // centre at 480
    expect(right.x + right.width).toBeCloseTo(0.8 * 1920); // right edge at 1536
    expect((await timelineTitle(executor, centred.id)).anchorX).toBeCloseTo(0.25);
    expect((await timelineTitle(executor, right.id)).anchorX).toBeCloseTo(0.8);
  });

  it('add_texts with only y defaults x to the centred 0.5 anchor', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{ trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Half', y: 0.25 }],
    });
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    expect(clip.x).toBeCloseTo(0); // full-canvas box already centred at 0.5
    expect(clip.y).toBeCloseTo(270 - 540);
    expect((await timelineTitle(executor, clip.id)).anchorX).toBeCloseTo(0.5);
  });

  it('set_title_text align preserves the anchor; text changes keep it too', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Movable', startFrame: 0, durationFrames: 30 });
    // Centre anchor at 0.25: box centre lands at 480.
    expect((await executor.execute('set_title_text', { clipId: id, x: 0.25 })).success).toBe(true);
    expect(editor.getClips().find((c) => c.id === id)!.x).toBeCloseTo(480 - 960);

    // Align change without x: the anchor point stays at 0.25.
    expect((await executor.execute('set_title_text', { clipId: id, align: 'left' })).success).toBe(true);
    const left = editor.getClips().find((c) => c.id === id)!;
    expect(left.titleAlign).toBe('left');
    expect(left.x).toBeCloseTo(480);

    // Content change (auto-fit at render) does not drift the anchor.
    expect((await executor.execute('set_title_text', { clipId: id, text: 'A much longer title now' })).success).toBe(true);
    const after = editor.getClips().find((c) => c.id === id)!;
    expect(after.x).toBeCloseTo(480);
    expect((await timelineTitle(executor, id)).anchorX).toBeCloseTo(0.25);
  });

  it('groups creation and anchor styling into one undo step per entry', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'One undo',
        align: 'left', x: 0.25,
      }],
    });
    expect(result.success).toBe(true);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(1);
    // A single undo removes the whole entry (creation + position), not
    // just the position with the title left behind.
    expect(editor.undo()).toBe(true);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(0);
    expect(editor.undo()).toBe(false);
  });

  it('rejects unknown fields at the add_texts root before creating anything', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Valid entry',
      }],
      width: 123,
    });
    expect(result.success).toBe(false);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(0);
  });

  it('rejects legacy width/height fields before any mutation (#507)', async () => {
    const { editor, executor } = executorWithTracks();
    const add = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Bad box', width: 0.5,
      }],
    });
    expect(add.success).toBe(false);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(0);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Keep me', startFrame: 0, durationFrames: 30 });
    const before = { ...editor.getClips().find((c) => c.id === id)! };
    const update = await executor.execute('set_title_text', { clipId: id, height: 0.5 });
    expect(update.success).toBe(false);
    expect(editor.getClips().find((c) => c.id === id)).toMatchObject(before);
  });
});

describe('set_title_text tool (R3)', () => {
  it('updates text without touching timing', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Before', startFrame: 50, durationFrames: 40 });
    const before = editor.getClips()[0];

    const result = await executor.execute('set_title_text', { clipId: id, text: 'After' });
    expect(result.success).toBe(true);

    const clip = editor.getClips().find((c) => c.id === id)!;
    expect(clip.text).toBe('After');
    expect(clip.startFrame).toBe(before.startFrame); // timing untouched
    expect(clip.durationFrames).toBe(before.durationFrames);
  });

  it('refuses empty or non-title clips', async () => {
    const { editor, executor } = executorWithTracks();
    editor.addClip({ assetId: 'x', trackId: 'v1', startFrame: 0 });

    expect((await executor.execute('set_title_text', { clipId: editor.getClips()[0].id, text: '' })).success)
      .toBe(false);
    expect((await executor.execute('set_title_text', { clipId: 'ghost', text: 'Hi' })).success)
      .toBe(false);
  });

  it('carries background box styling including padding (#507)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Boxed',
        backgroundColor: '#00000080', backgroundPadding: 24,
      }],
    });
    const added = editor.getClips().find((c) => c.type === 'title')!;
    expect(added.titleBackgroundColor).toBe('#00000080');
    expect(added.titleBackgroundPadding).toBe(24);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Adjust', startFrame: 100, durationFrames: 30 });
    await executor.execute('set_title_text', parseToolArguments(JSON.stringify({
      clipId: id, backgroundColor: null, backgroundPadding: 0,
    })));
    const updated = editor.getClips().find((c) => c.id === id)!;
    expect(updated.titleBackgroundColor).toBeUndefined();
    expect(updated.titleBackgroundPadding).toBe(0);
  });

  it('carries line spacing and font case (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'mixed case',
        lineSpacing: 10, fontCase: 'upper',
      }],
    });
    const added = editor.getClips().find((c) => c.type === 'title')!;
    // Case is a render-time transform: stored text stays as authored.
    expect(added.text).toBe('mixed case');
    expect(added.titleFontCase).toBe('upper');
    expect(added.titleLineSpacing).toBe(10);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Second', startFrame: 100, durationFrames: 30 });
    await executor.execute('set_title_text', { clipId: id, fontCase: 'lower', lineSpacing: 4 });
    const updated = editor.getClips().find((c) => c.id === id)!;
    expect(updated.titleFontCase).toBe('lower');
    expect(updated.titleLineSpacing).toBe(4);
  });

  it('carries tracking and drop shadow, patching shadow color/opacity upstream-style (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Spaced',
        tracking: 12, shadowEnabled: true, shadowColor: '#ff0000', shadowOpacity: 0.8,
        shadowOffsetX: 4, shadowOffsetY: -6, shadowBlur: 18,
      }],
    });
    const added = editor.getClips().find((c) => c.type === 'title')!;
    expect(added.titleTracking).toBe(12);
    expect(added.titleShadowEnabled).toBe(true);
    // Six-digit color preserves the patched opacity (0.8 -> cc), applied last.
    expect(added.titleShadowColor).toBe('#ff0000cc');
    expect(added.titleShadowOffsetX).toBe(4);
    expect(added.titleShadowOffsetY).toBe(-6);
    expect(added.titleShadowBlur).toBe(18);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Second', startFrame: 100, durationFrames: 30 });
    await executor.execute('set_title_text', { clipId: id, shadowEnabled: true, shadowOpacity: 0.25 });
    let updated = editor.getClips().find((c) => c.id === id)!;
    expect(updated.titleShadowColor).toBe('#00000040'); // 0.25 -> alpha 64 = 0x40
    // A later six-digit color keeps that opacity (upstream #330).
    await executor.execute('set_title_text', { clipId: id, shadowColor: '#00ff00' });
    updated = editor.getClips().find((c) => c.id === id)!;
    expect(updated.titleShadowColor).toBe('#00ff0040');
    // Zero tracking and shadowEnabled false clear back to the defaults.
    await executor.execute('set_title_text', { clipId: id, tracking: 8 });
    expect(editor.getClips().find((c) => c.id === id)!.titleTracking).toBe(8);
    await executor.execute('set_title_text', { clipId: id, tracking: 0, shadowEnabled: false });
    updated = editor.getClips().find((c) => c.id === id)!;
    expect(updated.titleTracking).toBeUndefined();
    expect(updated.titleShadowEnabled).toBeUndefined();
    expect(updated.titleShadowColor).toBe('#00ff0040'); // subfields survive disabling
  });

  it('applies a nested style patch on add_texts, mapped onto the flat stored fields (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Nested',
        style: {
          fontName: 'Georgia', fontSize: 72, bold: true, tracking: 12, lineSpacing: 10,
          fontCase: 'uppercase', alignment: 'left', color: '#FC0', blur: 6,
          outline: { enabled: true, width: 3, color: '#000' },
          shadow: {
            enabled: true, color: '#f00', opacity: 0.8,
            offset: { x: 4, y: -6 }, blur: 18,
          },
          background: { enabled: true, color: '#112233', padding: { x: 24, y: 24 } },
        },
      }],
    });
    expect(result.success).toBe(true);
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    expect(clip.titleFontFamily).toBe('Georgia');
    expect(clip.titleSizeRatio).toBeCloseTo(72 / 1080, 4);
    expect(clip.titleBold).toBe(true);
    expect(clip.titleTracking).toBe(12);
    expect(clip.titleLineSpacing).toBe(10);
    // Upstream casing values map onto the Windows flat values.
    expect(clip.titleFontCase).toBe('upper');
    expect(clip.titleAlign).toBe('left');
    // Three-digit hex expands and stores lowercase, like the flat forms.
    expect(clip.titleColor).toBe('#ffcc00');
    expect(clip.titleBlurRadius).toBe(6);
    expect(clip.titleStrokeWidth).toBe(3);
    expect(clip.titleStrokeColor).toBe('#000000');
    expect(clip.titleShadowEnabled).toBe(true);
    // Six-digit shadow color preserves the patched opacity (0.8 -> cc).
    expect(clip.titleShadowColor).toBe('#ff0000cc');
    expect(clip.titleShadowOffsetX).toBe(4);
    expect(clip.titleShadowOffsetY).toBe(-6);
    expect(clip.titleShadowBlur).toBe(18);
    // Six-digit background color preserves the default box alpha (60% -> 99).
    expect(clip.titleBackgroundColor).toBe('#11223399');
    expect(clip.titleBackgroundPadding).toBe(24);
  });

  it('patches an existing title from the nested style, omitted fields keep current values (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Patch me', startFrame: 0, durationFrames: 30 });
    await executor.execute('set_title_text', {
      clipId: id, tracking: 8, shadowEnabled: true, shadowOpacity: 0.25, fontCase: 'upper',
    });
    // Nested shadow color alone: six digits preserve the stored opacity,
    // and tracking 0 clears - the same rules as the flat fields.
    await executor.execute('set_title_text', {
      clipId: id, style: { shadow: { color: '#00ff00' }, tracking: 0, fontCase: 'mixed' },
    });
    const patched = editor.getClips().find((c) => c.id === id)!;
    expect(patched.titleShadowColor).toBe('#00ff0040');
    expect(patched.titleShadowEnabled).toBe(true);
    expect(patched.titleTracking).toBeUndefined();
    expect(patched.titleFontCase).toBe('original');
    // Alignment through the nested patch preserves the anchor point (#509).
    await executor.execute('set_title_text', { clipId: id, x: 0.25 });
    await executor.execute('set_title_text', { clipId: id, style: { alignment: 'left' } });
    const anchored = editor.getClips().find((c) => c.id === id)!;
    expect(anchored.titleAlign).toBe('left');
    expect(anchored.x).toBeCloseTo(480);
  });

  it('lets nested style values win over flat fields on conflict (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Conflict',
        color: '#111111', tracking: 5,
        style: { color: '#222222', tracking: 9 },
      }],
    });
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    expect(clip.titleColor).toBe('#222222');
    expect(clip.titleTracking).toBe(9);
  });

  it('converts nested background and outline enabled flags onto flat presence (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Box and stroke', startFrame: 0, durationFrames: 30 });
    // Enabled alone stamps the upstream default box (black at 60%).
    await executor.execute('set_title_text', { clipId: id, style: { background: { enabled: true } } });
    expect(editor.getClips().find((c) => c.id === id)!.titleBackgroundColor).toBe('#00000099');
    // Opacity wins over the color alpha, as upstream.
    await executor.execute('set_title_text', {
      clipId: id, style: { background: { color: '#ff0000', opacity: 0.5 } },
    });
    expect(editor.getClips().find((c) => c.id === id)!.titleBackgroundColor).toBe('#ff000080');
    // A later six-digit color preserves the stored box opacity.
    await executor.execute('set_title_text', { clipId: id, style: { background: { color: '#445566' } } });
    expect(editor.getClips().find((c) => c.id === id)!.titleBackgroundColor).toBe('#44556680');
    // Enabled false removes the box (Windows stores no separate flag).
    await executor.execute('set_title_text', { clipId: id, style: { background: { enabled: false } } });
    expect(editor.getClips().find((c) => c.id === id)!.titleBackgroundColor).toBeUndefined();

    // Outline: enabled stamps the upstream defaults (width 4, black).
    await executor.execute('set_title_text', { clipId: id, style: { outline: { enabled: true } } });
    let clip = editor.getClips().find((c) => c.id === id)!;
    expect(clip.titleStrokeWidth).toBe(4);
    expect(clip.titleStrokeColor).toBe('#000000');
    // Width 0 and enabled false both remove the width; the color survives.
    await executor.execute('set_title_text', { clipId: id, style: { outline: { width: 0 } } });
    expect(editor.getClips().find((c) => c.id === id)!.titleStrokeWidth).toBeUndefined();
    // An explicit width 0 wins over the enabled default (never restored to 4).
    await executor.execute('set_title_text', { clipId: id, style: { outline: { enabled: true, width: 0 } } });
    expect(editor.getClips().find((c) => c.id === id)!.titleStrokeWidth).toBeUndefined();
    await executor.execute('set_title_text', { clipId: id, style: { outline: { width: 7 } } });
    await executor.execute('set_title_text', { clipId: id, style: { outline: { enabled: false } } });
    clip = editor.getClips().find((c) => c.id === id)!;
    expect(clip.titleStrokeWidth).toBeUndefined();
    expect(clip.titleStrokeColor).toBe('#000000');
  });

  it('sources the footage matte from a nested style color (#330/#530)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Matte',
        fillMode: 'footage', style: { color: '#00ff00' },
      }],
    });
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    expect(clip.titleFillMode).toBe('footage');
    expect(clip.titleColor).toBe('#00ff00');
  });

  it('rejects unsupported or invalid nested style fields before any mutation (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    // Upstream-only fields have no Windows stored field; the strict
    // schema rejects them instead of silently dropping them.
    const add = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Bad scale',
        style: { widthScale: 1.5 },
      }],
    });
    expect(add.success).toBe(false);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(0);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Keep', startFrame: 0, durationFrames: 30 });
    const before = { ...editor.getClips().find((c) => c.id === id)! };
    // Asymmetric padding cannot be stored in the one symmetric field.
    expect((await executor.execute('set_title_text', {
      clipId: id, style: { background: { padding: { x: 20, y: 10 } } },
    })).success).toBe(false);
    // Out-of-range nested values fail at the same boundary as flat ones.
    expect((await executor.execute('set_title_text', {
      clipId: id, style: { shadow: { offset: { x: 201 } } },
    })).success).toBe(false);
    // Nested fontCase takes upstream values, not the flat spellings.
    expect((await executor.execute('set_title_text', {
      clipId: id, style: { fontCase: 'upper' },
    })).success).toBe(false);
    // Fractional outline widths would vanish in drawtext export (borderw
    // rounds to 0), so the nested width is whole pixels only.
    expect((await executor.execute('set_title_text', {
      clipId: id, style: { outline: { width: 0.4 } },
    })).success).toBe(false);
    expect(editor.getClips().find((c) => c.id === id)).toMatchObject(before);
  });

  it('treats an empty nested style as the existing no-op update (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Untouched', startFrame: 0, durationFrames: 30 });
    const result = await executor.execute('set_title_text', { clipId: id, style: {} });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ updated: id, changed: false });
    expect(editor.getClips().find((c) => c.id === id)!.text).toBe('Untouched');
  });
  it('rejects out-of-range tracking and shadow values before any mutation (#330)', async () => {
    const { editor, executor } = executorWithTracks();
    const add = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Too wide',
        tracking: 101,
      }],
    });
    expect(add.success).toBe(false);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(0);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Keep', startFrame: 0, durationFrames: 30 });
    const before = { ...editor.getClips().find((c) => c.id === id)! };
    const update = await executor.execute('set_title_text', { clipId: id, shadowOffsetX: 201 });
    expect(update.success).toBe(false);
    expect(editor.getClips().find((c) => c.id === id)).toMatchObject(before);
  });
  it('carries fill mode and blur, clearing back to solid (#525/#529)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Stencil',
        fillMode: 'footage', blurRadius: 6,
      }],
    });
    const added = editor.getClips().find((c) => c.type === 'title')!;
    expect(added.titleFillMode).toBe('footage');
    expect(added.titleBlurRadius).toBe(6);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Inv', startFrame: 100, durationFrames: 30 });
    await executor.execute('set_title_text', { clipId: id, fillMode: 'inverted', blurRadius: 3 });
    const inverted = editor.getClips().find((c) => c.id === id)!;
    expect(inverted.titleFillMode).toBe('inverted');
    expect(inverted.titleBlurRadius).toBe(3);

    await executor.execute('set_title_text', { clipId: id, fillMode: 'color', blurRadius: 0 });
    const cleared = editor.getClips().find((c) => c.id === id)!;
    expect(cleared.titleFillMode).toBeUndefined();
    expect(cleared.titleBlurRadius).toBeUndefined();
  });

  it('sources the footage matte from the text color on entry (#530)', async () => {
    const { editor, executor } = executorWithTracks();
    // add_texts entering footage without color: black matte, even though
    // a freshly placed title otherwise defaults to white text.
    await executor.execute('add_texts', {
      entries: [{ trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Plain', fillMode: 'footage' }],
    });
    const plain = editor.getClips().find((c) => c.text === 'Plain')!;
    expect(plain.titleFillMode).toBe('footage');
    expect(plain.titleColor).toBe('#000000');

    // add_texts entering footage with color: that color is the matte.
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 100, durationFrames: 30, text: 'Green',
        fillMode: 'footage', color: '#00ff00',
      }],
    });
    const green = editor.getClips().find((c) => c.text === 'Green')!;
    expect(green.titleColor).toBe('#00ff00');

    // set_title_text entering footage without color stamps black over
    // the prior text color; a repeated footage update preserves a
    // later matte color instead of re-stamping black.
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Later', startFrame: 200, durationFrames: 30 });
    await executor.execute('set_title_text', { clipId: id, color: '#ffcc00' });
    await executor.execute('set_title_text', { clipId: id, fillMode: 'footage' });
    let later = editor.getClips().find((c) => c.id === id)!;
    expect(later.titleColor).toBe('#000000');
    await executor.execute('set_title_text', { clipId: id, color: '#123456' });
    await executor.execute('set_title_text', { clipId: id, fillMode: 'footage' });
    later = editor.getClips().find((c) => c.id === id)!;
    expect(later.titleColor).toBe('#123456');
    // The repeated footage update changed nothing, so it added no
    // history entry: one undo reverts the color step straight back
    // to the black matte (the stamp never becomes its own step).
    await executor.execute('undo', {});
    later = editor.getClips().find((c) => c.id === id)!;
    expect(later.titleColor).toBe('#000000');
  });

  it('carries perspective tilt with 0-clears semantics (#519)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Tilted',
        tiltX: -18, tiltY: 24,
      }],
    });
    const added = editor.getClips().find((c) => c.type === 'title')!;
    expect(added.titleTiltXDeg).toBe(-18);
    expect(added.titleTiltYDeg).toBe(24);

    const id = editor.addTitleClip({ trackId: 'v1', text: 'Flat', startFrame: 100, durationFrames: 30 });
    await executor.execute('set_title_text', { clipId: id, tiltX: 10, tiltY: -5 });
    const tilted = editor.getClips().find((c) => c.id === id)!;
    expect(tilted.titleTiltXDeg).toBe(10);
    expect(tilted.titleTiltYDeg).toBe(-5);

    await executor.execute('set_title_text', { clipId: id, tiltX: 0, tiltY: 0 });
    const cleared = editor.getClips().find((c) => c.id === id)!;
    expect(cleared.titleTiltXDeg).toBeUndefined();
    expect(cleared.titleTiltYDeg).toBeUndefined();
  });

  it('carries variable-font axes with default-clears semantics (#50)', async () => {
    const { editor, executor } = executorWithTracks();
    const added = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Heavy',
        variationWght: 800, variationWdth: 75, variationSlnt: -12, variationItal: 1,
      }],
    });
    expect(added.success).toBe(true);
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    expect(clip.titleVariationWght).toBe(800);
    expect(clip.titleVariationWdth).toBe(75);
    expect(clip.titleVariationSlnt).toBe(-12);
    expect(clip.titleVariationItal).toBe(1);

    // The style edit is one undo step reporting the updated clip.
    const updated = await executor.execute('set_title_text', { clipId: clip.id, variationWght: 600 });
    expect(updated.success).toBe(true);
    expect(updated.data).toEqual({ updated: clip.id });
    expect(editor.getClips().find((c) => c.id === clip.id)!.titleVariationWght).toBe(600);
    expect(editor.undo()).toBe(true);
    expect(editor.getClips().find((c) => c.id === clip.id)!.titleVariationWght).toBe(800);

    // Defaults clear back to absent, like blur/tilt zeros.
    await executor.execute('set_title_text', {
      clipId: clip.id,
      variationWght: 400, variationWdth: 100, variationSlnt: 0, variationItal: 0,
    });
    const cleared = editor.getClips().find((c) => c.id === clip.id)!;
    expect(cleared.titleVariationWght).toBeUndefined();
    expect(cleared.titleVariationWdth).toBeUndefined();
    expect(cleared.titleVariationSlnt).toBeUndefined();
    expect(cleared.titleVariationItal).toBeUndefined();
  });

  it('refuses out-of-range axes and changes nothing (#50)', async () => {
    const { editor, executor } = executorWithTracks();
    await executor.execute('add_texts', {
      entries: [{ trackId: 'v1', startFrame: 0, durationFrames: 30, text: 'Plain' }],
    });
    const clip = editor.getClips().find((c) => c.type === 'title')!;

    expect((await executor.execute('set_title_text', { clipId: clip.id, variationWght: 2000 })).success)
      .toBe(false);
    expect((await executor.execute('set_title_text', { clipId: clip.id, variationWdth: 10 })).success)
      .toBe(false);
    expect((await executor.execute('set_title_text', { clipId: clip.id, variationSlnt: 120 })).success)
      .toBe(false);
    expect((await executor.execute('set_title_text', { clipId: clip.id, variationItal: 2 })).success)
      .toBe(false);
    const untouched = editor.getClips().find((c) => c.id === clip.id)!;
    expect(untouched.titleVariationWght).toBeUndefined();
    expect(untouched.titleVariationWdth).toBeUndefined();
    expect(untouched.titleVariationSlnt).toBeUndefined();
    expect(untouched.titleVariationItal).toBeUndefined();
  });

  // ─── Clip resolution, truthful receipts, and one-call-one-undo ─────────────

  /**
   * Undo everything left and report how many steps that took. Placement
   * (addTitleClip/addClip) is itself a history entry, so the counts below are
   * "one more than the placements" when a call published, and exactly the
   * placements when it did not.
   */
  function undoStepsLeft(editor: EditorController): number {
    let steps = 0;
    while (editor.undo()) steps += 1;
    return steps;
  }

  it('refuses a non-title clip whether or not text is passed', async () => {
    const { editor, executor } = executorWithTracks();
    editor.addClip({ assetId: 'x', trackId: 'v1', startFrame: 0 });
    const id = editor.getClips()[0].id;

    // Style-only used to reach the mutator with no guard: the batch skipped the
    // clip and the tool still answered success:true with nothing changed.
    const styleOnly = await executor.execute('set_title_text', { clipId: id, color: '#ff0000' });
    expect(styleOnly.success).toBe(false);
    expect((styleOnly as { error?: string }).error).toMatch(/only title clips/i);

    const withText = await executor.execute('set_title_text', { clipId: id, text: 'Nope' });
    expect(withText.success).toBe(false);
    expect((withText as { error?: string }).error).toMatch(/only title clips/i);

    expect(editor.getClips()[0].titleColor).toBeUndefined();
    // Both refusals published nothing: only the placement is left to undo.
    expect(undoStepsLeft(editor)).toBe(1);
  });

  it('refuses a missing clip with a clip-specific message', async () => {
    const { executor } = executorWithTracks();
    const result = await executor.execute('set_title_text', { clipId: 'ghost', color: '#ff0000' });
    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toBe('Clip not found.');
  });

  it('reports changed:false when the style batch lands nothing', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Same', startFrame: 0, durationFrames: 30 });

    const result = await executor.execute('set_title_text', { clipId: id, text: 'Same' });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ updated: id, changed: false });

    // A style field that matches the current value is the same no-op.
    const styled = await executor.execute('set_title_text', {
      clipId: id, color: editor.getClips()[0].titleColor,
    });
    expect(styled.success).toBe(true);
    expect(styled.data).toEqual({ updated: id, changed: false });

    // Neither call published anything: only the placement is left to undo.
    expect(undoStepsLeft(editor)).toBe(1);
  });

  it('publishes text and style as one undo step', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Before', startFrame: 0, durationFrames: 30 });

    const result = await executor.execute('set_title_text', {
      clipId: id, text: 'After', color: '#00ff00', fontSize: 90,
    });
    expect(result.success).toBe(true);
    const updated = editor.getClips().find((c) => c.id === id)!;
    expect(updated.text).toBe('After');
    expect(updated.titleColor).toBe('#00ff00');
    expect(updated.titleSizeRatio).toBeCloseTo(90 / 1080, 4);

    // ONE undo reverts both edits …
    expect(editor.undo()).toBe(true);
    const reverted = editor.getClips().find((c) => c.id === id)!;
    expect(reverted.text).toBe('Before');
    expect(reverted.titleColor).toBe(DEFAULT_TITLE_STYLE.colorHex);
    expect(reverted.titleSizeRatio).toBeCloseTo(DEFAULT_TITLE_STYLE.sizeRatio, 4);
    // … and only the placement remains, so the call was a single step.
    expect(undoStepsLeft(editor)).toBe(1);
  });

  it('keeps a text-only call on its existing single history step', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Solo', startFrame: 0, durationFrames: 30 });

    await executor.execute('set_title_text', { clipId: id, text: 'Solo 2' });
    expect(editor.undo()).toBe(true);
    expect(editor.getClips().find((c) => c.id === id)!.text).toBe('Solo');
    expect(undoStepsLeft(editor)).toBe(1);
  });

  it('keeps a style-only call on its existing single history step', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Solo', startFrame: 0, durationFrames: 30 });

    await executor.execute('set_title_text', { clipId: id, color: '#123456' });
    expect(editor.getClips().find((c) => c.id === id)!.titleColor).toBe('#123456');
    expect(editor.undo()).toBe(true);
    expect(editor.getClips().find((c) => c.id === id)!.titleColor).toBe(DEFAULT_TITLE_STYLE.colorHex);
    expect(undoStepsLeft(editor)).toBe(1);
  });
});


// ─── generate_media (PR #406 registry wiring) ────────────────────────────────

/** A minimal valid mono 16-bit WAV so ffprobe can read real metadata. */
function makeWav(seconds = 1, sampleRate = 8000): Buffer {
  const dataSize = Math.floor(sampleRate * seconds) * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe('generate_media tool (PR #406 registry wiring)', () => {
  let tmpDir: string;
  beforeEach(() => {
    setGenerationProviders([]);
    tmpDir = '';
  });
  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    setGenerationProviders([]);
  });

  function providerReturning(outputPath: string | Error): GenerationProvider {
    return {
      id: 'fakegen',
      name: 'FakeGen',
      supportedTypes: ['image', 'video', 'audio'],
      isConfigured: () => true,
      configure: () => {},
      getModels: () => ['fake-model'],
      generate: async (request) => {
        if (outputPath instanceof Error) throw outputPath;
        return {
          id: request.id,
          status: 'completed',
          outputPath,
          durationSeconds: 1,
        };
      },
      cancel: async () => {},
    };
  }

  function providerWith(overrides: Partial<GenerationProvider>): GenerationProvider {
    return { ...providerReturning(''), ...overrides } as GenerationProvider;
  }

  it('imports the generated file as a library asset with provenance', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-gen-'));
    const wavPath = path.join(tmpDir, 'out.wav');
    await fs.writeFile(wavPath, makeWav());

    const editor = new EditorController();
    const executor = new ToolExecutor(editor);
    setGenerationProviders([providerReturning(wavPath)]);

    const result = await executor.execute('generate_media', {
      type: 'audio',
      prompt: 'gentle rain',
      providerId: 'fakegen',
      durationSeconds: 1,
    });

    expect(result.success).toBe(true);
    const assets = editor.getMedia();
    expect(assets).toHaveLength(1);
    expect(assets[0].path).toBe(wavPath);
    expect(assets[0].type).toBe('audio');
    expect(assets[0].duration).toBe(30);
    expect(assets[0].generatedBy).toEqual({ provider: 'fakegen', model: 'fake-model' });
    expect(assets[0].generatedBy).not.toHaveProperty('costCredits');
    // Provenance reaches the model so it can reference the asset later.
    expect(result.data).toMatchObject({
      assetId: assets[0].id,
      provider: 'fakegen',
      model: 'fake-model',
    });
  }, REAL_PROCESS_TIMEOUT_MS);

  it('converts a 5-second probe to project frames so its default clip plays fully', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-gen-'));
    const wavPath = path.join(tmpDir, 'five-seconds.wav');
    await fs.writeFile(wavPath, makeWav(5));

    const editor = new EditorController();
    const executor = new ToolExecutor(editor);
    setGenerationProviders([providerReturning(wavPath)]);

    const result = await executor.execute('generate_media', {
      type: 'audio',
      prompt: 'five second tone',
      providerId: 'fakegen',
      durationSeconds: 5,
    });
    expect(result.success).toBe(true);

    const fps = editor.getProject().settings.fps;
    const asset = editor.getMedia()[0];
    expect(asset.duration).toBe(5 * fps);
    expect(assetDurationSeconds(asset, fps)).toBe(5);

    const clipId = editor.addClip({ assetId: asset.id, trackId: 'a1', startFrame: 0 });
    const clip = editor.getClips().find((candidate) => candidate.id === clipId)!;
    expect(clip.durationFrames).toBe(asset.duration);
    expect(clip.outPoint).toBe(asset.duration);
    const lastFrameSeconds = sourceSecondsForTimelineFrame(
      clip,
      clip.startFrame + clip.durationFrames - 1,
      fps,
    );
    expect(isSourceSeekable(lastFrameSeconds, assetDurationSeconds(asset, fps))).toBe(true);
  }, REAL_PROCESS_TIMEOUT_MS);

  it('populates generatedBy with provider, model, and costCredits on the asset (upstream #570)', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-gen-'));
    const wavPath = path.join(tmpDir, 'out.wav');
    await fs.writeFile(wavPath, makeWav());

    const editor = new EditorController();
    const executor = new ToolExecutor(editor);

    setGenerationProviders([{
      id: 'costlygen',
      name: 'CostlyGen',
      supportedTypes: ['image', 'video', 'audio'],
      isConfigured: () => true,
      configure: () => {},
      getModels: () => ['costly-model-v2'],
      generate: async (request) => ({
        id: request.id,
        status: 'completed',
        outputPath: wavPath,
        durationSeconds: 1,
        costCredits: 42,
      }),
      cancel: async () => {},
    }]);

    const result = await executor.execute('generate_media', {
      type: 'audio', prompt: 'test', providerId: 'costlygen', durationSeconds: 1,
    });

    expect(result.success).toBe(true);
    const asset = editor.getMedia()[0];
    expect(asset.generatedBy).toEqual({
      provider: 'costlygen',
      model: 'costly-model-v2',
      costCredits: 42,
    });

    const json = editor.serialize();
    const restored = new EditorController(JSON.parse(json));
    expect(restored.getMedia()[0].generatedBy).toEqual({
      provider: 'costlygen',
      model: 'costly-model-v2',
      costCredits: 42,
    });
  }, REAL_PROCESS_TIMEOUT_MS);

  it('surfaces a provider failure as a failed tool call', async () => {
    const editor = new EditorController();
    const executor = new ToolExecutor(editor);
    setGenerationProviders([
      providerReturning(new Error('GPU quota exhausted')),
    ]);

    const result = await executor.execute('generate_media', {
      type: 'video', prompt: 'ocean', providerId: 'fakegen',
    });

    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toContain('GPU quota exhausted');
    expect(editor.getMedia()).toHaveLength(0);
  });

  it('does not import a cancelled generation', async () => {
    const editor = new EditorController();
    const executor = new ToolExecutor(editor);
    setGenerationProviders([
      providerWith({
        id: 'cancelledgen',
        generate: async (request) => ({
          id: request.id,
          status: 'cancelled',
          error: 'Generation cancelled',
        }),
      }),
    ]);

    const result = await executor.execute('generate_media', {
      type: 'image', prompt: 'discarded', providerId: 'cancelledgen',
    });

    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toContain('cancelled');
    expect(editor.getMedia()).toHaveLength(0);
  });

  it('refuses before generating when no configured provider supports the type', async () => {
    const editor = new EditorController();
    const executor = new ToolExecutor(editor);
    setGenerationProviders([
      providerWith({ id: 'img-only', supportedTypes: ['image'] }),
    ]);
    // The fake defaults to isConfigured:true; make the refusal case honest by
    // clearing support rather than keys.

    const result = await executor.execute('generate_media', {
      type: 'audio', prompt: 'birds', providerId: 'img-only',
    });

    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toContain('No generation provider');
    expect(editor.getMedia()).toHaveLength(0);
  });
});

describe('text animation presets on add_texts/set_title_text', () => {
  it('add_texts stores the preset and canonical highlight color', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 60, text: 'Animated',
        animation: 'highlightPop', highlightColor: '#FF0000',
      }],
    });
    expect(result.success).toBe(true);
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    expect(clip.textAnimationPreset).toBe('highlightPop');
    expect(clip.textAnimationHighlightColor).toBe('#ff0000ff');
    expect(clip.textAnimationPerWordFrames).toBeUndefined();
  });

  it('add_texts highlightColor without a preset is discarded (upstream add semantics)', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 60, text: 'Plain',
        highlightColor: '#FF0000',
      }],
    });
    expect(result.success).toBe(true);
    const clip = editor.getClips().find((c) => c.type === 'title')!;
    expect(clip.textAnimationPreset).toBeUndefined();
    expect(clip.textAnimationHighlightColor).toBeUndefined();
  });

  it('add_texts rejects an unknown animation value before creating anything', async () => {
    const { editor, executor } = executorWithTracks();
    const result = await executor.execute('add_texts', {
      entries: [{
        trackId: 'v1', startFrame: 0, durationFrames: 60, text: 'Bad',
        animation: 'bogus',
      }],
    });
    expect(result.success).toBe(false);
    expect(editor.getClips().filter((c) => c.type === 'title')).toHaveLength(0);
  });

  it('set_title_text animation preserves perWordFrames/highlight; off clears all', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Title', startFrame: 0, durationFrames: 60 });
    editor.applyClipProperties([id], 'Preset fields', (draft) => {
      draft.textAnimationPreset = 'wordReveal';
      draft.textAnimationPerWordFrames = 12;
      draft.textAnimationHighlightColor = '#ff0000ff';
      return true;
    });
    const swapped = await executor.execute('set_title_text', { clipId: id, animation: 'wordSlide' });
    expect(swapped.success).toBe(true);
    let clip = editor.getClips().find((c) => c.id === id)!;
    expect(clip.textAnimationPreset).toBe('wordSlide');
    expect(clip.textAnimationPerWordFrames).toBe(12);
    expect(clip.textAnimationHighlightColor).toBe('#ff0000ff');

    const tinted = await executor.execute('set_title_text', { clipId: id, highlightColor: '#0000FF' });
    expect(tinted.success).toBe(true);
    clip = editor.getClips().find((c) => c.id === id)!;
    expect(clip.textAnimationPreset).toBe('wordSlide');
    expect(clip.textAnimationHighlightColor).toBe('#0000ffff');

    const cleared = await executor.execute('set_title_text', { clipId: id, animation: 'off' });
    expect(cleared.success).toBe(true);
    clip = editor.getClips().find((c) => c.id === id)!;
    expect(clip.textAnimationPreset).toBeUndefined();
    expect(clip.textAnimationPerWordFrames).toBeUndefined();
    expect(clip.textAnimationHighlightColor).toBeUndefined();
  });

  it('set_title_text rejects an unknown animation value without mutating', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Keep', startFrame: 0, durationFrames: 30 });
    const before = { ...editor.getClips().find((c) => c.id === id)! };
    const result = await executor.execute('set_title_text', { clipId: id, animation: 'bogus' });
    expect(result.success).toBe(false);
    expect(editor.getClips().find((c) => c.id === id)).toMatchObject(before);
  });

  it('get_timeline reads the stored preset back', async () => {
    const { editor, executor } = executorWithTracks();
    const id = editor.addTitleClip({ trackId: 'v1', text: 'Title', startFrame: 0, durationFrames: 30 });
    expect((await executor.execute('set_title_text', { clipId: id, animation: 'typewriter' })).success).toBe(true);
    const timeline = await executor.execute('get_timeline', {});
    expect(timeline.success).toBe(true);
    const clips = (timeline.data as { clips: Array<Record<string, unknown>> }).clips;
    expect(clips.find((c) => c.id === id)!.textAnimationPreset).toBe('typewriter');
  });
});


describe('set_title_text captionGroupId scope (upstream update_text group scope)', () => {
  function groupedCaption() {
    const { editor, executor } = executorWithTracks();
    const { clipIds } = editor.addTitleClipsOnNewTrack([
      { text: 'One', startFrame: 0, durationFrames: 30 },
      { text: 'Two', startFrame: 30, durationFrames: 30 },
    ]);
    const groupId = editor.getClips().find((c) => c.id === clipIds[0])!.captionGroupId!;
    return { editor, executor, clipIds, groupId };
  }

  it('styles every text clip of the group in one undo step', async () => {
    const { editor, executor, clipIds, groupId } = groupedCaption();
    const before = clipIds.map((id) => editor.getClips().find((c) => c.id === id)!.titleColor);
    const result = await executor.execute('set_title_text', { captionGroupId: groupId, color: '#ff0000' });
    expect(result.success).toBe(true);
    expect((result.data as { updatedIds?: string[] }).updatedIds).toEqual(clipIds);
    expect(clipIds.map((id) => editor.getClips().find((c) => c.id === id)!.titleColor))
      .toEqual(['#ff0000', '#ff0000']);
    editor.undo();
    expect(clipIds.map((id) => editor.getClips().find((c) => c.id === id)!.titleColor)).toEqual(before);
  });

  it('applies text to every group clip and unions clipId with the group', async () => {
    const { editor, executor, clipIds, groupId } = groupedCaption();
    const solo = editor.addTitleClip({ trackId: 'v1', text: 'Solo' });
    const result = await executor.execute('set_title_text', {
      clipId: solo, captionGroupId: groupId, text: 'Same',
    });
    expect(result.success).toBe(true);
    expect([...clipIds, solo].map((id) => editor.getClips().find((c) => c.id === id)!.text))
      .toEqual(['Same', 'Same', 'Same']);
    editor.undo();
    expect(editor.getClips().find((c) => c.id === solo)!.text).toBe('Solo');
    expect(clipIds.map((id) => editor.getClips().find((c) => c.id === id)!.text))
      .toEqual(['One', 'Two']);
  });

  it('refuses an empty group and a scope without clipId or captionGroupId', async () => {
    const { executor } = executorWithTracks();
    const ghost = await executor.execute('set_title_text', { captionGroupId: 'ghost', color: '#ff0000' });
    expect(ghost.success).toBe(false);
    expect(ghost.success ? '' : ghost.error).toMatch(/No caption clips found for captionGroupId: ghost/);
    const unscoped = await executor.execute('set_title_text', { color: '#ff0000' });
    expect(unscoped.success).toBe(false);
  });
});
