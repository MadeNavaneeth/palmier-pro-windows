/**
 * fal.ai Generation Provider — text-to-image, image-to-video.
 *
 * Supported models (free/open tiers where available):
 * - fal-ai/flux/dev, schnell, pro (text-to-image)
 * - fal-ai/ideogram/v2, recraft/v3/text-to-image (text-to-image)
 * - fal-ai/kling-video, minimax/video-01 (video)
 *
 * Catalog verified live 2026-12-06: the recraft successor and the renamed
 * minimax successor below replaced ids that now 404 at fal, and the dead
 * stable-diffusion-v3-medium, luma-dream-machine and wan/v2.1 ids were
 * removed with no official successor.
 *
 * Uses the fal.ai REST API directly (no SDK dependency).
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

const FAL_API_BASE = 'https://queue.fal.run';

/**
 * Kling v1 text-to-video. Its fal schema types duration as the string enum
 * "5" | "10" (default "5") — see the model API reference at
 * https://fal.ai/models/fal-ai/kling-video/v1/standard/text-to-video/api (duration).
 */
const KLING_V1_TEXT_TO_VIDEO = 'fal-ai/kling-video/v1/standard/text-to-video';

/**
 * Recraft text-to-image successor (fal-ai/recraft/v3 now 404s). Its live
 * schema (verified 2026-12-06) accepts only prompt, image_size, style,
 * colors, style_id, enable_safety_checker and images — notably no
 * negative_prompt and no image_url, so buildPayload withholds both (and a
 * reference image is refused rather than silently dropped).
 */
const RECRAFT_V3_TEXT_TO_IMAGE = 'fal-ai/recraft/v3/text-to-image';

/**
 * MiniMax video-01 under its current fal id (fal-ai/minimax-video/video-01
 * no longer resolves). Its live schema accepts only prompt,
 * prompt_optimizer and enable_safety_checker — no duration, image_size,
 * negative_prompt or image_url — so buildPayload sends the prompt alone
 * for it and durationSeconds is ignored (no duration limit is published).
 */
const MINIMAX_VIDEO_01 = 'fal-ai/minimax/video-01';

/** Subset of fal's queue status document that this module reads. */
interface FalQueueStatus {
  status?: string;
  error?: string;
}

