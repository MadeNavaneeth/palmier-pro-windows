/**
 * Replicate Generation Provider — runs open-source models via API.
 *
 * Supported (including free-tier open models):
 * - stability-ai/sdxl, flux-schnell, flux-dev, stable-diffusion-3 (image)
 * - minimax/video-01 (video)
 * - meta/musicgen, suno/bark (audio)
 *
 * Catalog verified live 2026-12-06: adirik/realvisxl-v3-multi-controlnet-lora,
 * stability-ai/stable-video-diffusion:latest and luma/dream-machine now 404
 * with no official successor and were removed. The :latest audio/image ids
 * stay unchanged pending an authenticated check (see PR notes).
 *
 * Uses the Replicate HTTP API directly.
 */

import type {
  GenerationDurationLimits,
  GenerationExecutionContext,
  GenerationModelCapabilities,
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationProgress,
  GenerationType,
} from './types';
import { downloadFile, sleep } from './util';
import { encodeReferenceImage } from './reference-image';

const REPLICATE_API = 'https://api.replicate.com/v1';

/**
 * MiniMax video-01. Its Replicate model page
 * (https://replicate.com/minimax/video-01) describes 6-second videos
 * ("generates 6-second videos" / "up to 6 seconds") while its schema
 * exposes no duration input at all. Provisional limit below: pre-call
 * requests over 6s are refused; the payload is unchanged.
 */
const MINIMAX_VIDEO_01 = 'minimax/video-01';

/** Subset of a Replicate prediction document that this module reads. */
interface ReplicatePrediction {
  /** Prediction id, returned by the create call. */
  id?: string;
  /** Poll status: starting | processing | succeeded | failed | canceled. */
  status?: string;
  /** Failure detail, returned when the prediction fails. */
  error?: string;
  /** First output URL: Replicate returns a URL or an array of URLs. */
  output?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function firstOutputUrl(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return asString(value[0]);
  return undefined;
}

/**
 * Narrow parsed Replicate JSON to the fields this module reads.
 *
 * Replicate's prediction API crosses the network boundary and is parsed as
 * unknown JSON, so every consumed field is checked here. Absent or
 * wrongly-typed fields read as undefined, which is how Replicate already
 * reports fields it has no value for.
 */
function parsePrediction(value: unknown): ReplicatePrediction | null {
  // A null document is not a prediction: it stays null so callers fail fast
  // instead of mistaking it for one that is still processing.
  if (value === null || value === undefined) return null;
  const record = asRecord(value) ?? {};
  return {
    id: asString(record.id),
    status: asString(record.status),
    error: asString(record.error),
    output: firstOutputUrl(record.output),
  };
}

export class ReplicateProvider implements GenerationProvider {
  readonly id = 'replicate';
  readonly name = 'Replicate';
  readonly supportedTypes: GenerationType[] = ['image', 'video', 'audio'];
  readonly cancellationSupport = 'remote' as const;

  private apiKey: string = '';

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  configure(apiKey: string): void {
    this.apiKey = apiKey;
  }

  getModels(type: GenerationType): string[] {
    if (type === 'image') {
      return [
        'stability-ai/sdxl:latest',
        'black-forest-labs/flux-schnell',
        'black-forest-labs/flux-dev',
        'stability-ai/stable-diffusion-3',
      ];
    }
    if (type === 'video') {
      return [MINIMAX_VIDEO_01];
    }
    if (type === 'audio') {
      return [
        'meta/musicgen:latest',
        'suno-ai/bark:latest',
      ];
    }
    return [];
  }

  getModelDurationLimits(model: string): GenerationDurationLimits | undefined {
    // Provisional, from the model-page prose above: no duration input in
    // the schema, so there is no minimum to enforce — only the ceiling.
    return model === MINIMAX_VIDEO_01 ? { kind: 'range', maxSeconds: 6 } : undefined;
  }

  /**
   * Conservative capabilities from what buildInput actually sends: only an
   * image-type request can carry a reference (encodeReferenceImage refuses
   * one for video and audio), so every video/audio model reads text only.
   * Output types are exactly the getModels sections listing the model. The
   * one description is the model-page fact already cited above.
   */
  getModelCapabilities(model: string): GenerationModelCapabilities | undefined {
    if (this.getModels('image').includes(model)) {
      return { input: ['text', 'image'], output: ['image'] };
    }
    if (model === MINIMAX_VIDEO_01) {
      return {
        input: ['text'],
        output: ['video'],
        description: 'Text-to-video; 6-second clips.',
      };
    }
    if (this.getModels('audio').includes(model)) {
      return { input: ['text'], output: ['audio'] };
    }
    return undefined;
  }

