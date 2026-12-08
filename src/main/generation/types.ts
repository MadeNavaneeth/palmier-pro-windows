/**
 * Generation types — shared interfaces for the
 * multi-provider AI generation adapter system.
 */

export type GenerationType = 'image' | 'video' | 'audio';
export type GenerationStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';
export type GenerationCancellationSupport = 'remote' | 'local-only';

/** Input modalities a generation model can read. Every model takes the prompt text. */
export type GenerationInputType = 'text' | 'image' | 'video';

/**
 * What one catalogued model can read and produce, when the provider documents
 * it. Every field is optional: omitted means the provider publishes nothing
 * for it, never an assumed capability.
 */
export interface GenerationModelCapabilities {
  /** Input modalities the model's payload can carry (text is the prompt). */
  input?: GenerationInputType[];
  /** Output media types this model produces. */
  output?: GenerationType[];
  /** One-line description from the provider's own documentation. */
  description?: string;
}

/**
 * Per-model output-duration limits, only when the provider's own model
 * definition documents them: either a closed set of allowed durations
 * (enum) or a numeric range. A model with no entry has no per-model limit
 * enforced — only the surfaces' global duration caps apply.
 */
export type GenerationDurationLimits =
  | { kind: 'enum'; values: number[] }
  | { kind: 'range'; minSeconds?: number; maxSeconds?: number };

export interface GenerationRequest {
  id: string;
  type: GenerationType;
  prompt: string;
  provider: string;
  /** Duration in seconds (video/audio) */
  durationSeconds?: number;
  /** Width in pixels (image/video) */
  width?: number;
  /** Height in pixels (image/video) */
  height?: number;
  /** Reference image/frame asset path */
  referenceImagePath?: string;
  /** Negative prompt */
  negativePrompt?: string;
  /** Provider-specific params */
  extra?: Record<string, unknown>;
}

export interface GenerationResult {
  id: string;
  status: GenerationStatus;
  /** Output file path (local, after download) */
  outputPath?: string;
  /** Remote URL before download */
  remoteUrl?: string;
  /** Duration of generated media */
  durationSeconds?: number;
  /** Dimensions */
  width?: number;
  height?: number;
  /** Error message if failed */
  error?: string;
  /** Processing time in ms */
  elapsedMs?: number;
  /** Backend credit charge, if reported by the provider (upstream #570). */
  costCredits?: number;
  /** Provider-specific metadata */
  metadata?: Record<string, unknown>;
}

export interface GenerationProgress {
  id: string;
  status: GenerationStatus;
  percent: number;
  message?: string;
}

export interface GenerationExecutionContext {
  /** Publish the provider's own queued/job id as soon as submission returns it. */
  onProviderRequest(providerRequestId: string): void;
  /** Aborted when the user cancels or the local timeout wins. */
  signal: AbortSignal;
}

/**
 * Provider adapter interface — each provider implements this.
 */
export interface GenerationProvider {
  readonly id: string;
  readonly name: string;
  readonly supportedTypes: GenerationType[];
  /**
   * Whether cancel() can stop provider-owned work. Omitted means remote for
   * compatibility with third-party/fake adapters that predate this field.
   */
  readonly cancellationSupport?: GenerationCancellationSupport;

  /** Check if the provider is configured (has API key) */
  isConfigured(): boolean;

  /** Configure with API key */
  configure(apiKey: string): void;

  /** Submit a generation request */
  generate(
    request: GenerationRequest,
    onProgress?: (progress: GenerationProgress) => void,
    execution?: GenerationExecutionContext,
  ): Promise<GenerationResult>;

  /** Cancel provider work using the provider's own request identifier. */
  cancel(providerRequestId: string): Promise<void>;

  /** List available models for this provider */
  getModels(type: GenerationType): string[];

  /**
   * Documented duration limits for one model, or undefined when the
   * provider publishes none for it. Optional for compatibility with
   * adapters/fakes that predate this field; omitted means no model has
   * per-model limits.
   */
  getModelDurationLimits?(model: string): GenerationDurationLimits | undefined;

  /**
   * Documented capabilities for one model, or undefined when the provider
   * publishes none for it. Optional for compatibility with adapters/fakes
   * that predate this field; omitted means no model has metadata, and the
   * flat getModels(type) catalog is the only thing the UI has to show.
   */
  getModelCapabilities?(model: string): GenerationModelCapabilities | undefined;
}
