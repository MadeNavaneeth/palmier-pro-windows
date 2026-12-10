/**
 * Comprehensive save/load round-trip coverage for all fields added during
 * the upstream sync (R1–R5). Every optional field on Clip, TimelineMarker,
 * Track, and MediaAsset must survive serialize → deserialize unchanged.
 *
 * A field lost here means silent data loss when a user saves and reopens
 * their project -- the worst kind of bug because it looks fine until the
 * next session.
 */

import { describe, it, expect } from 'vitest';
import { EditorController } from './controller';

describe('project round-trip: all fields survive save/load', () => {
  it('round-trips titles with full styling', () => {
    const ctrl = new EditorController();
    ctrl.addTitleClip({ trackId: 'v1', text: 'Test', startFrame: 10, durationFrames: 30 });
    ctrl.copySettingsSnapshot; // no-op, just accessing API surface
    ctrl.applyClipProperties(ctrl.getClips().map((c) => c.id), 'Style', (d) => {
      d.titleColor = '#ff5500';
      d.titleSizeRatio = 0.15;
      d.titleBold = true;
      d.titleFontFamily = 'Georgia';
      d.titleAlign = 'left';
      d.titleBackgroundColor = '#00000090';
      d.titleStrokeWidth = 3;
      d.titleStrokeColor = '#222222';
      return true;
    });

    const json = ctrl.serialize();
    const restored = new EditorController(JSON.parse(json));

    expect(restored.getClips()).toHaveLength(1);
    const clip = restored.getClips()[0];
    expect(clip.text).toBe('Test');
    expect(clip.titleColor).toBe('#ff5500');
    expect(clip.titleSizeRatio).toBeCloseTo(0.15);
    expect(clip.titleBold).toBe(true);
    expect(clip.titleFontFamily).toBe('Georgia');
    expect(clip.titleAlign).toBe('left');
    expect(clip.titleBackgroundColor).toBe('#00000090');
    expect(clip.titleStrokeWidth).toBe(3);
    expect(clip.titleStrokeColor).toBe('#222222');
  });

  it('round-trips speed, color grade, and pan on clips', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({
      id: 'a-v', path: '/test/v.mp4', filename: 'v.mp4', type: 'video',
      duration: 5000, fileSize: 1, addedAt: new Date().toISOString(),
    });
    const id = ctrl.addClip({ assetId: 'a-v', trackId: 'v1', startFrame: 0, durationFrames: 100 });

    ctrl.setClipSpeed(id, 2);
    ctrl.applyClipProperties([id], 'Grade', (d) => {
      d.brightness = 0.1;
      d.contrast = 1.5;
      d.saturation = 0.8;
      d.hueRotation = -30;
      d.pan = 0.6;
      return true;
    });

    const json = ctrl.serialize();
    const restored = new EditorController(JSON.parse(json));
    const clip = restored.getClips().find((c) => c.id === id)!;
    expect(clip.speed).toBe(2);
    expect(clip.pan).toBe(0.6);
    expect(clip.brightness).toBe(0.1);
    expect(clip.contrast).toBe(1.5);
    expect(clip.saturation).toBe(0.8);
    expect(clip.hueRotation).toBe(-30);
  });

  it('round-trips markers with ranges and comments', () => {
    const ctrl = new EditorController();
    ctrl.changeTimelineMarkers({
      creates: [
        { name: 'Point', startFrame: 100, color: '#ff0000' },
        { name: 'Range', startFrame: 200, durationFrames: 150, comment: 'Review this' },
      ],
    });

    const json = ctrl.serialize();
    const restored = new EditorController(JSON.parse(json));
    expect(restored.getMarkers()).toHaveLength(2);
    const range = restored.getMarkers().find((m) => m.name === 'Range')!;
    expect(range.durationFrames).toBe(150);
    expect(range.comment).toBe('Review this');
  });

  it('round-trips proxy paths on media assets', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({
      id: 'asset-proxy', path: 'D:/src/heavy.mp4', filename: 'heavy.mp4',
      type: 'video', duration: 1000, fileSize: 1, addedAt: new Date().toISOString(),
    });
    ctrl.setProxyState('asset-proxy', 'C:/proxies/heavy.mp4');

    const json = ctrl.serialize();
    const restored = new EditorController(JSON.parse(json));
    expect(restored.getMedia()[0].proxyPath).toBe('C:/proxies/heavy.mp4');
  });

  it('round-trips generatedBy metadata on media assets (upstream #570)', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({
      id: 'asset-gen', path: '/gen/image.png', filename: 'image.png',
      type: 'image', duration: 0, fileSize: 1, addedAt: new Date().toISOString(),
      generatedBy: {
        provider: 'fal', model: 'fal-ai/flux/dev', costCredits: 0.03,
        referenceImagePath: '/refs/still.png',
      },
    });
    ctrl.addMedia({
      id: 'asset-plain', path: '/vid/cam.mp4', filename: 'cam.mp4',
      type: 'video', duration: 2000, fileSize: 1, addedAt: new Date().toISOString(),
    });

    const json = ctrl.serialize();
    const restored = new EditorController(JSON.parse(json));

    const genAsset = restored.getMedia().find((m) => m.id === 'asset-gen')!;
    expect(genAsset.generatedBy).toEqual({
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      costCredits: 0.03,
      referenceImagePath: '/refs/still.png',
    });

    const plainAsset = restored.getMedia().find((m) => m.id === 'asset-plain')!;
    expect(plainAsset.generatedBy).toBeUndefined();
  });

  it('round-trips every field added by the 2026-08 styling/motion/crop/bake passes', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({
      id: 'a-v', path: '/test/v.mp4', filename: 'v.mp4', type: 'video',
      duration: 5000, fileSize: 1, addedAt: new Date().toISOString(),
    });

    // Advanced title styles (bake layer + #330/#507)
    const titleId = ctrl.addTitleClip({
      trackId: 'v1', text: 'Styled', startFrame: 0, durationFrames: 60,
    });
    ctrl.applyClipProperties([titleId], 'Style', (d) => {
      d.titleFillMode = 'footage';
      d.titleBlurRadius = 5;
      d.titleTiltXDeg = -12;
      d.titleTiltYDeg = 18;
      d.titleBackgroundPadding = 22;
      d.titleLineSpacing = 9;
      d.titleFontCase = 'upper';
      d.titleTracking = 14;
      d.titleShadowEnabled = true;
      d.titleShadowColor = '#11223344';
      d.titleShadowOffsetX = 6;
      d.titleShadowOffsetY = 3;
      d.titleShadowBlur = 15;
      return true;
    });

    // Static crop (#568) and position motion (keyframes v1)
    const videoId = ctrl.addClip({ assetId: 'a-v', trackId: 'v1', startFrame: 100, durationFrames: 120 });
    ctrl.applyClipProperties([videoId], 'Crop+Motion', (d) => {
      d.crop = { left: 0.1, right: 0.15, top: 0, bottom: 0.05 };
      d.motionX = [{ frame: 0, value: 100 }, { frame: 45, value: 400 }];
      d.motionY = [{ frame: 10, value: 50 }, { frame: 80, value: 20 }];
      return true;
    });

    const json = ctrl.serialize();
    const restored = new EditorController(JSON.parse(json));

    const restoredTitle = restored.getClips().find((c) => c.id === titleId)!;
    expect(restoredTitle.titleFillMode).toBe('footage');
    expect(restoredTitle.titleBlurRadius).toBe(5);
    expect(restoredTitle.titleTiltXDeg).toBe(-12);
    expect(restoredTitle.titleTiltYDeg).toBe(18);
    expect(restoredTitle.titleBackgroundPadding).toBe(22);
    expect(restoredTitle.titleLineSpacing).toBe(9);
    expect(restoredTitle.titleFontCase).toBe('upper');
    expect(restoredTitle.titleTracking).toBe(14);
    expect(restoredTitle.titleShadowEnabled).toBe(true);
    expect(restoredTitle.titleShadowColor).toBe('#11223344');
    expect(restoredTitle.titleShadowOffsetX).toBe(6);
    expect(restoredTitle.titleShadowOffsetY).toBe(3);
    expect(restoredTitle.titleShadowBlur).toBe(15);

    const restoredVideo = restored.getClips().find((c) => c.id === videoId)!;
    expect(restoredVideo.crop).toEqual({ left: 0.1, right: 0.15, top: 0, bottom: 0.05 });
    expect(restoredVideo.motionX).toEqual([{ frame: 0, value: 100 }, { frame: 45, value: 400 }]);
    expect(restoredVideo.motionY).toEqual([{ frame: 10, value: 50 }, { frame: 80, value: 20 }]);

    // A second round-trip must be byte-stable (no serialization drift).
    const second = JSON.parse(restored.serialize());
    expect(second).toEqual(JSON.parse(json));
  });

  it('round-trips variable-font axes and narrows hostile values on load (#50)', () => {
    const ctrl = new EditorController();
    const titleId = ctrl.addTitleClip({
      trackId: 'v1', text: 'Heavy', startFrame: 0, durationFrames: 60,
    });
    ctrl.applyClipProperties([titleId], 'Style', (d) => {
      d.titleVariationWght = 800;
      d.titleVariationWdth = 75;
      d.titleVariationSlnt = -12;
      d.titleVariationItal = 1;
      return true;
    });

    const json = ctrl.serialize();
    const restored = new EditorController(JSON.parse(json));
    const restoredTitle = restored.getClips().find((c) => c.id === titleId)!;
    expect(restoredTitle.titleVariationWght).toBe(800);
    expect(restoredTitle.titleVariationWdth).toBe(75);
    expect(restoredTitle.titleVariationSlnt).toBe(-12);
    expect(restoredTitle.titleVariationItal).toBe(1);

    // Hostile or default-valued axes degrade to absent on load, never throw.
    const hostile = JSON.parse(json) as ReturnType<EditorController['getProject']>;
    const hostileTitle = hostile.timeline.clips.find((c) => c.id === titleId)!;
    hostileTitle.titleVariationWght = 9999;
    hostileTitle.titleVariationWdth = 100;
    const narrowed = new EditorController(hostile);
    const narrowedTitle = narrowed.getClips().find((c) => c.id === titleId)!;
    expect(narrowedTitle.titleVariationWght).toBeUndefined();
    expect(narrowedTitle.titleVariationWdth).toBeUndefined();
    expect(narrowedTitle.titleVariationSlnt).toBe(-12);
  });
});
