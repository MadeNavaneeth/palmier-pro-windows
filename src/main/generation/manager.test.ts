/**
 * Coverage for the generation manager (PR #406 registry family): provider
 * resolution, the configured-key gate, failure-as-result semantics, and the
 * timeout that cancels the underlying request. Providers here are fakes —
 * the real ones hit network APIs.
 */
import { describe, it, expect, vi } from 'vitest';
import type {
  GenerationExecutionContext,
  GenerationModelCapabilities,
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
} from './types';
import {
  cancelGeneration,
  setGenerationProviders,
  configuredProvidersFor,
  listGenerationProviders,
  modelCapabilitiesFor,
  runGeneration,
  GenerationTimeoutError,
  GenerationDurationLimitError,
  validateGenerationDuration,
} from './manager';

function fakeProvider(overrides: Partial<GenerationProvider> = {}): GenerationProvider {
  return {
    id: 'fake',
    name: 'Fake',
    supportedTypes: ['image', 'video', 'audio'],
    isConfigured: () => true,
    configure: () => {},
    getModels: () => ['fake-model-1'],
    generate: async (request: GenerationRequest): Promise<GenerationResult> => ({
      id: request.id,
      status: 'completed',
      outputPath: `C:/cache/${request.id}.mp4`,
    }),
    cancel: async () => {},
    ...overrides,
  };
}

/** Restore an empty registry after each test (manager keeps module state). */
afterEach(() => setGenerationProviders([]));

