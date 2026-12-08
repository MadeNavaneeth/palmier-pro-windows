import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { GenerationRequest } from './types';
import { FalProvider } from './provider-fal';
import { ReplicateProvider } from './provider-replicate';

vi.mock('electron', () => ({ app: undefined }));

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}): Response {
  const text = JSON.stringify(body);
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
    text: async () => text,
  } as Response;
}

function request(provider: string, type: 'image' | 'video' = 'image'): GenerationRequest {
  return { id: `palmier-${provider}`, provider, type, prompt: 'test' };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('generation provider cancellation contracts', () => {
  it('sends Replicate cancellation to the provider prediction id', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal('fetch', fetchMock);
    const provider = new ReplicateProvider();
    provider.configure('replicate-key');

    await provider.cancel('prediction-from-provider');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.replicate.com/v1/predictions/prediction-from-provider/cancel',
      {
        method: 'POST',
        headers: { 'Authorization': 'Bearer replicate-key' },
      },
    );
  });

  it('surfaces a rejected Replicate cancel instead of claiming it succeeded', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(
      { error: 'cannot cancel' },
      { ok: false, status: 409 },
    )));
    const provider = new ReplicateProvider();
    provider.configure('replicate-key');

    await expect(provider.cancel('prediction-1')).rejects.toThrow(
      'Replicate cancel failed (409)',
    );
  });

  it('captures each provider job id as soon as submission returns', async () => {
    const cases = [
      {
        provider: new ReplicateProvider(),
        request: request('replicate'),
        response: { id: 'replicate-provider-id' },
        expected: 'replicate-provider-id',
      },
      {
        provider: new FalProvider(),
        request: request('fal'),
        response: { request_id: 'fal-provider-id' },
        expected: 'fal-provider-id',
      },
    ];

    for (const testCase of cases) {
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(testCase.response)));
      testCase.provider.configure('key');
      const controller = new AbortController();
      let captured!: (id: string) => void;
      const capturedPromise = new Promise<string>((resolve) => { captured = resolve; });
      const generation = testCase.provider.generate(
        testCase.request,
        undefined,
        {
          signal: controller.signal,
          onProviderRequest: (id) => captured(id),
        },
      );

      await expect(capturedPromise).resolves.toBe(testCase.expected);
      controller.abort();
      await expect(generation).resolves.toMatchObject({ status: 'failed' });
    }
  });

  it('declares fal local-only instead of faking remote cancellation', () => {
    expect(new ReplicateProvider().cancellationSupport).toBe('remote');
    expect(new FalProvider().cancellationSupport).toBe('local-only');
  });

  it('publishes only the sourced per-model duration limits', () => {
    const fal = new FalProvider();
    expect(fal.getModelDurationLimits('fal-ai/kling-video/v1/standard/text-to-video'))
      .toEqual({ kind: 'enum', values: [5, 10] });
    // The renamed fal minimax successor publishes no duration input or
    // limit in its live schema, so none is encoded for it.
    expect(fal.getModelDurationLimits('fal-ai/minimax/video-01')).toBeUndefined();

    const replicate = new ReplicateProvider();
    expect(replicate.getModelDurationLimits('minimax/video-01'))
      .toEqual({ kind: 'range', maxSeconds: 6 });
  });

  it('sends the Kling duration as a string enum value, and omits duration when not requested', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return jsonResponse({}, { ok: false, status: 422 });
    }));
    const provider = new FalProvider();
    provider.configure('fal-key');

    const kling = { model: 'fal-ai/kling-video/v1/standard/text-to-video' };
    await provider.generate({
      id: 'kling-10', provider: 'fal', type: 'video', prompt: 'test',
      durationSeconds: 10, extra: kling,
    });
    await provider.generate({
      id: 'kling-omitted', provider: 'fal', type: 'video', prompt: 'test', extra: kling,
    });

    expect(bodies).toHaveLength(2);
    const withDuration = JSON.parse(bodies[0]!) as { duration: unknown };
    expect(withDuration.duration).toBe('10');
    expect(typeof withDuration.duration).toBe('string');
    // Omitted stays omitted, so fal applies its own default ("5").
    expect(JSON.parse(bodies[1]!)).not.toHaveProperty('duration');
  });

  it('publishes only the live-verified catalog ids (2026-12-06)', () => {
    const fal = new FalProvider();
    expect(fal.getModels('image')).toEqual([
      'fal-ai/flux/dev',
      'fal-ai/flux/schnell',
      'fal-ai/flux-pro/v1.1',
      'fal-ai/ideogram/v2',
      'fal-ai/recraft/v3/text-to-image',
    ]);
    expect(fal.getModels('video')).toEqual([
      'fal-ai/kling-video/v1/standard/text-to-video',
      'fal-ai/minimax/video-01',
    ]);

    const replicate = new ReplicateProvider();
    expect(replicate.getModels('image')).toEqual([
      'stability-ai/sdxl:latest',
      'black-forest-labs/flux-schnell',
      'black-forest-labs/flux-dev',
      'stability-ai/stable-diffusion-3',
    ]);
    expect(replicate.getModels('video')).toEqual(['minimax/video-01']);
    // The :latest audio ids are unchanged pending an authenticated check.
    expect(replicate.getModels('audio')).toEqual([
      'meta/musicgen:latest',
      'suno-ai/bark:latest',
    ]);

    const dead = [
      'fal-ai/stable-diffusion-v3-medium',
      'fal-ai/luma-dream-machine',
      'fal-ai/wan/v2.1/text-to-video',
      'fal-ai/recraft/v3',
      'fal-ai/minimax-video/video-01',
      'adirik/realvisxl-v3-multi-controlnet-lora',
      'stability-ai/stable-video-diffusion:latest',
      'luma/dream-machine',
    ];
    const live = [
      ...fal.getModels('image'), ...fal.getModels('video'),
      ...replicate.getModels('image'), ...replicate.getModels('video'), ...replicate.getModels('audio'),
    ];
    for (const id of dead) expect(live, `${id} must not be catalogued`).not.toContain(id);
  });

  it('publishes capability metadata only where the payload behavior supports it', () => {
    const fal = new FalProvider();
    // Image requests carry image_url for these; video requests refuse any
    // reference before submission.
    expect(fal.getModelCapabilities('fal-ai/flux/dev')).toEqual({
      input: ['text', 'image'], output: ['image'],
    });
    expect(fal.getModelCapabilities('fal-ai/kling-video/v1/standard/text-to-video')).toEqual({
      input: ['text'], output: ['video'], description: 'Text-to-video; 5s or 10s duration.',
    });
    expect(fal.getModelCapabilities('fal-ai/minimax/video-01')).toEqual({
      input: ['text'], output: ['video'], description: 'Text-to-video; prompt only.',
    });
    // Recraft's live schema has no image_url, so it is not advertised as
    // accepting one.
    expect(fal.getModelCapabilities('fal-ai/recraft/v3/text-to-image')).toEqual({
      input: ['text'], output: ['image'], description: 'Text-to-image; no reference image input.',
    });

    const replicate = new ReplicateProvider();
    expect(replicate.getModelCapabilities('stability-ai/sdxl:latest')).toEqual({
      input: ['text', 'image'], output: ['image'],
    });
    expect(replicate.getModelCapabilities('minimax/video-01')).toEqual({
      input: ['text'], output: ['video'], description: 'Text-to-video; 6-second clips.',
    });
    expect(replicate.getModelCapabilities('meta/musicgen:latest')).toEqual({
      input: ['text'], output: ['audio'],
    });
  });

  it('has metadata for every catalogued model and none for an unknown one', () => {
    const providers = [new FalProvider(), new ReplicateProvider()];
    for (const provider of providers) {
      for (const type of ['image', 'video', 'audio'] as const) {
        for (const model of provider.getModels(type)) {
          const capabilities = provider.getModelCapabilities(model);
          expect(capabilities, `${provider.id} ${model}`).toBeDefined();
          expect(capabilities?.output, `${provider.id} ${model} output`).toContain(type);
        }
      }
      expect(provider.getModelCapabilities('not-a-model')).toBeUndefined();
    }
  });

  it('sends the recraft successor only supported keys (no negative_prompt)', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return jsonResponse({}, { ok: false, status: 422 });
    }));
    const provider = new FalProvider();
    provider.configure('fal-key');

    await provider.generate({
      id: 'recraft-plain', provider: 'fal', type: 'image', prompt: 'a red panda',
      width: 1024, height: 1024, negativePrompt: 'blurry',
      durationSeconds: 5,
      extra: { model: 'fal-ai/recraft/v3/text-to-image' },
    });

    expect(bodies).toHaveLength(1);
    const payload = JSON.parse(bodies[0]!) as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(['prompt', 'image_size']);
    expect(payload).not.toHaveProperty('negative_prompt');
    expect(payload).not.toHaveProperty('image_url');
    expect(payload).not.toHaveProperty('duration');
  });

  it('sends the fal minimax successor only the prompt (its schema has no other adapter fields)', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return jsonResponse({}, { ok: false, status: 422 });
    }));
    const provider = new FalProvider();
    provider.configure('fal-key');

    await provider.generate({
      id: 'minimax-plain', provider: 'fal', type: 'video', prompt: 'a cat',
      width: 1280, height: 720, negativePrompt: 'blurry',
      durationSeconds: 6,
      extra: { model: 'fal-ai/minimax/video-01' },
    });

    expect(bodies).toHaveLength(1);
    // durationSeconds is ignored for this model: its live schema accepts
    // only prompt, prompt_optimizer and enable_safety_checker.
    expect(JSON.parse(bodies[0]!)).toEqual({ prompt: 'a cat' });
  });
});

