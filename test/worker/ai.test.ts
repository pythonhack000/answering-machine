// @project core
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkersAi } from '../../src/worker/ai';
import type { ChatOptions } from '../../src/worker/ai';
import {
  chatAnswerNoChoices,
  chatAnswerNonString,
  chatAnswerOk,
  genericFailure,
  quotaErrorNested,
  quotaErrorWithMessage,
  timeoutError,
  whisperWithInfo,
  whisperWithInfoNoDuration,
  whisperWithoutInfo,
} from './helpers/fixtures/errors';

// W30 (US-04.1 to 04.6, US-11.12, design 9). The adapter is the only file that
// touches the AI binding, so this test drives it with a fake binding whose
// `run` is scripted. The binding never leaves the test: no real Workers AI.
//
// Contract pinned here, because the task text leaves it open:
// - `createWorkersAi(binding)` returns `{ transcribe, chat }`;
// - Whisper is called with `{ audio: <base64 string> }`, the Llama model with
//   `{ messages, temperature, max_tokens }` and nothing else;
// - `chat` takes its timeout from `options.timeoutMs`, `transcribe` uses its
//   own 20 s constant;
// - a Whisper answer without a string `text` is `bad_response`;
// - `durationMs` is `transcription_info.duration` (seconds) as whole milliseconds.

const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
// The 3.1 8B model failed live on 2026-11-30 with "5028: ...infire-llama-3.1-8b-instruct
// was deprecated on 2026-05-30". The owner picked the 70B fp8-fast model: 1.5 s, classified
// a fake bank call as SCAM, best Russian in the live check.
// Price, about 26,668 Neurons per million input tokens and 204,805 per million output
// tokens (USD 0.293 and 2.253 per million at USD 0.011 per 1,000 Neurons). These figures
// must be checked against the Cloudflare dashboard before the budget numbers rely on them.
const LLAMA_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

const WHISPER_TIMEOUT_MS = 20_000;

const OPTIONS: ChatOptions = { temperature: 0.2, maxTokens: 120, timeoutMs: 15_000 };

const MESSAGES = [
  { role: 'system', content: 'Return JSON only.' },
  { role: 'user', content: '<dialogue>Hello</dialogue>' },
] as const;

type RunFn = (model: string, input: unknown) => Promise<unknown>;

function makeBinding(run: RunFn) {
  const spy = vi.fn(run);
  // The fake only has to carry `run`. The cast stops at this one line.
  const binding = { run: spy } as unknown as Ai;
  return { binding, spy };
}

function bytes(...values: number[]): ArrayBuffer {
  const buffer = new ArrayBuffer(values.length);
  new Uint8Array(buffer).set(values);
  return buffer;
}

function firstCall(spy: ReturnType<typeof vi.fn>): { model: unknown; input: unknown } {
  const call = spy.mock.calls[0];
  expect(call).toBeDefined();
  return { model: call?.[0], input: call?.[1] };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('transcribe', () => {
  it('base64-encodes the audio and calls the Whisper model with { audio }', async () => {
    const { binding, spy } = makeBinding(async () => whisperWithInfo);
    const ai = createWorkersAi(binding);
    await ai.transcribe(bytes(72, 101, 108, 108, 111));

    expect(spy).toHaveBeenCalledTimes(1);
    const { model, input } = firstCall(spy);
    expect(model).toBe(WHISPER_MODEL);
    expect(input).toEqual({ audio: btoa('Hello') });
  });

  it('encodes audio larger than one base64 chunk without corrupting it', async () => {
    const size = 100_000;
    const audio = new ArrayBuffer(size);
    const view = new Uint8Array(audio);
    for (let i = 0; i < size; i += 1) view[i] = i % 251;

    const { binding, spy } = makeBinding(async () => whisperWithInfo);
    await createWorkersAi(binding).transcribe(audio);

    const { input } = firstCall(spy);
    const sent = (input as { audio: string }).audio;
    const decoded = Uint8Array.from(atob(sent), (c) => c.charCodeAt(0));
    expect(decoded.length).toBe(size);
    expect(decoded[0]).toBe(0);
    expect(decoded[250]).toBe(250);
    expect(decoded[251]).toBe(0);
    expect(decoded[size - 1]).toBe((size - 1) % 251);
  });

  it('returns text, language and the duration in milliseconds', async () => {
    const { binding } = makeBinding(async () => whisperWithInfo);
    const result = await createWorkersAi(binding).transcribe(bytes(1, 2, 3));
    expect(result).toEqual({
      ok: true,
      value: { text: 'Здравствуйте, я звоню по объявлению.', lang: 'ru', durationMs: 7400 },
    });
  });

  it('returns durationMs null when the model reports no duration', async () => {
    const { binding } = makeBinding(async () => whisperWithInfoNoDuration);
    const result = await createWorkersAi(binding).transcribe(bytes(1, 2, 3));
    expect(result).toEqual({
      ok: true,
      value: { text: 'Hello, I am calling about the listing.', lang: 'en', durationMs: null },
    });
  });

  it('returns lang null and durationMs null when transcription_info is absent', async () => {
    const { binding } = makeBinding(async () => whisperWithoutInfo);
    const result = await createWorkersAi(binding).transcribe(bytes(1, 2, 3));
    expect(result).toEqual({
      ok: true,
      value: { text: 'Hello, I am calling about the listing.', lang: null, durationMs: null },
    });
  });

  it('gives bad_response when the answer has no string text', async () => {
    for (const answer of [null, undefined, {}, { text: 42 }, 'text']) {
      const { binding } = makeBinding(async () => answer);
      const result = await createWorkersAi(binding).transcribe(bytes(1));
      expect(result).toEqual({ ok: false, error: 'bad_response' });
    }
  });

  it('gives quota for a thrown quota error, plain or nested', async () => {
    for (const thrown of [quotaErrorWithMessage, quotaErrorNested]) {
      const { binding } = makeBinding(async () => {
        throw thrown;
      });
      const result = await createWorkersAi(binding).transcribe(bytes(1));
      expect(result).toEqual({ ok: false, error: 'quota' });
    }
  });

  it('gives unavailable for any other thrown error', async () => {
    for (const thrown of [genericFailure, timeoutError, 'plain string', null]) {
      const { binding } = makeBinding(async () => {
        throw thrown;
      });
      const result = await createWorkersAi(binding).transcribe(bytes(1));
      expect(result).toEqual({ ok: false, error: 'unavailable' });
    }
  });

  it('gives unavailable after the 20 s timeout when the binding never answers', async () => {
    vi.useFakeTimers();
    const { binding, spy } = makeBinding(() => new Promise<unknown>(() => undefined));
    const pending = createWorkersAi(binding).transcribe(bytes(1));

    await vi.advanceTimersByTimeAsync(WHISPER_TIMEOUT_MS - 1);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, error: 'unavailable' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not retry: one binding call per failure', async () => {
    const { binding, spy } = makeBinding(async () => {
      throw genericFailure;
    });
    await createWorkersAi(binding).transcribe(bytes(1));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not keep the audio: the binding gets a string and the result holds no buffer', async () => {
    const audio = bytes(9, 8, 7, 6);
    const { binding, spy } = makeBinding(async () => whisperWithInfo);
    const result = await createWorkersAi(binding).transcribe(audio);

    const { input } = firstCall(spy);
    expect(typeof (input as { audio: unknown }).audio).toBe('string');
    expect(Object.values(input as object).some((v) => v === audio)).toBe(false);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const values: unknown[] = Object.values(result.value);
      expect(values.some((v) => v instanceof ArrayBuffer || ArrayBuffer.isView(v))).toBe(false);
    }
    // The adapter never writes to or detaches the caller's buffer.
    expect(Array.from(new Uint8Array(audio))).toEqual([9, 8, 7, 6]);
    expect(audio.byteLength).toBe(4);
  });
});

