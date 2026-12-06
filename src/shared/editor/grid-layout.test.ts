/**
 * Tests for grid layout presets and cell generation (upstream PR #410, #493).
 * Verifies that the shared generator produces correct equal-sized cells
 * for 2×2, 3×3, and 4×4 grids and the three_stack rows (PR #493), and
 * that the controller's applyLayout sets clip geometry correctly.
 */

import { describe, it, expect } from 'vitest';
import {
  generateGridCells,
  resolveLayoutPreset,
  listGridLayoutPresets,
} from './grid-layout';
import { EditorController } from './controller';

// ─── Pure generator tests ──────────────────────────────────────────────

describe('generateGridCells', () => {
  it('2x2 produces 4 equal cells on 1920x1080', () => {
    const cells = generateGridCells(2, 2, 1920, 1080);
    expect(cells).toHaveLength(4);
    // Each cell is 960×540
    for (const cell of cells) {
      expect(cell.width).toBe(960);
      expect(cell.height).toBe(540);
    }
  });

  it('3x3 produces 9 equal cells', () => {
    const cells = generateGridCells(3, 3, 1920, 1080);
    expect(cells).toHaveLength(9);
    for (const cell of cells) {
      expect(cell.width).toBe(640); // 1920/3
      expect(cell.height).toBe(360); // 1080/3
    }
  });

  it('4x4 produces 16 equal cells', () => {
    const cells = generateGridCells(4, 4, 1920, 1080);
    expect(cells).toHaveLength(16);
    for (const cell of cells) {
      expect(cell.width).toBe(480); // 1920/4
      expect(cell.height).toBe(270); // 1080/4
    }
  });

  it('cells are addressed row-major rNcN', () => {
    const cells = generateGridCells(2, 2, 1920, 1080);
    expect(cells.map((c) => c.slotId)).toEqual(['r1c1', 'r1c2', 'r2c1', 'r2c2']);
  });

  it('cells tile the canvas from top-left to bottom-right', () => {
    const cells = generateGridCells(2, 2, 1920, 1080);
    expect(cells[0]).toMatchObject({ row: 1, col: 1, x: 0, y: 0 });
    expect(cells[1]).toMatchObject({ row: 1, col: 2, x: 960, y: 0 });
    expect(cells[2]).toMatchObject({ row: 2, col: 1, x: 0, y: 540 });
    expect(cells[3]).toMatchObject({ row: 2, col: 2, x: 960, y: 540 });
  });

  it('handles non-divisible dimensions with floor rounding', () => {
    const cells = generateGridCells(3, 3, 1000, 750);
    // 1000/3 = 333 (floor), 750/3 = 250
    expect(cells[0]!.width).toBe(333);
    expect(cells[0]!.height).toBe(250);
    expect(cells[0]!.x).toBe(0);
    expect(cells[8]!.x).toBe(666); // 2 * 333
    expect(cells[8]!.y).toBe(500); // 2 * 250
  });
});

describe('resolveLayoutPreset', () => {
  it('resolves grid_2x2 to 4 cells', () => {
    expect(resolveLayoutPreset('grid_2x2', 1920, 1080)).toHaveLength(4);
  });

  it('resolves grid_3x3 to 9 cells', () => {
    expect(resolveLayoutPreset('grid_3x3', 1920, 1080)).toHaveLength(9);
  });

  it('resolves grid_4x4 to 16 cells', () => {
    expect(resolveLayoutPreset('grid_4x4', 1920, 1080)).toHaveLength(16);
  });

  it('resolves three_stack to 3 full-width rows (upstream PR #493)', () => {
    const cells = resolveLayoutPreset('three_stack', 1920, 1080);
    expect(cells.map((c) => c.slotId)).toEqual(['r1c1', 'r2c1', 'r3c1']);
    // Every row spans the full canvas width, one third of the height.
    for (const cell of cells) {
      expect(cell.width).toBe(1920);
      expect(cell.height).toBe(360);
    }
    expect(cells[0]).toMatchObject({ x: 0, y: 0 });
    expect(cells[1]).toMatchObject({ x: 0, y: 360 });
    expect(cells[2]).toMatchObject({ x: 0, y: 720 });
  });
});

describe('listGridLayoutPresets', () => {
  it('returns 4 presets including three_stack last', () => {
    const presets = listGridLayoutPresets();
    expect(presets).toHaveLength(4);
    expect(presets.map((p) => p.id)).toEqual(['grid_2x2', 'grid_3x3', 'grid_4x4', 'three_stack']);
  });

  it('reports correct cell counts', () => {
    const presets = listGridLayoutPresets();
    expect(presets[0]!.cellCount).toBe(4);
    expect(presets[1]!.cellCount).toBe(9);
    expect(presets[2]!.cellCount).toBe(16);
    expect(presets[3]!.cellCount).toBe(3);
  });

  it('labels three_stack for humans instead of 3×1', () => {
    const presets = listGridLayoutPresets();
    expect(presets[3]!.label).toBe('Three-Stack');
    expect(presets[0]!.label).toBe('2×2');
  });
});

