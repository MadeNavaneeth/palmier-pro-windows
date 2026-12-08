/**
 * generate_media per-model duration limits (#406/#411 slice): durations the
 * resolved model cannot honour are refused at the executor boundary —
 * before runGeneration, before any provider call, and with the project
 * untouched — while accepted and omitted durations pass through unchanged.
 * The fake provider carries the two sourced shapes (an enum model and a
 * range model) so per-model behaviour is pinned without a real provider.
 * Real ffprobe runs for the completed path, so the timeout is explicit.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { EditorController } from '../../shared/editor/controller';
import { setGenerationProviders } from '../generation/manager';
import type { GenerationProvider, GenerationRequest } from '../generation/types';
import { ToolExecutor } from './executor';

const REAL_PROCESS_TIMEOUT_MS = 30_000;

/** A 1x1 PNG: real bytes, so probing it behaves like any other still. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('generate_media per-model duration limits', () => {
  let tmpDir: string;
  let outputPath: string;
  let seen: GenerationRequest[];

  beforeEach(async () => {
    setGenerationProviders([]);
    seen = [];
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-durgen-'));
    outputPath = path.join(tmpDir, 'generated.png');
    await fs.writeFile(outputPath, ONE_PIXEL_PNG);
    setGenerationProviders([recordingProvider()]);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    setGenerationProviders([]);
  });

  /** Records the request it was handed, then completes. Two models, two limit shapes. */
  function recordingProvider(): GenerationProvider {
    return {
      id: 'durgen',
      name: 'DurGen',
      supportedTypes: ['image', 'video', 'audio'],
      isConfigured: () => true,
      configure: () => {},
      getModels: () => ['enum-model', 'range-model'],
      getModelDurationLimits: (model) =>
        model === 'enum-model'
          ? { kind: 'enum', values: [5, 10] }
          : model === 'range-model'
            ? { kind: 'range', maxSeconds: 6 }
            : undefined,
      generate: async (request) => {
        seen.push(request);
        return { id: request.id, status: 'completed', outputPath, durationSeconds: 0 };
      },
      cancel: async () => {},
    };
  }

  function executorAndEditor() {
    const editor = new EditorController();
    return { editor, executor: new ToolExecutor(editor) };
  }

  it('accepts a listed enum duration and passes it to the provider', async () => {
    const { executor } = executorAndEditor();

    const result = await executor.execute('generate_media', {
      type: 'video', prompt: 'a slow push in', providerId: 'durgen',
      modelId: 'enum-model', durationSeconds: 10,
    });

    expect(result.success).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].durationSeconds).toBe(10);
  }, REAL_PROCESS_TIMEOUT_MS);

  it('leaves an omitted duration untouched for every model', async () => {
    const { executor } = executorAndEditor();

    const result = await executor.execute('generate_media', {
      type: 'video', prompt: 'a slow push in', providerId: 'durgen', modelId: 'range-model',
    });

    expect(result.success).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].durationSeconds).toBeUndefined();
  }, REAL_PROCESS_TIMEOUT_MS);

  it('refuses an unlisted enum duration before any provider call, naming provider, model and limit', async () => {
    const { editor, executor } = executorAndEditor();

    const result = await executor.execute('generate_media', {
      type: 'video', prompt: 'a slow push in', providerId: 'durgen',
      modelId: 'enum-model', durationSeconds: 7,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('DurGen enum-model accepts durations of 5s, 10s only (got 7s)');
    expect(seen).toHaveLength(0);
    expect(editor.getMedia()).toHaveLength(0);
  });

  it('refuses over-max and accepts at-max for a range model', async () => {
    const { editor, executor } = executorAndEditor();

    const over = await executor.execute('generate_media', {
      type: 'video', prompt: 'a slow push in', providerId: 'durgen',
      modelId: 'range-model', durationSeconds: 8,
    });
    expect(over.success).toBe(false);
    expect(over.error).toContain('DurGen range-model generates up to 6s (got 8s)');
    expect(seen).toHaveLength(0);
    expect(editor.getMedia()).toHaveLength(0);

    const atMax = await executor.execute('generate_media', {
      type: 'video', prompt: 'a slow push in', providerId: 'durgen',
      modelId: 'range-model', durationSeconds: 6,
    });
    expect(atMax.success).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].durationSeconds).toBe(6);
  }, REAL_PROCESS_TIMEOUT_MS);

  it('is per-model: 6s is refused for the enum model but accepted for the range model', async () => {
    const { executor } = executorAndEditor();

    const enumResult = await executor.execute('generate_media', {
      type: 'video', prompt: 'a slow push in', providerId: 'durgen',
      modelId: 'enum-model', durationSeconds: 6,
    });
    expect(enumResult.success).toBe(false);
    expect(seen).toHaveLength(0);

    const rangeResult = await executor.execute('generate_media', {
      type: 'video', prompt: 'a slow push in', providerId: 'durgen',
      modelId: 'range-model', durationSeconds: 6,
    });
    expect(rangeResult.success).toBe(true);
    expect(seen).toHaveLength(1);
  }, REAL_PROCESS_TIMEOUT_MS);
});
