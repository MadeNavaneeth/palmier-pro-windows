/**
 * LLM provider configuration (upstream issues #17 and #140, plus #142).
 *
 * Two requests, one shape: #17 asked for a configurable API base URL, #140 for
 * OpenAI-compatible providers. Both are satisfied by an `openai-compatible`
 * provider kind whose base URL the user supplies, which also covers local
 * runtimes such as Ollama and LM Studio without a per-vendor code path.
 * Issue #142 adds a `codex-cli` kind: a CLI-subprocess transport that runs the
 * user's own Codex login instead of an HTTP endpoint, so it carries a binary
 * path rather than a base URL.
 *
 * Validation lives here rather than in the settings form because the base URL
 * arrives from three directions — the form, the persisted config store, and the
 * IPC handler — and a URL that reaches the request layer unchecked is the one
 * that quietly sends timeline content somewhere unintended.
 */

import type { MessageKey } from '../localization/messages';

export type ProviderKind = 'anthropic' | 'openai-compatible' | 'codex-cli';

export interface ProviderConfig {
  kind: ProviderKind;
  /**
   * API root, e.g. `https://api.openai.com/v1`.
   *
   * Optional for Anthropic, where the SDK's default is used unless the user
   * points at a gateway. Required for `openai-compatible`, which has no
   * meaningful default. Unused by `codex-cli`, which shells out to the CLI.
   */
  baseUrl?: string;
  model: string;
  /**
   * Explicit `codex` binary override (#142). Only meaningful for `codex-cli`;
   * validated as an absolute file path here, checked for existence in main.
   */
  binaryPath?: string;
}

/** A ready-made endpoint, so the common cases need no URL typing. */
export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  /** Undefined means "use the SDK default". */
  baseUrl?: string;
  defaultModel: string;
  /** Local runtimes usually ignore the key, but the field must still exist. */
  requiresApiKey: boolean;
  /** English source hint, message-catalog key: display sites localize it through t(). */
  hint?: MessageKey;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    defaultModel: 'claude-sonnet-4-20250514',
    requiresApiKey: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o',
    requiresApiKey: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    requiresApiKey: true,
    hint: 'Paid models by default — use the OpenRouter (free models) preset, or append :free to a model id for its zero-cost variant.',
  },
  {
    id: 'openrouter-free',
    label: 'OpenRouter (free models)',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openrouter/free',
    requiresApiKey: true,
    hint: 'Zero-cost inference: the router picks a tool-capable free model per request, so no pinned model to rot. Needs a free account key; availability and rate limits vary.',
  },
  {
    id: 'groq',
    label: 'Groq',
    kind: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    requiresApiKey: true,
    hint: 'Free tier with rate limits — a good zero-cost option.',
  },
  {
    id: 'together',
    label: 'Together AI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.together.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    requiresApiKey: true,
  },
  {
    id: 'gemini',
    label: 'Google Gemini (free tier)',
    kind: 'openai-compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-2.5-flash',
    requiresApiKey: true,
    hint: 'Free tier with no credit card — key from Google AI Studio. Flash is free up to 250 requests/day.',
  },
  {
    id: 'mistral',
    label: 'Mistral (free tier)',
    kind: 'openai-compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    requiresApiKey: true,
    hint: 'Free evaluation tier on La Plateforme, no card. Strict rate limits — best for light use.',
  },
  {
    id: 'cerebras',
    label: 'Cerebras (free tier)',
    kind: 'openai-compatible',
    baseUrl: 'https://api.cerebras.ai/v1',
    defaultModel: 'llama-3.3-70b',
    requiresApiKey: true,
    hint: 'Free tier 1M tokens/month with no card — key from Cerebras Cloud. Fast inference on wafer-scale hardware.',
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'llama3.1',
    requiresApiKey: false,
    hint: 'Requires a running local Ollama server. Pull a tool-capable model first, e.g. `ollama pull llama3.1`.',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (local)',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    requiresApiKey: false,
    hint: 'Start the LM Studio local server first.',
  },
  {
    id: 'custom',
    label: 'Custom endpoint',
    kind: 'openai-compatible',
    defaultModel: '',
    requiresApiKey: true,
    hint: 'Any OpenAI-compatible /chat/completions endpoint.',
  },
  {
    id: 'codex-cli',
    label: 'Codex CLI',
    kind: 'codex-cli',
    defaultModel: '',
    requiresApiKey: false,
    hint: 'Runs the Codex CLI installed on this machine under your own Codex sign-in — no API key is stored here. Needs the binary on PATH or an explicit path below.',
  },
] as const;