describe('generation manager (#406 registry)', () => {
  it('resolves only configured providers supporting the requested type', () => {
    const keyedVideo = fakeProvider({ id: 'keyed-video', supportedTypes: ['video'] });
    const unconfigured = fakeProvider({
      id: 'unconfigured',
      supportedTypes: ['video'],
      isConfigured: () => false,
    });
    const audioOnly = fakeProvider({ id: 'audio-only', supportedTypes: ['audio'] });
    setGenerationProviders([keyedVideo, unconfigured, audioOnly]);

    const resolved = configuredProvidersFor('video');
    expect(resolved).toEqual([keyedVideo]);
    expect(configuredProvidersFor('audio')).toEqual([audioOnly]);
  });

  it('rejects before submitting when the provider has no key', async () => {
    const generate = vi.fn();
    setGenerationProviders([fakeProvider({ id: 'locked', isConfigured: () => false, generate })]);

    await expect(runGeneration({ type: 'image', prompt: 'x', provider: 'locked' }))
      .rejects.toThrow(/no API key/);
    expect(generate).not.toHaveBeenCalled();
  });

  it('converts a provider throw into a failed result instead of rejecting', async () => {
    setGenerationProviders([
      fakeProvider({
        id: 'boom',
        generate: async () => { throw new Error('provider exploded'); },
      }),
    ]);

    const result = await runGeneration({ type: 'image', prompt: 'x', provider: 'boom' });
    expect(result.status).toBe('failed');
    expect(result.error).toContain('provider exploded');
  });

  it('times out with the provider id and reports terminal progress', async () => {
    const cancel = vi.fn(async () => {});
    let release!: (r: GenerationResult) => void;
    let captured!: () => void;
    const providerRequestCaptured = new Promise<void>((resolve) => { captured = resolve; });
    const onProgress = vi.fn();
    setGenerationProviders([
      fakeProvider({
        id: 'slow',
        generate: (_request, _onProgress, execution) => {
          execution?.onProviderRequest('remote-timeout-id');
          captured();
          return new Promise<GenerationResult>((resolve) => { release = resolve; });
        },
        cancel,
      }),
    ]);

    const pending = runGeneration(
      { type: 'video', prompt: 'x', provider: 'slow' },
      { timeoutMs: 25, onProgress },
    );
    await providerRequestCaptured;
    await expect(pending).rejects.toBeInstanceOf(GenerationTimeoutError);
    expect(cancel).toHaveBeenCalledWith('remote-timeout-id');
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      percent: 100,
    }));
    release({ id: 'late', status: 'completed' });
    await Promise.resolve();
  });

  it('cancels with the provider request id and drops the late result', async () => {
    const cancel = vi.fn(async () => {});
    let release!: (result: GenerationResult) => void;
    let captured!: () => void;
    const providerRequestCaptured = new Promise<void>((resolve) => { captured = resolve; });
    let localRequestId = '';
    setGenerationProviders([
      fakeProvider({
        id: 'remote-cancel',
        generate: (_request, _onProgress, execution) => {
          execution?.onProviderRequest('prediction-from-provider');
          captured();
          return new Promise<GenerationResult>((resolve) => { release = resolve; });
        },
        cancel,
      }),
    ]);

    const pending = runGeneration(
      { type: 'image', prompt: 'x', provider: 'remote-cancel' },
      { onStart: (id) => { localRequestId = id; } },
    );
    await providerRequestCaptured;

    await expect(cancelGeneration(localRequestId)).resolves.toEqual({
      success: true,
      remoteCancellation: 'confirmed',
    });
    expect(cancel).toHaveBeenCalledWith('prediction-from-provider');
    expect(cancel).not.toHaveBeenCalledWith(localRequestId);
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });

    release({ id: localRequestId, status: 'completed', outputPath: 'late-output' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(cancelGeneration(localRequestId)).resolves.toMatchObject({
      success: true,
      remoteCancellation: 'not-found',
    });
  });

  it('keeps submission alive to capture an id when cancellation wins the race', async () => {
    const cancel = vi.fn(async () => {});
    let release!: (result: GenerationResult) => void;
    let started!: () => void;
    let execution!: GenerationExecutionContext;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    let localRequestId = '';
    setGenerationProviders([
      fakeProvider({
        id: 'submission-race',
        generate: (_request, _onProgress, currentExecution) => {
          execution = currentExecution!;
          started();
          return new Promise<GenerationResult>((resolve) => { release = resolve; });
        },
        cancel,
      }),
    ]);

    const pending = runGeneration(
      { type: 'image', prompt: 'x', provider: 'submission-race' },
      { onStart: (id) => { localRequestId = id; } },
    );
    await providerStarted;
    await expect(cancelGeneration(localRequestId)).resolves.toMatchObject({
      remoteCancellation: 'pending',
    });
    expect(execution.signal.aborted).toBe(false);

    execution.onProviderRequest('provider-id-after-cancel');
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledWith('provider-id-after-cancel');
    expect(execution.signal.aborted).toBe(true);
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });

    release({ id: localRequestId, status: 'completed' });
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('treats cancellation of unknown and finished jobs as a safe no-op', async () => {
    await expect(cancelGeneration('unknown')).resolves.toEqual({
      success: true,
      remoteCancellation: 'not-found',
    });

    setGenerationProviders([fakeProvider({ id: 'finished' })]);
    const result = await runGeneration({ type: 'image', prompt: 'x', provider: 'finished' });
    expect(result.status).toBe('completed');
    await expect(cancelGeneration(result.id)).resolves.toEqual({
      success: true,
      remoteCancellation: 'not-found',
    });
  });

  it('reports local-only providers honestly and does not fake a remote cancel', async () => {
    const cancel = vi.fn(async () => {});
    let captured!: () => void;
    const providerRequestCaptured = new Promise<void>((resolve) => { captured = resolve; });
    let localRequestId = '';
    setGenerationProviders([
      fakeProvider({
        id: 'local-only',
        cancellationSupport: 'local-only',
        generate: (_request, _onProgress, execution) => {
          execution?.onProviderRequest('remote-job-continues');
          captured();
          return new Promise<GenerationResult>((resolve) => {
            execution?.signal.addEventListener('abort', () => {
              resolve({ id: 'local-only', status: 'failed' });
            }, { once: true });
          });
        },
        cancel,
      }),
    ]);

    const pending = runGeneration(
      { type: 'image', prompt: 'x', provider: 'local-only' },
      { onStart: (id) => { localRequestId = id; } },
    );
    await providerRequestCaptured;
    await expect(cancelGeneration(localRequestId)).resolves.toEqual({
      success: true,
      remoteCancellation: 'unsupported',
    });
    expect(cancel).not.toHaveBeenCalled();
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });
    expect(listGenerationProviders()[0].cancellationSupport).toBe('local-only');
  });

  it('lists providers with their per-type model catalogs', () => {
    setGenerationProviders([fakeProvider({ id: 'cat', name: 'Catalog' })]);
    const listed = listGenerationProviders();

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: 'cat',
      name: 'Catalog',
      configured: true,
      models: { image: ['fake-model-1'], video: ['fake-model-1'], audio: ['fake-model-1'] },
    });
  });
});