/**
 * What each provider actually receives. A reference arrives as a local path and
 * must leave as a data URI in the field that provider documents as an image
 * input; a model that reads none is refused before the submission rather than
 * sent a request that would come back with an unrelated image.
 */
describe('reference images on the wire', () => {
  const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );
  const DATA_URI = `data:image/png;base64,${ONE_PIXEL_PNG.toString('base64')}`;

  let tmpDir: string;
  let referencePath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-provider-ref-'));
    referencePath = path.join(tmpDir, 'reference.png');
    await fs.writeFile(referencePath, ONE_PIXEL_PNG);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** Records the submitted body, then refuses so the adapter stops there. */
  function stubbedSubmit(): { bodies: string[] } {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return {
        ok: false,
        status: 422,
        json: async () => ({}),
        text: async () => 'provider rejected the request',
      } as Response;
    }));
    return { bodies };
  }

  function fal(): FalProvider {
    const provider = new FalProvider();
    provider.configure('fal-key');
    return provider;
  }

  function replicate(): ReplicateProvider {
    const provider = new ReplicateProvider();
    provider.configure('replicate-key');
    return provider;
  }

  it('sends fal a data URI in image_url, never the local path', async () => {
    const { bodies } = stubbedSubmit();

    await fal().generate({
      id: 'ref-fal',
      provider: 'fal',
      type: 'image',
      prompt: 'the same harbour at night',
      referenceImagePath: referencePath,
    });

    expect(bodies).toHaveLength(1);
    const payload = JSON.parse(bodies[0]!) as { prompt: string; image_url: string };
    expect(payload.prompt).toBe('the same harbour at night');
    expect(payload.image_url).toBe(DATA_URI);
    expect(bodies[0]).not.toContain(referencePath);
  });

  it('sends Replicate a data URI in input.image, never the local path', async () => {
    const { bodies } = stubbedSubmit();

    await replicate().generate({
      id: 'ref-replicate',
      provider: 'replicate',
      type: 'image',
      prompt: 'the same harbour at night',
      referenceImagePath: referencePath,
    });

    expect(bodies).toHaveLength(1);
    const payload = JSON.parse(bodies[0]!) as { model: string; input: { image: string } };
    expect(payload.model).toBe('stability-ai/sdxl:latest');
    expect(payload.input.image).toBe(DATA_URI);
    expect(bodies[0]).not.toContain(referencePath);
  });

  it('refuses a reference on the recraft successor, whose schema has no image_url', async () => {
    const { bodies } = stubbedSubmit();

    const result = await fal().generate({
      id: 'ref-recraft',
      provider: 'fal',
      type: 'image',
      prompt: 'the same harbour at night',
      referenceImagePath: referencePath,
      extra: { model: 'fal-ai/recraft/v3/text-to-image' },
    });

    expect(result.status).toBe('failed');
    expect(result.error).toContain('fal-ai/recraft/v3/text-to-image accepts no reference image');
    expect(bodies).toHaveLength(0);
  });

  it('refuses a reference on the fal minimax successor before submitting, whatever the request type', async () => {
    const { bodies } = stubbedSubmit();

    // An image-typed request must refuse too: encoding alone accepts it for
    // image requests, and the URI would then be discarded into a
    // prompt-only submission that silently ignores the reference.
    for (const type of ['video', 'image'] as const) {
      const result = await fal().generate({
        id: `ref-minimax-fal-${type}`,
        provider: 'fal',
        type,
        prompt: 'slow push in',
        referenceImagePath: referencePath,
        extra: { model: 'fal-ai/minimax/video-01' },
      });

      expect(result.status).toBe('failed');
      expect(result.error).toContain('fal-ai/minimax/video-01 is text-to-video only');
    }
    expect(bodies).toHaveLength(0);
  });

  it.each([
    {
      label: 'fal',
      generate: (reference: string) => fal().generate({
        id: 'ref-fal-video',
        provider: 'fal',
        type: 'video',
        prompt: 'slow push in',
        referenceImagePath: reference,
      }),
      reason: /fal\.ai fal-ai\/kling-video\/v1\/standard\/text-to-video generates video from text only/,
    },
    {
      label: 'Replicate',
      generate: (reference: string) => replicate().generate({
        id: 'ref-replicate-video',
        provider: 'replicate',
        type: 'video',
        prompt: 'slow push in',
        referenceImagePath: reference,
      }),
      reason: /Replicate minimax\/video-01 generates video from text only/,
    },
  ])('refuses a reference on a $label video model before submitting', async ({ generate, reason }) => {
    const { bodies } = stubbedSubmit();

    const result = await generate(referencePath);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(reason);
    expect(result.error).toContain('would be ignored');
    expect(bodies).toHaveLength(0);
  });

  it('sends byte-identical requests when no reference is supplied', async () => {
    const cases: Array<{ expected: string; run: () => Promise<unknown> }> = [
      {
        expected: '{"prompt":"test"}',
        run: () => fal().generate({ id: 'plain-fal', provider: 'fal', type: 'image', prompt: 'test' }),
      },
      {
        expected: '{"model":"stability-ai/sdxl:latest","input":{"prompt":"test"}}',
        run: () => replicate().generate({ id: 'plain-replicate', provider: 'replicate', type: 'image', prompt: 'test' }),
      },
    ];

    for (const testCase of cases) {
      const { bodies } = stubbedSubmit();
      await testCase.run();
      expect(bodies).toEqual([testCase.expected]);
    }
  });
});