export function presetById(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

export type UrlValidation =
  | { ok: true; url: string; isLoopback: boolean }
  | { ok: false; reason: MessageKey };

/**
 * Hosts allowed to be reached over plain HTTP.
 *
 * Local model runtimes serve HTTP on the loopback interface and cannot present a
 * certificate, so refusing plaintext outright would rule out the main reason
 * people want a custom endpoint. Traffic to a loopback address does not leave
 * the machine, so there is nothing on the wire to intercept. Every other host
 * must use TLS: the request carries an API key and project content.
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  // The whole 127.0.0.0/8 block, not just 127.0.0.1.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  return octets.every((value) => value >= 0 && value <= 255) && octets[0] === 127;
}

/**
 * Validate and normalize an API base URL.
 *
 * Rejections, and why each one matters:
 * - non-http(s) scheme: `file:` or `data:` are not endpoints, and letting them
 *   through turns a settings field into a local-file read.
 * - plaintext HTTP to a non-loopback host: the API key and the project payload
 *   would travel in clear text.
 * - credentials in the URL: they would end up in the config store and in any
 *   error message that echoes the endpoint.
 * - query or fragment: a base URL is a prefix; a query string on it silently
 *   breaks once a path is appended.
 */
export function validateBaseUrl(raw: unknown): UrlValidation {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, reason: 'Enter an API base URL.' };
  }

  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'That is not a valid URL. Include the scheme, e.g. https://host/v1' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'Only http and https URLs are supported.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Remove the username and password from the URL. Use the API key field.' };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, reason: 'The base URL cannot contain a query string or fragment.' };
  }

  if (!parsed.hostname) {
    return { ok: false, reason: 'The URL is missing a host.' };
  }

  const isLoopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:' && !isLoopback) {
    return {
      ok: false,
      reason: 'Plain http is only allowed for localhost. Use https for remote endpoints.',
    };
  }

  // Normalize: keep the path (providers differ on /v1), drop trailing slashes so
  // joining a path cannot produce a double slash.
  const path = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.protocol}//${parsed.host}${path}`, isLoopback };
}

/** Join a validated base URL with an API path. */
export function resolveEndpoint(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

export type ConfigValidation =
  | { ok: true; config: ProviderConfig }
  | { ok: false; reason: MessageKey };

/**
 * Shape check for a Codex binary override (#142).
 *
 * Pure and platform-aware without node imports (this module also runs in the
 * renderer): an absolute Windows (drive or UNC) or POSIX path with no NUL
 * byte. Existence is checked in the main process, where fs is available.
 */
export type BinaryPathShapeValidation =
  | { ok: true; path: string }
  | { ok: false; reason: MessageKey };

export function validateBinaryPathShape(raw: unknown): BinaryPathShapeValidation {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, reason: 'Enter the full path to the codex binary.' };
  }
  const trimmed = raw.trim();
  if (trimmed.includes('\0')) {
    return { ok: false, reason: 'The binary path contains an invalid character.' };
  }
  const absolute = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('/');
  if (!absolute) {
    return { ok: false, reason: 'The binary path must be absolute, e.g. C:\\Tools\\codex.exe.' };
  }
  return { ok: true, path: trimmed };
}

/**
 * Validate a whole provider configuration.
 *
 * `openai-compatible` requires a base URL because there is no sensible default;
 * Anthropic treats it as an optional override for a gateway. `codex-cli`
 * takes neither: its model is optional (the CLI default applies when blank)
 * and its only setting is the binary override.
 */
export function validateProviderConfig(input: {
  kind?: unknown;
  baseUrl?: unknown;
  model?: unknown;
  binaryPath?: unknown;
}): ConfigValidation {
  const kind = input.kind;
  if (kind !== 'anthropic' && kind !== 'openai-compatible' && kind !== 'codex-cli') {
    return { ok: false, reason: 'Unknown provider type.' };
  }

  if (kind === 'codex-cli') {
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (model.length > 200) {
      return { ok: false, reason: 'Model name is too long.' };
    }
    const hasBinaryPath = typeof input.binaryPath === 'string' && input.binaryPath.trim().length > 0;
    if (!hasBinaryPath) return { ok: true, config: { kind, model } };
    const binary = validateBinaryPathShape(input.binaryPath);
    if (!binary.ok) return { ok: false, reason: binary.reason };
    return { ok: true, config: { kind, model, binaryPath: binary.path } };
  }

  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (model.length === 0) {
    return { ok: false, reason: 'Enter a model name.' };
  }
  if (model.length > 200) {
    return { ok: false, reason: 'Model name is too long.' };
  }

  const hasBaseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim().length > 0;

  if (kind === 'openai-compatible' && !hasBaseUrl) {
    return { ok: false, reason: 'An OpenAI-compatible provider needs an API base URL.' };
  }

  if (!hasBaseUrl) return { ok: true, config: { kind, model } };

  const url = validateBaseUrl(input.baseUrl);
  if (!url.ok) return { ok: false, reason: url.reason };

  return { ok: true, config: { kind, baseUrl: url.url, model } };
}

/**
 * True when a configured endpoint sends data off this machine.
 *
 * Drives the settings warning: a custom endpoint receives the project's timeline
 * structure along with the prompt, and the user should be told which category
 * their endpoint falls into before they use it. The Codex CLI always answers
 * through the user's own Codex account, so its prompts leave the machine.
 */
export function endpointLeavesMachine(config: ProviderConfig): boolean {
  if (config.kind === 'codex-cli') return true;
  if (!config.baseUrl) return true; // SDK default is a hosted API.
  const url = validateBaseUrl(config.baseUrl);
  return url.ok ? !url.isLoopback : true;
}
