// The AI adapter (design 9, US-04). The only file that touches the Workers AI
// binding. It maps every failure to one of three AiError values and never
// retries: retry policy lives in the callers, where the Neuron count is visible.
//
// Neuron prices below are recalled, not verified (O-11). Check them against the
// Cloudflare dashboard. The numbers come from neurons.ts constants; re-check
// them after scripts/smoke-ai.ts runs.

import type { Result } from '../core/index';
import { isQuotaError } from './ai-errors';
import { base64Chunked } from './crypto';

export type AiError = 'quota' | 'unavailable' | 'bad_response';

export interface ChatMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

export interface ChatOptions {
  readonly temperature: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
}

export interface Transcription {
  readonly text: string;
  readonly lang: string | null;
  readonly durationMs: number | null;
}

export interface AiAdapter {
  transcribe(audio: ArrayBuffer): Promise<Result<Transcription, AiError>>;
  chat(messages: readonly ChatMessage[], options: ChatOptions): Promise<Result<string, AiError>>;
}

const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
// Replaces @cf/meta/llama-3.1-8b-instruct, which fails with error 5028
// (deprecated 2026-05-30). Live check 2026-11-30: 1.5 s, classified a fake
// bank call as SCAM, best Russian of the models tried.
const LLAMA_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// Timeouts (design 9). The underlying call may still finish after a timeout and
// cost Neurons, so callers count the estimate either way (US-07.4).
export const WHISPER_TIMEOUT_MS = 20_000;
export const SCREENING_TIMEOUT_MS = 15_000;
export const HAUNT_TIMEOUT_MS = 15_000;
export const CLASSIFIER_TIMEOUT_MS = 25_000;

// The binding's `run` is typed per model name. One narrow shape keeps the
// adapter free of `any`.
interface RunBinding {
  run(model: string, input: unknown): Promise<unknown>;
}

const TIMED_OUT: unique symbol = Symbol('timed_out');

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}

// Races the call against a timer and clears the timer either way, so a fast
// answer leaves no pending timeout behind.
async function withTimeout(call: Promise<unknown>, timeoutMs: number): Promise<unknown | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// One place for the run-or-fail logic, shared by both methods.
async function run(
  binding: RunBinding,
  model: string,
  input: unknown,
  timeoutMs: number,
): Promise<Result<unknown, AiError>> {
  try {
    const answer = await withTimeout(binding.run(model, input), timeoutMs);
    if (answer === TIMED_OUT) return { ok: false, error: 'unavailable' };
    return { ok: true, value: answer };
  } catch (e: unknown) {
    return { ok: false, error: isQuotaError(e) ? 'quota' : 'unavailable' };
  }
}

function readTranscription(answer: unknown): Result<Transcription, AiError> {
  if (!isRecord(answer) || typeof answer['text'] !== 'string') {
    return { ok: false, error: 'bad_response' };
  }
  const info = answer['transcription_info'];
  let lang: string | null = null;
  let durationMs: number | null = null;
  if (isRecord(info)) {
    const language = info['language'];
    if (typeof language === 'string' && language !== '') lang = language;
    // Whisper reports seconds. Whole milliseconds, and only a sane number.
    const duration = info['duration'];
    if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
      durationMs = Math.round(duration * 1000);
    }
  }
  return { ok: true, value: { text: answer['text'], lang, durationMs } };
}

function readChatContent(answer: unknown): Result<string, AiError> {
  if (!isRecord(answer)) return { ok: false, error: 'bad_response' };
  const choices = answer['choices'];
  if (!Array.isArray(choices)) return { ok: false, error: 'bad_response' };
  const first: unknown = choices[0];
  if (!isRecord(first)) return { ok: false, error: 'bad_response' };
  const message = first['message'];
  if (!isRecord(message)) return { ok: false, error: 'bad_response' };
  const content = message['content'];
  if (typeof content !== 'string') return { ok: false, error: 'bad_response' };
  return { ok: true, value: content };
}

export function createWorkersAi(binding: Ai): AiAdapter {
  // The cast stops here. Every other file sees only AiAdapter.
  const runner = binding as unknown as RunBinding;

  return {
    async transcribe(audio: ArrayBuffer): Promise<Result<Transcription, AiError>> {
      // Neurons: Whisper turbo about 46.63 per audio minute, so a 12 s turn is
      // about 9.3 (about 11 with the 1.15 margin). Counted by the caller from
      // the declared duration, see neurons.ts whisperNeurons. Estimate recalled
      // 2026-11-30, to be re-checked (O-11).
      //
      // The base64 string and the audio are locals and go out of scope on
      // return. Nothing is stored (US-11.12).
      const encoded = base64Chunked(new Uint8Array(audio));
      const result = await run(runner, WHISPER_MODEL, { audio: encoded }, WHISPER_TIMEOUT_MS);
      if (!result.ok) return result;
      return readTranscription(result.value);
    },

    async chat(
      messages: readonly ChatMessage[],
      options: ChatOptions,
    ): Promise<Result<string, AiError>> {
      // Neurons: Llama 3.3 70B fp8-fast about 26 668 per million input tokens
      // and 204 805 per million output tokens (USD 0.293 and 2.253 per million
      // at USD 0.011 per 1 000 Neurons). These rates must be checked against
      // the Cloudflare dashboard (O-11). Typical call: screening turn about 35
      // (700 in, 80 out), Haunt turn about 20 (350 in, 50 out), classifier
      // about 81 (1 500 in, 200 out). Counted by the caller from the character
      // sizes, see neurons.ts llamaNeurons. Output tokens cost about 8 times
      // input tokens, so keep maxTokens tight. Recalled 2026-11-30.
      const result = await run(
        runner,
        LLAMA_MODEL,
        { messages, temperature: options.temperature, max_tokens: options.maxTokens },
        options.timeoutMs,
      );
      if (!result.ok) return result;
      return readChatContent(result.value);
    },
  };
}