/** Subset of fal's queue result document that this module reads. */
interface FalResultPayload {
  images?: Array<{ url?: string }>;
  video?: { url?: string };
  output?: { url?: string };
  url?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asUrlOutput(value: unknown): { url?: string } | undefined {
  const record = asRecord(value);
  return record ? { url: asString(record.url) } : undefined;
}

/**
 * Narrow parsed fal JSON to the fields this module reads.
 *
 * fal's queue API crosses the network boundary and is parsed as unknown JSON,
 * so every consumed field is checked here. Absent or wrongly-typed fields read
 * as undefined, which is how fal already reports fields it has no value for.
 */
function parseQueueStatus(value: unknown): FalQueueStatus {
  const record = asRecord(value) ?? {};
  return { status: asString(record.status), error: asString(record.error) };
}

function parseResultPayload(value: unknown): FalResultPayload | null {
  // A null document stays null so the existing timeout branch still fires;
  // any other non-object reads as an empty result, as before.
  if (value === null || value === undefined) return null;
  const record = asRecord(value) ?? {};
  return {
    images: Array.isArray(record.images)
      ? record.images.map((image) => ({ url: asString(asRecord(image)?.url) }))
      : undefined,
    video: asUrlOutput(record.video),
    output: asUrlOutput(record.output),
    url: asString(record.url),
  };
}

export class FalProvider implements GenerationProvider {
  readonly id = 'fal';
  readonly name = 'fal.ai';
  readonly supportedTypes: GenerationType[] = ['image', 'video'];
  readonly cancellationSupport = 'local-only' as const;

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
        'fal-ai/flux/dev',
        'fal-ai/flux/schnell',
        'fal-ai/flux-pro/v1.1',
        'fal-ai/ideogram/v2',
        RECRAFT_V3_TEXT_TO_IMAGE,
      ];
    }
    if (type === 'video') {
      return [
        KLING_V1_TEXT_TO_VIDEO,
        MINIMAX_VIDEO_01,
      ];
    }
    return [];
  }

  getModelDurationLimits(model: string): GenerationDurationLimits | undefined {
    // Sourced from the fal model API reference above: duration is the
    // string enum "5" | "10". No other catalogued fal model publishes
    // a duration limit here, so none is encoded for them.
    return model === KLING_V1_TEXT_TO_VIDEO ? { kind: 'enum', values: [5, 10] } : undefined;
  }

  /**
   * Conservative capabilities from what buildPayload actually sends:
   * image-type requests can carry image_url (except recraft, whose live
   * schema has no such input), while a video request refuses any reference
   * in encodeReferenceImage before submission, so its models read text only.
   * Output types are exactly the getModels sections listing the model.
   * Descriptions appear only where this adapter's own documentation states
   * the fact.
   */
  getModelCapabilities(model: string): GenerationModelCapabilities | undefined {
    if (model === RECRAFT_V3_TEXT_TO_IMAGE) {
      return {
        input: ['text'],
        output: ['image'],
        description: 'Text-to-image; no reference image input.',
      };
    }
    if (this.getModels('image').includes(model)) {
      return { input: ['text', 'image'], output: ['image'] };
    }
    if (model === KLING_V1_TEXT_TO_VIDEO) {
      return {
        input: ['text'],
        output: ['video'],
        description: 'Text-to-video; 5s or 10s duration.',
      };
    }
    if (model === MINIMAX_VIDEO_01) {
      return {
        input: ['text'],
        output: ['video'],
        description: 'Text-to-video; prompt only.',
      };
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

    onProgress?.({
      id: request.id,
      status: 'pending',
      percent: 0,
      message: `Submitting to ${model}...`,
    });

    try {
      // Built before submitting: a reference that cannot be encoded must cost
      // no provider call, and the model must not fall back to a bare prompt.
      // fal reads image_url as a URL or a data URI, never a local path.
      const payload = await this.buildPayload(request, model);

      // Submit to queue
      const submitResponse = await fetch(`${FAL_API_BASE}/${model}`, {
        method: 'POST',
        headers: {
          'Authorization': `Key ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: execution?.signal,
      });

      if (!submitResponse.ok) {
        const err = await submitResponse.text();
        throw new Error(`fal.ai submit failed (${submitResponse.status}): ${err}`);
      }

      const { request_id } = await submitResponse.json();
      if (typeof request_id !== 'string' || request_id.length === 0) {
        throw new Error('fal.ai submit response did not include a request id');
      }
      execution?.onProviderRequest(request_id);

      // Poll for completion
      let result: FalResultPayload | null = null;
      let attempts = 0;
      const maxAttempts = 300; // 5 min at 1s polling

      while (attempts < maxAttempts) {
        attempts++;
        await sleep(1000, execution?.signal);

        const statusResponse = await fetch(
          `${FAL_API_BASE}/${model}/requests/${request_id}/status`,
          {
            headers: { 'Authorization': `Key ${this.apiKey}` },
            signal: execution?.signal,
          },
        );

        if (!statusResponse.ok) continue;
        const statusData = parseQueueStatus(await statusResponse.json());

        if (statusData.status === 'COMPLETED') {
          // Fetch result
          const resultResponse = await fetch(
            `${FAL_API_BASE}/${model}/requests/${request_id}`,
            {
              headers: { 'Authorization': `Key ${this.apiKey}` },
              signal: execution?.signal,
            },
          );
          result = parseResultPayload(await resultResponse.json());
          break;
        }

        if (statusData.status === 'FAILED') {
          throw new Error(statusData.error || 'Generation failed');
        }

        // Progress update
        const percent = Math.min(90, Math.round((attempts / maxAttempts) * 100));
        onProgress?.({
          id: request.id,
          status: 'processing',
          percent,
          message: `Processing... (${attempts}s)`,
        });
      }

      if (!result) {
        throw new Error('Generation timed out');
      }
      if (execution?.signal.aborted) throw new Error('Generation stopped');

      // Extract URL from result
      const outputUrl = this.extractUrl(result, request.type);
      if (!outputUrl) {
        throw new Error('No output URL in generation result');
      }

      onProgress?.({ id: request.id, status: 'processing', percent: 95, message: 'Downloading...' });

      // Download to local file
      const ext = request.type === 'video' ? 'mp4' : 'png';
      const outputPath = await downloadFile(outputUrl, request.id, ext);

      return {
        id: request.id,
        status: 'completed',
        outputPath,
        remoteUrl: outputUrl,
        width: request.width,
        height: request.height,
        elapsedMs: Date.now() - startTime,
        metadata: { model, provider: 'fal' },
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

  async cancel(_providerRequestId: string): Promise<void> {
    // The REST contract used here exposes queue status/result but no cancel
    // operation. The manager therefore stops polling locally and reports the
    // provider job as continuing remotely.
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private async buildPayload(
    request: GenerationRequest,
    model: string,
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      prompt: request.prompt,
    };

    // Per-model schema restrictions for the renamed successors (see the
    // constants above): each sends only keys its live schema accepts, and
    // a reference it cannot carry is refused here, before any provider
    // call, instead of being dropped into an unrelated generation.
    if (model === RECRAFT_V3_TEXT_TO_IMAGE) {
      if (request.width) payload.image_size = { width: request.width, height: request.height };
      if (request.referenceImagePath) {
        await encodeReferenceImage(request.referenceImagePath, {
          provider: this.name,
          model,
          type: request.type,
          field: 'image_url',
          unsupported:
            `fal.ai ${model} accepts no reference image (its schema has no image_url input), so ${request.referenceImagePath} cannot be sent. Drop referenceImagePath, or generate the still with a flux or ideogram model and cut it in.`,
        });
      }
      return payload;
    }
    if (model === MINIMAX_VIDEO_01) {
      if (request.referenceImagePath) {
        // Text-to-video only: refuse any reference, including an
        // image-typed request (encoding alone would accept the latter and
        // the URI would then be discarded into a prompt-only submission).
        await encodeReferenceImage(request.referenceImagePath, {
          provider: this.name,
          model,
          type: request.type,
          field: 'image_url',
          unsupported:
            `fal.ai ${model} is text-to-video only, so ${request.referenceImagePath} cannot be sent. Drop referenceImagePath.`,
        });
      }
      return payload;
    }

    if (request.width) payload.image_size = { width: request.width, height: request.height };
    if (request.negativePrompt) payload.negative_prompt = request.negativePrompt;
    if (request.referenceImagePath) {
      // Refused for a model that reads no image rather than dropped by fal.
      payload.image_url = await encodeReferenceImage(request.referenceImagePath, {
        provider: this.name,
        model,
        type: request.type,
        field: 'image_url',
      });
    }
    if (request.durationSeconds) {
      // Kling v1 schema types duration as a string enum, so the number
      // this adapter carries must be sent as "5"/"10" for that model;
      // every other model keeps receiving the number as before. Omitted
      // stays omitted above, leaving fal to apply the model default.
      payload.duration = model === KLING_V1_TEXT_TO_VIDEO
        ? String(request.durationSeconds)
        : request.durationSeconds;
    }

    return payload;
  }

  private extractUrl(result: FalResultPayload, _type: GenerationType): string | null {
    // fal.ai returns different shapes per model
    if (result.images?.[0]?.url) return result.images[0].url;
    if (result.video?.url) return result.video.url;
    if (result.output?.url) return result.output.url;
    if (result.url) return result.url;
    return null;
  }
}