/**
 * Per-model duration limits (#406/#411 slice): the pure check both surfaces
 * share, and the runGeneration backstop that refuses before provider.generate.
 * Fakes carry the sourced shapes (enum and range); no real provider is called.
 */
describe('per-model duration limits', () => {
  function limitedProvider(generate?: GenerationProvider['generate']) {
    return fakeProvider({
      id: 'limited',
      name: 'LimitedGen',
      getModels: () => ['enum-model', 'range-model'],
      getModelDurationLimits: (model) =>
        model === 'enum-model'
          ? { kind: 'enum', values: [5, 10] }
          : model === 'range-model'
            ? { kind: 'range', minSeconds: 2, maxSeconds: 6 }
            : undefined,
      ...(generate ? { generate } : {}),
    });
  }

  it('passes an omitted duration and models with no published limits', () => {
    const provider = limitedProvider();
    expect(validateGenerationDuration(provider, 'enum-model', undefined)).toBeUndefined();
    expect(validateGenerationDuration(provider, 'other-model', 999)).toBeUndefined();
    expect(validateGenerationDuration(provider, undefined, 999)).toBeUndefined();
  });

  it('enum limits accept listed values and refuse others, naming provider, model, limit and got value', () => {
    const provider = limitedProvider();
    expect(validateGenerationDuration(provider, 'enum-model', 5)).toBeUndefined();
    expect(validateGenerationDuration(provider, 'enum-model', 10)).toBeUndefined();
    const error = validateGenerationDuration(provider, 'enum-model', 7);
    expect(error).toContain('LimitedGen enum-model');
    expect(error).toContain('5s, 10s');
    expect(error).toContain('got 7s');
  });

  it('range limits refuse over-max and under-min, and accept at both bounds', () => {
    const provider = limitedProvider();
    expect(validateGenerationDuration(provider, 'range-model', 6)).toBeUndefined();
    expect(validateGenerationDuration(provider, 'range-model', 2)).toBeUndefined();
    expect(validateGenerationDuration(provider, 'range-model', 7)).toContain('up to 6s (got 7s)');
    expect(validateGenerationDuration(provider, 'range-model', 1)).toContain('at least 2s (got 1s)');
  });

  it('is per-model: the same duration accepted for one model is refused for another', () => {
    const provider = limitedProvider();
    expect(validateGenerationDuration(provider, 'enum-model', 6)).toBeDefined();
    expect(validateGenerationDuration(provider, 'range-model', 6)).toBeUndefined();
    expect(validateGenerationDuration(provider, 'enum-model', 10)).toBeUndefined();
    expect(validateGenerationDuration(provider, 'range-model', 10)).toBeDefined();
  });

  it('runGeneration refuses over-limit before invoking provider.generate', async () => {
    const generate = vi.fn(async (request: GenerationRequest): Promise<GenerationResult> => ({
      id: request.id,
      status: 'completed',
      outputPath: 'C:/cache/x.mp4',
    }));
    setGenerationProviders([limitedProvider(generate)]);

    const pending = runGeneration({
      type: 'video', prompt: 'x', provider: 'limited', durationSeconds: 7, extra: { model: 'enum-model' },
    });
    await expect(pending).rejects.toBeInstanceOf(GenerationDurationLimitError);
    await expect(pending).rejects.toThrow(/LimitedGen enum-model/);
    expect(generate).not.toHaveBeenCalled();
  });

  it('runGeneration resolves the catalog head when no model is named, and still refuses', async () => {
    const generate = vi.fn(async (request: GenerationRequest): Promise<GenerationResult> => ({
      id: request.id,
      status: 'completed',
      outputPath: 'C:/cache/x.mp4',
    }));
    setGenerationProviders([limitedProvider(generate)]);

    await expect(runGeneration({ type: 'video', prompt: 'x', provider: 'limited', durationSeconds: 7 }))
      .rejects.toBeInstanceOf(GenerationDurationLimitError);
    expect(generate).not.toHaveBeenCalled();
  });

  it('runGeneration passes at-limit and omitted durations through to the provider', async () => {
    const generate = vi.fn(async (request: GenerationRequest): Promise<GenerationResult> => ({
      id: request.id,
      status: 'completed',
      outputPath: 'C:/cache/x.mp4',
    }));
    setGenerationProviders([limitedProvider(generate)]);

    const atLimit = await runGeneration({
      type: 'video', prompt: 'x', provider: 'limited', durationSeconds: 10, extra: { model: 'enum-model' },
    });
    expect(atLimit.status).toBe('completed');
    const omitted = await runGeneration({
      type: 'video', prompt: 'x', provider: 'limited', extra: { model: 'enum-model' },
    });
    expect(omitted.status).toBe('completed');
    expect(generate).toHaveBeenCalledTimes(2);
  });
});

