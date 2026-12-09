/**
 * Title FCPXML parity (upstream #154/#289).
 *
 * The title path uses the same geometry/opacity helpers as media clips, while
 * the platform-specific Basic Title effect resource and compound resources
 * remain explicitly reported rather than guessed.
 */
import { describe, expect, it } from 'vitest';
import { EditorController } from '../editor/controller';
import { titleTextScaleAt } from '../editor/title';
import { sanitizeMotion } from '../media/motion';
import { applyFcpxmlPlan } from './apply';
import { exportFcpxml, exportFcpxmlWithReport } from './exporter';
import { parseFcpxml, type ImportedTitle } from './importer';

function titleEditor(patch: Record<string, unknown> = {}): { editor: EditorController; clipId: string } {
  const editor = new EditorController();
  const clipId = editor.addTitleClip({
    trackId: 'v1',
    text: 'Title',
    startFrame: 0,
    durationFrames: 60,
  });
  if (Object.keys(patch).length > 0) {
    editor.applyClipProperties([clipId], 'Title fixture', (draft) => {
      Object.assign(draft, patch);
      return true;
    });
  }
  return { editor, clipId };
}

function titleTag(xml: string): string {
  const tag = xml.match(/<title\b[\s\S]*?<\/title>/)?.[0];
  if (!tag) throw new Error('expected a title element');
  return tag;
}

function importedTitle(xml: string): ImportedTitle {
  const title = parseFcpxml(xml).clips.find((clip): clip is ImportedTitle => clip.kind === 'title');
  if (!title) throw new Error('expected an imported title');
  return title;
}

