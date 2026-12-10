import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaProbeResult } from '../../main/ipc/media';
import type { MediaAsset } from '../../shared/types/project';
import { EditorController } from '../../shared/editor/controller';
import {
  GENERATE_PANEL_DEFAULT_HEIGHT,
  GENERATE_PANEL_MIN_HEIGHT,
  clampGeneratePanelHeight,
  fetchUsableProviders,
  generatePanelHeightForKey,
  generatePanelMaxHeight,
  generatedMediaAssetFromProbe,
  generationStartRequest,
  groupModelsByCapability,
  referenceImageChoices,
} from './GeneratePanel';

const probe: MediaProbeResult = {
  path: 'C:/generated/clip.mp4',
  filename: 'clip.mp4',
  type: 'video',
  duration: 5,
  fileSize: 1,
};

function asset(id: string, type: MediaAsset['type'], filename: string): MediaAsset {
  return {
    id,
    path: `C:/library/${filename}`,
    filename,
    type,
    duration: 0,
    fileSize: 1,
    addedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('GenerateDialog generated asset import', () => {
  it('carries provenance into the imported library asset', () => {
    const asset = generatedMediaAssetFromProbe(probe, {
      provider: 'test-provider',
      model: 'test-model',
    }, 30);
    const editor = new EditorController();
    editor.importMediaAssets([asset]);

    expect(asset.duration).toBe(150);
    expect(editor.getMedia()[0].generatedBy).toEqual({
      provider: 'test-provider',
      model: 'test-model',
    });
  });

  it('preserves a supplied cost and omits an unavailable or invalid cost', () => {
    const withCost = generatedMediaAssetFromProbe(probe, {
      provider: 'test-provider',
      model: 'test-model',
      costCredits: 12.5,
    }, 30);
    const withoutCost = generatedMediaAssetFromProbe(probe, {
      provider: 'test-provider',
      model: 'test-model',
      costCredits: Number.NaN,
    }, 30);

    expect(withCost.generatedBy?.costCredits).toBe(12.5);
    expect(withoutCost.generatedBy).not.toHaveProperty('costCredits');
  });

  it('records the reference image in provenance and omits an unselected one', () => {
    const attached = generatedMediaAssetFromProbe(probe, {
      provider: 'test-provider',
      model: 'test-model',
      referenceImagePath: 'C:/library/still.png',
    }, 30);
    const cleared = generatedMediaAssetFromProbe(probe, {
      provider: 'test-provider',
      model: 'test-model',
      referenceImagePath: '   ',
    }, 30);

    expect(attached.generatedBy?.referenceImagePath).toBe('C:/library/still.png');
    expect(cleared.generatedBy).not.toHaveProperty('referenceImagePath');
  });
});

describe('GenerateDialog model grouping', () => {
  it('keeps the flat catalog when no model has metadata', () => {
    const models = ['m1', 'm2'];
    expect(groupModelsByCapability(models, undefined))
      .toEqual([{ label: '', models }]);
    expect(groupModelsByCapability(models, {}))
      .toEqual([{ label: '', models }]);
    // Entries only for models outside this type change nothing either.
    expect(groupModelsByCapability(models, { other: { input: ['text'] } }))
      .toEqual([{ label: '', models }]);
  });

  it('groups by documented input capability, preserving catalog order', () => {
    expect(groupModelsByCapability(
      ['txt2img', 'img2img', 'txt2video'],
      {
        txt2img: { input: ['text'], output: ['image'] },
        img2img: { input: ['text', 'image'], output: ['image'] },
        txt2video: { input: ['text'], output: ['video'] },
      },
    )).toEqual([
      { label: 'Text only', models: ['txt2img', 'txt2video'] },
      { label: 'Text + image', models: ['img2img'] },
    ]);
  });

  it('keeps an omitted input list unknown and reserves Text only for an explicit one', () => {
    expect(groupModelsByCapability(
      ['described-only', 'undocumented', 'text-only'],
      {
        'described-only': { description: 'No input list published.' },
        'text-only': { input: ['text'] },
      },
    )).toEqual([
      { label: 'Other', models: ['described-only', 'undocumented'] },
      { label: 'Text only', models: ['text-only'] },
    ]);
  });
});

describe('GenerateDialog reference image selection', () => {
  const still = asset('img-1', 'image', 'still.png');
  const clip = asset('vid-1', 'video', 'clip.mp4');
  const song = asset('aud-1', 'audio', 'song.wav');

  it('offers only library images, in library order', () => {
    expect(referenceImageChoices([clip, still, song])).toEqual([still]);
    expect(referenceImageChoices([])).toEqual([]);
  });

  it('sends the chosen asset path on generate and omits it once cleared', () => {
    const state = {
      type: 'image' as const,
      prompt: 'a quiet harbour at dusk',
      providerId: 'fal',
      modelId: 'fal-ai/flux/dev',
      durationSeconds: 5,
    };

    const attached = generationStartRequest({ ...state, referenceImagePath: still.path });
    expect(attached.referenceImagePath).toBe(still.path);
    expect(attached).toMatchObject({ type: 'image', prompt: state.prompt, provider: 'fal' });

    const cleared = generationStartRequest({ ...state, referenceImagePath: '' });
    // Byte-identical to a run from before the field existed: the key is absent.
    expect(cleared).not.toHaveProperty('referenceImagePath');
    expect(cleared).toEqual({
      type: 'image',
      prompt: state.prompt,
      provider: 'fal',
      extra: { model: 'fal-ai/flux/dev' },
    });
  });

  it('never sends a reference for a type whose models read no image', () => {
    const request = generationStartRequest({
      type: 'video',
      prompt: 'slow push in',
      providerId: 'fal',
      modelId: 'fal-ai/kling-video/v1/standard/text-to-video',
      durationSeconds: 8,
      referenceImagePath: still.path,
    });

    expect(request).not.toHaveProperty('referenceImagePath');
    expect(request).toEqual({
      type: 'video',
      prompt: 'slow push in',
      provider: 'fal',
      extra: { model: 'fal-ai/kling-video/v1/standard/text-to-video' },
      durationSeconds: 8,
    });
  });
});

describe('clampGeneratePanelHeight (upstream PR #559 docking)', () => {
  it('keeps heights inside the minimum and the container-relative maximum', () => {
    // 1000px container -> max 700: the grid above always keeps >= 30%.
    expect(clampGeneratePanelHeight(200, 1000)).toBe(200);
    expect(clampGeneratePanelHeight(10_000, 1000)).toBe(700);
    expect(clampGeneratePanelHeight(1, 1000)).toBe(GENERATE_PANEL_MIN_HEIGHT);
  });

  it('falls back to a fixed maximum when the container height is unknown', () => {
    expect(clampGeneratePanelHeight(10_000)).toBe(480);
    expect(clampGeneratePanelHeight(10_000, 0)).toBe(480);
  });

  it('never lets the maximum drop below the minimum in a tiny container', () => {
    expect(clampGeneratePanelHeight(10_000, 100)).toBe(GENERATE_PANEL_MIN_HEIGHT);
  });

  it('clamps the default height on open/reset in a short column', () => {
    // 1024x680-scale media column (~330px): the 320px default (the same
    // value the double-click reset restores) must clamp to the 70% bound
    // so the headers and grid above keep their share.
    expect(clampGeneratePanelHeight(GENERATE_PANEL_DEFAULT_HEIGHT, 330)).toBe(230);
  });

  it('re-clamps the same height when the container shrinks (resize)', () => {
    // Height state is untouched by a container resize; the effective
    // height follows the container through the clamp on every render.
    expect(clampGeneratePanelHeight(GENERATE_PANEL_DEFAULT_HEIGHT, 1000)).toBe(320);
    expect(clampGeneratePanelHeight(GENERATE_PANEL_DEFAULT_HEIGHT, 400)).toBe(280);
    expect(clampGeneratePanelHeight(GENERATE_PANEL_DEFAULT_HEIGHT, 300)).toBe(210);
  });

  it('returns the default height for non-finite values', () => {
    expect(clampGeneratePanelHeight(Number.NaN, 1000)).toBe(GENERATE_PANEL_DEFAULT_HEIGHT);
    expect(clampGeneratePanelHeight(Number.POSITIVE_INFINITY, 1000)).toBe(GENERATE_PANEL_DEFAULT_HEIGHT);
  });
});
describe('generatePanelMaxHeight / separator keyboard resize', () => {
  it('exposes the same bound the clamp uses', () => {
    expect(generatePanelMaxHeight(0)).toBe(480);
    expect(generatePanelMaxHeight(1000)).toBe(700);
    expect(generatePanelMaxHeight(100)).toBe(GENERATE_PANEL_MIN_HEIGHT);
    expect(clampGeneratePanelHeight(10_000, 1000)).toBe(generatePanelMaxHeight(1000));
  });

  it('steps by the key step (large with Shift) through the clamp', () => {
    expect(generatePanelHeightForKey('ArrowUp', false, 320, 1000)).toBe(336);
    expect(generatePanelHeightForKey('ArrowDown', false, 320, 1000)).toBe(304);
    expect(generatePanelHeightForKey('ArrowUp', true, 320, 1000)).toBe(384);
    expect(generatePanelHeightForKey('ArrowDown', false, GENERATE_PANEL_MIN_HEIGHT, 1000))
      .toBe(GENERATE_PANEL_MIN_HEIGHT);
    expect(generatePanelHeightForKey('ArrowUp', false, 700, 1000)).toBe(700);
  });

  it('jumps to the bounds on Home/End, clamped by the container', () => {
    expect(generatePanelHeightForKey('Home', false, 320, 330)).toBe(GENERATE_PANEL_MIN_HEIGHT);
    expect(generatePanelHeightForKey('End', false, 320, 330)).toBe(230);
    expect(generatePanelHeightForKey('End', false, 320, 0)).toBe(480);
  });

  it('ignores keys the separator does not handle (they keep propagating)', () => {
    // The handled set is exactly {ArrowUp, ArrowDown, Home, End}: those
    // are the keys the view preventDefaults + stopPropagation()s so the
    // window shortcut listener never sees them (it ignores
    // defaultPrevented). Everything else must stay null here.
    for (const key of ['a', 'Tab', 'ArrowLeft', 'ArrowRight', 'Enter', ' ']) {
      expect(generatePanelHeightForKey(key, false, 320, 1000)).toBeNull();
    }
    for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End']) {
      expect(generatePanelHeightForKey(key, false, 320, 1000)).not.toBeNull();
    }
  });
});

describe('fetchUsableProviders (provider refresh on open)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubProviders(providers: () => Promise<unknown>) {
    vi.stubGlobal('window', {
      palmier: { generation: { providers } },
    });
  }

  const row = (id: string, configured: boolean, supportedTypes: string[]) =>
    ({ id, configured, supportedTypes });

  it('returns only configured providers supporting the type', async () => {
    stubProviders(async () => ({
      success: true,
      providers: [
        row('fal', true, ['image', 'video']),
        row('replicate', false, ['image']),
        row('local', true, ['audio']),
      ],
    }));

    const usable = await fetchUsableProviders('image');
    expect(usable?.map((p) => p.id)).toEqual(['fal']);
  });

  it('reflects a newly configured provider when refetched on reopen', async () => {
    // Key saved in Settings after MediaBin mounted: the first fetch sees
    // no configured provider, the reopen fetch returns the saved row.
    stubProviders(async () => ({
      success: true,
      providers: [row('fal', false, ['image'])],
    }));
    expect(await fetchUsableProviders('image')).toEqual([]);

    stubProviders(async () => ({
      success: true,
      providers: [row('fal', true, ['image'])],
    }));
    expect((await fetchUsableProviders('image'))?.map((p) => p.id)).toEqual(['fal']);
  });

  it('returns null when the IPC call fails so the old list is kept', async () => {
    stubProviders(async () => {
      throw new Error('ipc down');
    });
    expect(await fetchUsableProviders('image')).toBeNull();
  });
});