  async generate(
    request: GenerationRequest,
    onProgress?: (progress: GenerationProgress) => void,
    execution?: GenerationExecutionContext,
  ): Promise<GenerationResult> {
    const startTime = Date.now();
    const model = (request.extra?.model as string) || this.getModels(request.type)[0];

    onProgress?.({ id: request.id, status: 'pending', percent: 0, message: 'Submitting...' });

    try {
      // Built before submitting: a reference that cannot be encoded must cost
      // no provider call. Replicate reads image inputs as URLs or data URIs,
      // never as a local path.
      const input = await this.buildInput(request, model);

      // Create prediction
      const createResponse = await fetch(`${REPLICATE_API}/predictions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          input,
        }),
        signal: execution?.signal,
      });

      if (!createResponse.ok) {
        const err = await createResponse.text();
        throw new Error(`Replicate create failed (${createResponse.status}): ${err}`);
      }

      const prediction = parsePrediction(await createResponse.json());
      const predictionId = prediction?.id;
      if (typeof predictionId !== 'string' || predictionId.length === 0) {
        throw new Error('Replicate create response did not include a prediction id');
      }
      execution?.onProviderRequest(predictionId);

      // Poll for completion
      let result: ReplicatePrediction | null = null;
      let attempts = 0;
      const maxAttempts = 600; // 10 min

      while (attempts < maxAttempts) {
        attempts++;
        await sleep(1000, execution?.signal);

        const pollResponse = await fetch(`${REPLICATE_API}/predictions/${predictionId}`, {
          headers: { 'Authorization': `Bearer ${this.apiKey}` },
          signal: execution?.signal,
        });

        if (!pollResponse.ok) continue;
        const pollData = parsePrediction(await pollResponse.json());
        if (!pollData) throw new Error('Replicate poll response was not a prediction document');

        if (pollData.status === 'succeeded') {
          result = pollData;
          break;
        }
        if (pollData.status === 'failed' || pollData.status === 'canceled') {
          throw new Error(pollData.error || `Prediction ${pollData.status}`);
        }

        const percent = Math.min(90, Math.round((attempts / 60) * 100));
        onProgress?.({
          id: request.id,
          status: 'processing',
          percent,
          message: `${pollData.status}... (${attempts}s)`,
        });
      }

      if (!result) throw new Error('Generation timed out');
      if (execution?.signal.aborted) throw new Error('Generation stopped');

      // Extract output URL
      const outputUrl = this.extractOutput(result);
      if (!outputUrl) throw new Error('No output in prediction result');

      onProgress?.({ id: request.id, status: 'processing', percent: 95, message: 'Downloading...' });

      const ext = request.type === 'audio' ? 'wav' : request.type === 'video' ? 'mp4' : 'png';
      const outputPath = await downloadFile(outputUrl, request.id, ext);

      return {
        id: request.id,
        status: 'completed',
        outputPath,
        remoteUrl: outputUrl,
        elapsedMs: Date.now() - startTime,
        metadata: { model, provider: 'replicate', predictionId },
      };
    } catch (err) {
      return {
        id: request.id,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - startTime,
      };
    }
  }

  async cancel(providerRequestId: string): Promise<void> {
    const response = await fetch(
      `${REPLICATE_API}/predictions/${encodeURIComponent(providerRequestId)}/cancel`,
      {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${this.apiKey}` },
      },
    );
    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Replicate cancel failed (${response.status}): ${error}`);
    }
  }

  private async buildInput(
    request: GenerationRequest,
    model: string,
  ): Promise<Record<string, unknown>> {
    const input: Record<string, unknown> = { prompt: request.prompt };
    if (request.width) input.width = request.width;
    if (request.height) input.height = request.height;
    if (request.negativePrompt) input.negative_prompt = request.negativePrompt;
    if (request.durationSeconds) input.duration = request.durationSeconds;
    if (request.referenceImagePath) {
      // Refused for a model that reads no image rather than dropped by the
      // model, which would quietly return something unrelated.
      input.image = await encodeReferenceImage(request.referenceImagePath, {
        provider: this.name,
        model,
        type: request.type,
        field: 'input.image',
      });
    }
    return input;
  }

  private extractOutput(result: ReplicatePrediction): string | null {
    return result.output ?? null;
  }
}