describe('title FCPXML geometry and opacity (#154/#289)', () => {
  it('emits a shared adjust-transform only for non-identity title geometry', () => {
    const identity = titleEditor({
      x: 0, y: 0, width: 1920, height: 1080, rotation: 0,
      scaleX: 1, scaleY: 1, anchorX: 0, anchorY: 0,
    });
    const changed = titleEditor({
      x: 240, y: 160, width: 960, height: 270, rotation: 15,
      scaleX: 1, scaleY: 1, anchorX: 0, anchorY: 0,
    });

    const identityTag = titleTag(exportFcpxml(identity.editor.getProject()));
    const changedTag = titleTag(exportFcpxml(changed.editor.getProject()));

    expect(identityTag).not.toContain('<adjust-transform');
    expect(changedTag).toContain('<adjust-transform scale="0.5 0.25"');
    expect(changedTag).toMatch(/position="-?[0-9.]+ -?[0-9.]+"/);
    expect(changedTag).toContain('rotation="-15"');
  });

  it('emits adjust-blend below the upstream opacity threshold and omits it at unity', () => {
    const translucentSource = titleEditor({ opacity: 0.5 });
    const opaqueSource = titleEditor({ opacity: 1 });
    const thresholdSource = titleEditor({ opacity: 0.9995 });
    const translucent = titleTag(exportFcpxml(translucentSource.editor.getProject()));
    const opaque = titleTag(exportFcpxml(opaqueSource.editor.getProject()));
    const threshold = titleTag(exportFcpxml(thresholdSource.editor.getProject()));

    expect(translucent).toContain('<adjust-blend amount="0.5"/>');
    expect(opaque).not.toContain('<adjust-blend');
    expect(threshold).not.toContain('<adjust-blend');
  });

  it('round-trips title geometry and opacity through import and apply', () => {
    const source = titleEditor({
      x: 240, y: 160, width: 960, height: 270, rotation: 15,
      opacity: 0.5,
    });
    const first = exportFcpxml(source.editor.getProject());
    const parsed = importedTitle(first);

    expect(parsed.opacity).toBe(0.5);
    expect(parsed.transform).toMatchObject({ scaleX: 0.5, scaleY: 0.25, rotation: -15 });

    const target = new EditorController();
    const result = applyFcpxmlPlan(target, parseFcpxml(first), new Map());
    expect(result.titles).toBe(1);
    const restored = target.getClips().find((clip) => clip.type === 'title')!;

    expect(restored.opacity).toBe(0.5);
    expect(restored.x).toBeCloseTo(240, 2);
    expect(restored.y).toBeCloseTo(160, 2);
    expect(restored.width).toBeCloseTo(960, 2);
    expect(restored.height).toBeCloseTo(270, 2);
    expect(restored.rotation).toBeCloseTo(15, 2);
    expect(restored.scaleX).toBe(1);
    expect(restored.scaleY).toBe(1);

    expect(exportFcpxml(target.getProject())).toBe(first);
  });

  it('applies title geometry and opacity in one adjustment undo step', () => {
    const source = titleEditor({
      x: 240, y: 160, width: 960, height: 270, rotation: 15,
      opacity: 0.5,
    });
    const plan = parseFcpxml(exportFcpxml(source.editor.getProject()));
    const target = new EditorController();

    applyFcpxmlPlan(target, plan, new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    expect(target.getLastCommandDescription()).toBe('setClipProperties');
    expect(restored.x).toBeCloseTo(240, 2);
    expect(restored.rotation).toBeCloseTo(15, 2);
    expect(restored.opacity).toBe(0.5);

    expect(target.undo()).toBe(true);
    const reverted = target.getClips().find((clip) => clip.type === 'title')!;
    expect(reverted.x).toBe(0);
    expect(reverted.y).toBe(0);
    expect(reverted.width).toBe(1920);
    expect(reverted.height).toBe(1080);
    expect(reverted.rotation).toBe(0);
    expect(reverted.scaleX).toBe(1);
    expect(reverted.scaleY).toBe(1);
    expect(reverted.opacity).toBe(1);
    expect(target.getLastCommandDescription()).toBe('replaceClips');
    expect(target.undo()).toBe(true);
    expect(target.getClips()).toHaveLength(0);
  });

  it('keeps identity title XML byte-compatible with the pre-adjustment shape', () => {
    const plain = titleEditor();
    const explicit = titleEditor({
      x: 0, y: 0, width: 1920, height: 1080, rotation: 0,
      scaleX: 1, scaleY: 1, anchorX: 0, anchorY: 0, opacity: 1,
    });
    const before = exportFcpxml(plain.editor.getProject());
    const after = exportFcpxml(explicit.editor.getProject());

    expect(after).toBe(before);
    expect(titleTag(after)).toBe(
      '<title name="Title" lane="0" offset="0.000000s" duration="2.000000s" ref="ts1" start="0.000000s">'
      + '<text><text-style ref="ts1">Title</text-style></text>'
      + '<adjust-conform type="fit"/></title>',
    );
  });
});

describe('animated title size transport (#539)', () => {
  it('exports the uniform scale param and round-trips it through parse and apply', () => {
    const source = titleEditor({
      motionScaleX: sanitizeMotion([
        { frame: 0, value: 1 },
        { frame: 30, value: 2, easing: 'linear' },
      ]),
      motionScaleY: sanitizeMotion([
        { frame: 0, value: 1 },
        { frame: 30, value: 3, easing: 'linear' },
      ]),
    });
    const xml = exportFcpxml(source.editor.getProject());

    // Upstream titleTransformNodes: divergent axes collapse to the
    // minimum uniform ratio on BOTH components.
    expect(xml).toContain(
      '<param name="scale" value="1 1"><keyframeAnimation>'
      + '<keyframe time="0.000000s" curve="linear" value="1 1"/>'
      + '<keyframe time="1.000000s" curve="linear" value="2 2"/>'
      + '</keyframeAnimation></param>',
    );

    const plan = parseFcpxml(xml);
    const parsed = importedTitle(xml);
    expect(parsed.transformKeyframes?.scale).toEqual([
      { frame: 0, a: 1, b: 1, easing: 'linear' },
      { frame: 30, a: 2, b: 2, easing: 'linear' },
    ]);
    expect(plan.unsupported.some((note) => /title.*(keyframe|animates)/i.test(note))).toBe(false);

    const target = new EditorController();
    applyFcpxmlPlan(target, plan, new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    expect(restored.motionScaleX).toEqual([
      { frame: 0, value: 1 },
      { frame: 30, value: 2 },
    ]);
    expect(restored.motionScaleY).toEqual(restored.motionScaleX);
    expect(titleTextScaleAt(restored, 30)).toBe(2);
    expect(target.getLastCommandDescription()).toBe('setClipProperties');

    // Re-export carries the identical uniform param, and one undo reverts
    // the style batch (geometry plus motion) together.
    expect(exportFcpxml(target.getProject())).toContain(
      '<param name="scale" value="1 1"><keyframeAnimation>'
      + '<keyframe time="0.000000s" curve="linear" value="1 1"/>'
      + '<keyframe time="1.000000s" curve="linear" value="2 2"/>',
    );
    expect(target.undo()).toBe(true);
    const reverted = target.getClips().find((clip) => clip.type === 'title')!;
    expect(reverted.motionScaleX).toBeUndefined();
    expect(reverted.motionScaleY).toBeUndefined();
  });

  it('imports the upstream-shaped uniform param (style scales as base)', () => {
    // Mirrors upstream textScaleExportsAsIndependentTitleTransform at
    // 23ea305: base "1.5 0.75" (style width/height scales), keyframes
    // scaled uniformly to "3 1.5" at twice the size.
    const plain = exportFcpxml(titleEditor().editor.getProject());
    const xml = plain.replace(
      '<adjust-conform type="fit"/></title>',
      '<adjust-conform type="fit"/>'
      + '<adjust-transform scale="1.5 0.75" anchor="0 0" position="0 0">'
      + '<param name="scale" value="1.5 0.75"><keyframeAnimation>'
      + '<keyframe time="0s" curve="linear" value="1.5 0.75"/>'
      + '<keyframe time="1s" curve="linear" value="3 1.5"/>'
      + '</keyframeAnimation></param></adjust-transform></title>',
    );
    expect(xml).not.toBe(plain);

    const parsed = importedTitle(xml);
    expect(parsed.transformKeyframes?.scale).toEqual([
      { frame: 0, a: 1.5, b: 0.75, easing: 'linear' },
      { frame: 30, a: 3, b: 1.5, easing: 'linear' },
    ]);

    const target = new EditorController();
    applyFcpxmlPlan(target, parseFcpxml(xml), new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    expect(restored.motionScaleX).toEqual([
      { frame: 0, value: 1 },
      { frame: 30, value: 2 },
    ]);
    expect(restored.motionScaleY).toEqual(restored.motionScaleX);
    expect(titleTextScaleAt(restored, 30)).toBe(2);
    expect(exportFcpxml(target.getProject())).toContain(
      '<param name="scale" value="1.5 0.75"><keyframeAnimation>'
      + '<keyframe time="0.000000s" curve="linear" value="1.5 0.75"/>'
      + '<keyframe time="1.000000s" curve="linear" value="3 1.5"/>',
    );
  });

  it('round-trips the midpoint of a crossing uniform envelope', () => {
    const source = titleEditor({
      motionScaleX: sanitizeMotion([
        { frame: 0, value: 1 },
        { frame: 30, value: 3, easing: 'linear' },
      ]),
      motionScaleY: sanitizeMotion([
        { frame: 0, value: 3 },
        { frame: 30, value: 1, easing: 'linear' },
      ]),
    });
    const xml = exportFcpxml(source.editor.getProject());
    expect(xml).toContain('<keyframe time="0.500000s" curve="linear" value="2 2"/>');

    const target = new EditorController();
    applyFcpxmlPlan(target, parseFcpxml(xml), new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    expect(restored.motionScaleX).toEqual([
      { frame: 0, value: 1 },
      { frame: 15, value: 2 },
      { frame: 30, value: 1 },
    ]);
    expect(titleTextScaleAt(restored, 15)).toBe(2);
    expect(titleTextScaleAt(restored, 0)).toBe(1);
    expect(titleTextScaleAt(restored, 30)).toBe(1);
  });

  it('rescales title scale keyframes on cross-rate import', () => {
    // 24 fps document into a 30 fps project: the 1 s keyframe must land at
    // project frame 30, not document frame 24.
    const source = new EditorController();
    source.applyProjectSettings({ fps: 24 });
    const sourceId = source.addTitleClip({
      trackId: 'v1', text: 'Rate', startFrame: 0, durationFrames: 48,
    });
    source.applyClipProperties([sourceId], 'keys', (draft) => {
      draft.motionScaleX = sanitizeMotion([
        { frame: 0, value: 1 },
        { frame: 24, value: 2 },
      ]);
      draft.motionScaleY = sanitizeMotion([
        { frame: 0, value: 1 },
        { frame: 24, value: 2 },
      ]);
      return true;
    });
    const plan = parseFcpxml(exportFcpxml(source.getProject()));
    expect(plan.fps).toBe(24);
    expect(importedTitle(exportFcpxml(source.getProject())).transformKeyframes?.scale?.map((k) => k.frame))
      .toEqual([0, 24]);

    const target = new EditorController();
    target.applyProjectSettings({ fps: 30 });
    applyFcpxmlPlan(target, plan, new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    expect(restored.startFrame).toBe(0);
    expect(restored.durationFrames).toBe(60);
    expect(restored.motionScaleX).toEqual([
      { frame: 0, value: 1 },
      { frame: 30, value: 2 },
    ]);
    expect(titleTextScaleAt(restored, 30)).toBe(2);
  });

  it('still reports unclaimed title animation beside a recognized scale param', () => {
    const plain = exportFcpxml(titleEditor().editor.getProject());
    const xml = plain.replace(
      '<adjust-conform type="fit"/></title>',
      '<adjust-conform type="fit"/>'
      + '<adjust-transform scale="1 1" anchor="0 0" position="0 0">'
      + '<param name="scale" value="1 1"><keyframeAnimation>'
      + '<keyframe time="0s" curve="linear" value="1 1"/>'
      + '<keyframe time="1s" curve="linear" value="2 2"/>'
      + '</keyframeAnimation></param></adjust-transform>'
      + '<adjust-volume amount="0dB"><param name="amount" value="0"><keyframeAnimation>'
      + '<keyframe time="0s" value="0"/><keyframe time="1s" value="-6"/>'
      + '</keyframeAnimation></param></adjust-volume></title>',
    );
    const plan = parseFcpxml(xml);
    expect(plan.unsupported.some((note) => /Title .*animates a parameter/i.test(note))).toBe(true);
    const parsed = importedTitle(xml);
    expect(parsed.transformKeyframes?.scale).toEqual([
      { frame: 0, a: 1, b: 1, easing: 'linear' },
      { frame: 30, a: 2, b: 2, easing: 'linear' },
    ]);
  });

  it('round-trips sampled easing values between endpoints and crossing', () => {
    const source = titleEditor({
      motionScaleX: sanitizeMotion([
        { frame: 0, value: 1, easing: 'easeInOut' },
        { frame: 60, value: 3 },
      ]),
      motionScaleY: sanitizeMotion([
        { frame: 0, value: 3, easing: 'easeInOut' },
        { frame: 60, value: 1 },
      ]),
    });
    const xml = exportFcpxml(source.editor.getProject());

    const target = new EditorController();
    applyFcpxmlPlan(target, parseFcpxml(xml), new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    // Frame 15/45 sit between the endpoints and the crossing: the sampled
    // envelope lands on the original 1.25 there, not the 1.5 a restarted
    // easeInOut half-segment would read.
    expect(titleTextScaleAt(restored, 15)).toBeCloseTo(1.25, 9);
    expect(titleTextScaleAt(restored, 45)).toBeCloseTo(1.25, 9);
    expect(titleTextScaleAt(restored, 30)).toBe(2);
  });

  it('reports unreadable title transform keyframes instead of dropping them silently', () => {
    const plain = exportFcpxml(titleEditor().editor.getProject());
    const xml = plain.replace(
      '<adjust-conform type="fit"/></title>',
      '<adjust-conform type="fit"/>'
      + '<adjust-transform scale="1 1" anchor="0 0" position="0 0">'
      + '<param name="scale" value="1 1"><keyframeAnimation>'
      + '<keyframe time="bad" curve="linear" value="1 1"/>'
      + '<keyframe time="also-bad" curve="linear" value="2 2"/>'
      + '</keyframeAnimation></param></adjust-transform></title>',
    );
    const plan = parseFcpxml(xml);
    expect(plan.unsupported.some((note) => /Title .*unreadable transform keyframes/i.test(note))).toBe(true);
    expect(importedTitle(xml).transformKeyframes).toBeUndefined();
  });

  it('round-trips a paired eased curve between its sample frames', () => {
    const source = titleEditor({
      motionScaleX: sanitizeMotion([
        { frame: 0, value: 1, easing: 'easeInOut' },
        { frame: 10, value: 9 },
      ]),
      motionScaleY: sanitizeMotion([
        { frame: 0, value: 1, easing: 'easeInOut' },
        { frame: 10, value: 9 },
      ]),
    });
    const xml = exportFcpxml(source.editor.getProject());

    const target = new EditorController();
    applyFcpxmlPlan(target, parseFcpxml(xml), new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    // easeInOut(0.2) = 0.08, so the preserved curve reads 1.64 at frame 2;
    // sampled linear pieces would read 2.6 there.
    expect(titleTextScaleAt(restored, 2)).toBeCloseTo(1.64, 9);
    expect((restored.motionScaleX?.[0] as { easing?: string } | undefined)?.easing).toBe('easeInOut');
  });

  it('reports title position keyframes without applying them', () => {
    const plain = exportFcpxml(titleEditor().editor.getProject());
    const xml = plain.replace(
      '<adjust-conform type="fit"/></title>',
      '<adjust-conform type="fit"/>'
      + '<adjust-transform scale="1 1" anchor="0 0" position="0 0">'
      + '<param name="position" value="0 0"><keyframeAnimation>'
      + '<keyframe time="0s" curve="linear" value="0 0"/>'
      + '<keyframe time="1s" curve="linear" value="10 0"/>'
      + '</keyframeAnimation></param></adjust-transform></title>',
    );
    const plan = parseFcpxml(xml);
    expect(plan.unsupported.some((note) => /Title .*position or rotation/i.test(note))).toBe(true);
    const parsed = importedTitle(xml);
    expect(parsed.transformKeyframes).toBeUndefined();

    const target = new EditorController();
    applyFcpxmlPlan(target, plan, new Map());
    const restored = target.getClips().find((clip) => clip.type === 'title')!;
    expect(restored.motionX).toBeUndefined();
    expect(restored.motionY).toBeUndefined();
  });
});

describe('FCPXML title resource and compound reporting', () => {
  it('skips the macOS Basic Title effect resource and reports the ambiguity', () => {
    const report = exportFcpxmlWithReport(titleEditor().editor.getProject());

    expect(report.xml).not.toContain('<effect id="titleBasic"');
    expect(report.xml).toContain('ref="ts1"');
    expect(report.unsupported).toHaveLength(1);
    expect(report.unsupported[0]).toMatch(/Title ".*" uses a text-style reference/);
    expect(report.unsupported[0]).toMatch(/Basic Title effect resource/);
  });

  it('reports that linked A/V groups are emitted as separate flat clips', () => {
    const editor = new EditorController();
    editor.addMedia({
      id: 'av', path: 'X:/media/av.mp4', filename: 'av.mp4', type: 'video',
      duration: 300, width: 1920, height: 1080, fileSize: 1, audioCodec: 'aac',
      addedAt: new Date().toISOString(),
    });
    editor.addClip({ assetId: 'av', trackId: 'v1', startFrame: 0, durationFrames: 30 });

    const report = exportFcpxmlWithReport(editor.getProject());
    expect(report.xml.match(/<asset-clip\b/g)).toHaveLength(2);
    expect(report.unsupported.some((note) => /linked A\/V group/i.test(note))).toBe(true);
  });

  it('exports compound clips as a nested sequence and parent ref-clip', () => {
    const editor = new EditorController();
    editor.addMedia({
      id: 'v', path: 'X:/media/clip.mp4', filename: 'clip.mp4', type: 'video',
      duration: 300, width: 1920, height: 1080, fileSize: 1,
      addedAt: new Date().toISOString(),
    });
    const clipId = editor.addClip({ assetId: 'v', trackId: 'v1', startFrame: 0, durationFrames: 30 });
    editor.nestClips([clipId], { name: 'Intro' });

    const report = exportFcpxmlWithReport(editor.getProject());
    expect(report.skippedClips).toBe(0);
    expect(report.exportedClips).toBe(1);
    expect(report.unsupported).toEqual([]);
    expect(report.xml).toContain('<media id="nest1" name="Intro">');
    expect(report.xml).toMatch(/<ref-clip ref="nest1"/);
  });
});