// ─── Controller integration ────────────────────────────────────────────

describe('EditorController.applyLayout', () => {
  function setup() {
    const ctrl = new EditorController();
    // Add 4 video clips to the default V1 track.
    ctrl.addMedia({ id: 'v1', path: '/a.mp4', filename: 'a.mp4', type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    ctrl.addMedia({ id: 'v2', path: '/b.mp4', filename: 'b.mp4', type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    ctrl.addMedia({ id: 'v3', path: '/c.mp4', filename: 'c.mp4', type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    ctrl.addMedia({ id: 'v4', path: '/d.mp4', filename: 'd.mp4', type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    const c1 = ctrl.addClip({ assetId: 'v1', trackId: 'v1', startFrame: 0, durationFrames: 100 })!;
    const c2 = ctrl.addClip({ assetId: 'v2', trackId: 'v1', startFrame: 0, durationFrames: 100 })!;
    const c3 = ctrl.addClip({ assetId: 'v3', trackId: 'v1', startFrame: 0, durationFrames: 100 })!;
    const c4 = ctrl.addClip({ assetId: 'v4', trackId: 'v1', startFrame: 0, durationFrames: 100 })!;
    return { ctrl, clips: [c1, c2, c3, c4] };
  }

  it('applies grid_2x2 geometry to 4 clips', () => {
    const { ctrl, clips } = setup();
    const changed = ctrl.applyLayout(clips, 'grid_2x2');
    expect(changed).toBe(4);

    const allClips = ctrl.getClips();
    const c1 = allClips.find((c) => c.id === clips[0])!;
    const c2 = allClips.find((c) => c.id === clips[1])!;
    const c3 = allClips.find((c) => c.id === clips[2])!;
    const c4 = allClips.find((c) => c.id === clips[3])!;

    expect(c1).toMatchObject({ x: 0, y: 0, width: 960, height: 540, scaleX: 1, scaleY: 1 });
    expect(c2).toMatchObject({ x: 960, y: 0, width: 960, height: 540 });
    expect(c3).toMatchObject({ x: 0, y: 540, width: 960, height: 540 });
    expect(c4).toMatchObject({ x: 960, y: 540, width: 960, height: 540 });
  });

  it('skips audio clips in layout', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({ id: 'a1', path: '/a.mp3', filename: 'a.mp3', type: 'audio', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    ctrl.addMedia({ id: 'v1', path: '/v.mp4', filename: 'v.mp4', type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    const audioClip = ctrl.addClip({ assetId: 'a1', trackId: 'a1', startFrame: 0, durationFrames: 100 })!;
    const videoClip = ctrl.addClip({ assetId: 'v1', trackId: 'v1', startFrame: 0, durationFrames: 100 })!;

    const changed = ctrl.applyLayout([audioClip, videoClip], 'grid_2x2');
    expect(changed).toBe(1); // only the video clip
    // The skipped audio clip does not consume the first cell.
    const video = ctrl.getClips().find((c) => c.id === videoClip)!;
    expect(video).toMatchObject({ x: 0, y: 0, width: 960, height: 540 });
  });

  it('interleaved audio clips neither gap nor shrink the grid for visual clips', () => {
    const ctrl = new EditorController();
    for (const id of ['v1', 'v2', 'v3', 'v4']) {
      ctrl.addMedia({ id, path: `/${id}.mp4`, filename: `${id}.mp4`, type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    }
    ctrl.addMedia({ id: 'a1', path: '/a.mp3', filename: 'a.mp3', type: 'audio', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    const add = (assetId: string, trackId: string) => ctrl.addClip({ assetId, trackId, startFrame: 0, durationFrames: 100 })!;
    const v1 = add('v1', 'v1');
    const a1 = add('a1', 'a1');
    const v2 = add('v2', 'v1');
    const a2 = add('a1', 'a1');
    const v3 = add('v3', 'v1');
    const v4 = add('v4', 'v1');

    const changed = ctrl.applyLayout([v1, a1, v2, a2, v3, v4], 'grid_2x2');
    expect(changed).toBe(4);
    const byId = new Map(ctrl.getClips().map((c) => [c.id, c]));
    expect(byId.get(v1)).toMatchObject({ x: 0, y: 0, width: 960, height: 540 });
    expect(byId.get(v2)).toMatchObject({ x: 960, y: 0, width: 960, height: 540 });
    expect(byId.get(v3)).toMatchObject({ x: 0, y: 540, width: 960, height: 540 });
    expect(byId.get(v4)).toMatchObject({ x: 960, y: 540, width: 960, height: 540 });
  });

  it('returns 0 for empty clip list', () => {
    const { ctrl } = setup();
    expect(ctrl.applyLayout([], 'grid_2x2')).toBe(0);
  });

  it('returns 0 for nonexistent clip ids', () => {
    const { ctrl } = setup();
    expect(ctrl.applyLayout(['fake-id'], 'grid_2x2')).toBe(0);
  });

  it('only fills available cells, extras unchanged', () => {
    const { ctrl, clips } = setup();
    // Apply 3x3 layout with only 4 clips — 4 get positioned, nothing crashes.
    const changed = ctrl.applyLayout(clips, 'grid_3x3');
    expect(changed).toBe(4);
    // Verify all 4 clips got 3x3 cell geometry (640×360).
    const allClips = ctrl.getClips();
    for (const id of clips) {
      const c = allClips.find((cl) => cl.id === id)!;
      expect(c.width).toBe(640);
      expect(c.height).toBe(360);
    }
  });

  it('grid_4x4 on 4 clips produces 4 cells of 480×270', () => {
    const { ctrl, clips } = setup();
    const changed = ctrl.applyLayout(clips, 'grid_4x4');
    expect(changed).toBe(4);

    const allClips = ctrl.getClips();
    const c1 = allClips.find((c) => c.id === clips[0])!;
    expect(c1).toMatchObject({ x: 0, y: 0, width: 480, height: 270 });
  });

  it('three_stack frames 3 clips into full-width rows (upstream PR #493)', () => {
    const { ctrl, clips } = setup();
    const changed = ctrl.applyLayout(clips.slice(0, 3), 'three_stack');
    expect(changed).toBe(3);

    const allClips = ctrl.getClips();
    const top = allClips.find((c) => c.id === clips[0])!;
    const middle = allClips.find((c) => c.id === clips[1])!;
    const bottom = allClips.find((c) => c.id === clips[2])!;
    expect(top).toMatchObject({ x: 0, y: 0, width: 1920, height: 360 });
    expect(middle).toMatchObject({ x: 0, y: 360, width: 1920, height: 360 });
    expect(bottom).toMatchObject({ x: 0, y: 720, width: 1920, height: 360 });
  });

  it('frames a compound clip like any visual clip and leaves its nested content untouched (upstream PR #493)', () => {
    const { ctrl, clips } = setup();
    const receipt = ctrl.nestClips([clips[0]!]);
    const compoundBefore = ctrl.getClips().find((c) => c.id === receipt.compoundClipId)!;
    const nestedBefore = JSON.stringify(ctrl.getProject().timelines?.[receipt.timelineId]?.clips);

    const changed = ctrl.applyLayout([receipt.compoundClipId, clips[1]!], 'grid_2x2');
    expect(changed).toBe(2);

    const allClips = ctrl.getClips();
    const compound = allClips.find((c) => c.id === receipt.compoundClipId)!;
    expect(compound.type).toBe('compound');
    expect(compound).toMatchObject({ x: 0, y: 0, width: 960, height: 540 });
    expect(allClips.find((c) => c.id === clips[1])).toMatchObject({ x: 960, y: 0, width: 960, height: 540 });
    // Layout targets the compound clip as a unit: its timing/source window
    // and every clip inside the nested timeline are untouched.
    expect(compound.startFrame).toBe(compoundBefore.startFrame);
    expect(compound.durationFrames).toBe(compoundBefore.durationFrames);
    expect(compound.inPoint).toBe(compoundBefore.inPoint);
    expect(compound.outPoint).toBe(compoundBefore.outPoint);
    expect(JSON.stringify(ctrl.getProject().timelines?.[receipt.timelineId]?.clips)).toBe(nestedBefore);
  });

  it('three_stack re-lays out existing compound clips into full-width rows (upstream PR #493)', () => {
    const { ctrl, clips } = setup();
    const compounds = clips.slice(0, 3).map((clipId) => ctrl.nestClips([clipId]).compoundClipId);

    const changed = ctrl.applyLayout(compounds, 'three_stack');
    expect(changed).toBe(3);

    const allClips = ctrl.getClips();
    const rows = compounds.map((id) => allClips.find((c) => c.id === id)!);
    expect(rows.map((c) => c.type)).toEqual(['compound', 'compound', 'compound']);
    expect(rows[0]).toMatchObject({ x: 0, y: 0, width: 1920, height: 360 });
    expect(rows[1]).toMatchObject({ x: 0, y: 360, width: 1920, height: 360 });
    expect(rows[2]).toMatchObject({ x: 0, y: 720, width: 1920, height: 360 });
  });
});