/**
 * Capability-grouped catalog metadata (#406/#411 remainder): optional
 * per-model metadata merged into the provider summary. Older adapters and
 * fakes must keep the summary shape with an empty map, and a model listed
 * under several types must merge rather than overwrite.
 */
describe('per-model capability metadata', () => {
  it('is an empty map for a provider that publishes none', () => {
    const provider = fakeProvider({ id: 'legacy' });
    expect(provider.getModelCapabilities).toBeUndefined();
    expect(modelCapabilitiesFor(provider)).toEqual({});
    setGenerationProviders([provider]);
    expect(listGenerationProviders()[0].modelCapabilities).toEqual({});
  });

  it('keys declared metadata by model and drops models the provider left undocumented', () => {
    const provider = fakeProvider({
      getModels: (type) => type === 'image' ? ['a', 'b'] : [],
      getModelCapabilities: (model) => model === 'a'
        ? { input: ['text', 'image'], output: ['image'], description: 'A.' }
        : undefined,
    });

    expect(modelCapabilitiesFor(provider)).toEqual({
      a: { input: ['text', 'image'], output: ['image'], description: 'A.' },
    });
  });

  it('merges a model listed under several types by unioning inputs and outputs', () => {
    const declarations: GenerationModelCapabilities[] = [
      { input: ['text', 'image'], output: ['image'], description: 'First.' },
      { input: ['text'], output: ['video'], description: 'Second.' },
    ];
    let next = 0;
    const provider = fakeProvider({
      getModels: (type) => type === 'image' || type === 'video' ? ['shared'] : [],
      getModelCapabilities: () => declarations[next++],
    });

    // Input and output union (deduplicated) and the first description wins.
    expect(modelCapabilitiesFor(provider)).toEqual({
      shared: {
        input: ['text', 'image'],
        output: ['image', 'video'],
        description: 'First.',
      },
    });

    const laterDescription: GenerationModelCapabilities[] = [
      { input: ['text'], output: ['image'] },
      { input: ['text'], output: ['image'], description: 'Second.' },
    ];
    next = 0;
    const fillsIn = fakeProvider({
      getModels: (type) => type === 'image' || type === 'video' ? ['shared'] : [],
      getModelCapabilities: () => laterDescription[next++],
    });
    // A later description still fills in when the first declaration omitted it.
    expect(modelCapabilitiesFor(fillsIn)).toEqual({
      shared: { input: ['text'], output: ['image'], description: 'Second.' },
    });
  });

  it('surfaces the merged map on the IPC provider summary', () => {
    setGenerationProviders([fakeProvider({
      id: 'meta',
      getModels: (type) => type === 'image' ? ['m1'] : [],
      getModelCapabilities: () => ({ input: ['text'], output: ['image'] }),
    })]);

    expect(listGenerationProviders()[0]).toMatchObject({
      id: 'meta',
      models: { image: ['m1'], video: [], audio: [] },
      modelCapabilities: { m1: { input: ['text'], output: ['image'] } },
    });
  });
});