describe('chat', () => {
  it('calls the Llama model with messages, temperature and max_tokens only', async () => {
    const { binding, spy } = makeBinding(async () => chatAnswerOk);
    await createWorkersAi(binding).chat(MESSAGES, OPTIONS);

    expect(spy).toHaveBeenCalledTimes(1);
    const { model, input } = firstCall(spy);
    expect(model).toBe(LLAMA_MODEL);
    expect(input).toEqual({
      messages: MESSAGES,
      temperature: OPTIONS.temperature,
      max_tokens: OPTIONS.maxTokens,
    });
  });

  it('returns choices[0].message.content', async () => {
    const { binding } = makeBinding(async () => chatAnswerOk);
    const result = await createWorkersAi(binding).chat(MESSAGES, OPTIONS);
    expect(result).toEqual({ ok: true, value: '{"text":"Which company is this?"}' });
  });

  it('gives bad_response when the content is not a string', async () => {
    const { binding } = makeBinding(async () => chatAnswerNonString);
    const result = await createWorkersAi(binding).chat(MESSAGES, OPTIONS);
    expect(result).toEqual({ ok: false, error: 'bad_response' });
  });

  it('gives bad_response when there are no choices or the shape is wrong', async () => {
    for (const answer of [chatAnswerNoChoices, null, undefined, {}, 'text', { choices: [null] }]) {
      const { binding } = makeBinding(async () => answer);
      const result = await createWorkersAi(binding).chat(MESSAGES, OPTIONS);
      expect(result).toEqual({ ok: false, error: 'bad_response' });
    }
  });

  it('gives quota for a thrown quota error, plain or nested', async () => {
    for (const thrown of [quotaErrorWithMessage, quotaErrorNested]) {
      const { binding } = makeBinding(async () => {
        throw thrown;
      });
      const result = await createWorkersAi(binding).chat(MESSAGES, OPTIONS);
      expect(result).toEqual({ ok: false, error: 'quota' });
    }
  });

  it('gives unavailable for any other thrown error', async () => {
    for (const thrown of [genericFailure, timeoutError, 'plain string', null]) {
      const { binding } = makeBinding(async () => {
        throw thrown;
      });
      const result = await createWorkersAi(binding).chat(MESSAGES, OPTIONS);
      expect(result).toEqual({ ok: false, error: 'unavailable' });
    }
  });

  it('gives unavailable at options.timeoutMs when the binding never answers', async () => {
    vi.useFakeTimers();
    const { binding, spy } = makeBinding(() => new Promise<unknown>(() => undefined));
    const pending = createWorkersAi(binding).chat(MESSAGES, { ...OPTIONS, timeoutMs: 15_000 });

    await vi.advanceTimersByTimeAsync(14_999);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, error: 'unavailable' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not retry: one binding call per failure', async () => {
    const { binding, spy } = makeBinding(async () => {
      throw genericFailure;
    });
    await createWorkersAi(binding).chat(MESSAGES, OPTIONS);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not retry on bad_response either', async () => {
    const { binding, spy } = makeBinding(async () => chatAnswerNonString);
    await createWorkersAi(binding).chat(MESSAGES, OPTIONS);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
