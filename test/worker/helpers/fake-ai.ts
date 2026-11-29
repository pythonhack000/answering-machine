// A scripted AiAdapter for tests (design 11.2, US-04.10). Tests never call the
// real Workers AI. Every call must be scripted: an unscripted call throws with a
// message that names the call, so no scenario silently runs on defaults.

import type { Result } from '../../../src/core/index';
import type { AiAdapter, AiError, ChatMessage, ChatOptions, Transcription } from '../../../src/worker/ai';
import { llamaNeurons, whisperNeurons } from '../../../src/worker/neurons';

export type PromptKind = 'screening' | 'haunt' | 'classifier' | 'check';

// The first line of each system prompt in design 8. prompts.ts keeps the same
// opening lines, so a change there has to change this table too.
const KIND_PREFIXES: ReadonlyArray<readonly [string, PromptKind]> = [
  ['You write the next line for an automated answering machine', 'screening'],
  ['You write one line for an old, slow, slightly confused answering machine', 'haunt'],
  ['You classify a finished answering-machine call', 'classifier'],
  ['You classify a message that someone received', 'check'],
];

export function detectPromptKind(messages: readonly ChatMessage[]): PromptKind | null {
  const system = messages.find((m) => m.role === 'system');
  if (system === undefined) return null;
  const firstLine = system.content.trimStart().split('\n', 1)[0] ?? '';
  for (const [prefix, kind] of KIND_PREFIXES) {
    if (firstLine.startsWith(prefix)) return kind;
  }
  return null;
}

/** `lang` is the raw Whisper code. `durationMs` is what the fake reports and charges. */
export interface ScriptedTranscription {
  readonly text: string;
  readonly lang?: string | null;
  readonly durationMs?: number | null;
}

// 'delay' holds the call until `script.releaseDelays()`, then answers
// `unavailable`. It lets a test interleave two requests deterministically.
export type TranscribeAnswer = string | ScriptedTranscription | AiError | 'delay';
export type ChatAnswer = string | AiError | 'delay';

const AI_ERRORS: ReadonlySet<string> = new Set<AiError>(['quota', 'unavailable', 'bad_response']);

// Charged when a scripted Whisper answer gives no duration. 10 s is a typical turn.
const DEFAULT_AUDIO_MS = 10_000;

export interface FakeAi extends AiAdapter {
  readonly script: {
    /** Queue answers for upcoming `transcribe` calls, used in order. */
    transcribe(...answers: TranscribeAnswer[]): void;
    /** Queue answers for upcoming `chat` calls, used in order, whatever the kind. */
    chat(...answers: ChatAnswer[]): void;
    /** Sticky answer for every `chat` call of this kind once the queue is empty. */
    whenAsked(kind: PromptKind, answer: ChatAnswer): void;
    /** Let every held 'delay' call finish. */
    releaseDelays(): void;
  };
  readonly calls: {
    transcribe: number;
    chat: Array<{ kind: PromptKind | null; messages: ChatMessage[]; options: ChatOptions }>;
  };
  /** Sum of the estimates this fake was charged, with the same functions the Worker uses. */
  neurons: number;
}

export function createFakeAi(): FakeAi {
  const transcribeQueue: TranscribeAnswer[] = [];
  const chatQueue: ChatAnswer[] = [];
  const sticky = new Map<PromptKind, ChatAnswer>();
  let held: Array<() => void> = [];

  const hold = (): Promise<void> =>
    new Promise<void>((resolve) => {
      held.push(resolve);
    });

  const ai: FakeAi = {
    calls: { transcribe: 0, chat: [] },
    neurons: 0,

    script: {
      transcribe(...answers) {
        transcribeQueue.push(...answers);
      },
      chat(...answers) {
        chatQueue.push(...answers);
      },
      whenAsked(kind, answer) {
        sticky.set(kind, answer);
      },
      releaseDelays() {
        const release = held;
        held = [];
        for (const resolve of release) resolve();
      },
    },

    async transcribe(audio: ArrayBuffer): Promise<Result<Transcription, AiError>> {
      ai.calls.transcribe += 1;
      const answer = transcribeQueue.shift();
      if (answer === undefined) {
        throw new Error(
          `FakeAi: unscripted transcribe call #${ai.calls.transcribe} (${audio.byteLength} bytes). ` +
            'Call script.transcribe(...) before the request that sends audio.',
        );
      }
      if (answer === 'delay') {
        await hold();
        return { ok: false, error: 'unavailable' };
      }
      if (typeof answer === 'string' && AI_ERRORS.has(answer)) {
        return { ok: false, error: answer as AiError };
      }
      const scripted: ScriptedTranscription = typeof answer === 'string' ? { text: answer } : (answer as ScriptedTranscription);
      const durationMs = scripted.durationMs ?? null;
      ai.neurons += whisperNeurons(durationMs ?? DEFAULT_AUDIO_MS);
      return { ok: true, value: { text: scripted.text, lang: scripted.lang ?? null, durationMs } };
    },

    async chat(messages: readonly ChatMessage[], options: ChatOptions): Promise<Result<string, AiError>> {
      const kind = detectPromptKind(messages);
      ai.calls.chat.push({ kind, messages: [...messages], options });
      const answer = chatQueue.shift() ?? (kind === null ? undefined : sticky.get(kind));
      if (answer === undefined) {
        throw new Error(
          `FakeAi: unscripted chat call #${ai.calls.chat.length} (prompt kind: ${kind ?? 'unknown'}). ` +
            'Call script.chat(...) or script.whenAsked(kind, ...) before the request that asks the model.',
        );
      }
      if (answer === 'delay') {
        await hold();
        return { ok: false, error: 'unavailable' };
      }
      const inChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      if (AI_ERRORS.has(answer)) {
        // A failed call may still have cost Neurons (US-07.4). Charge the input side.
        ai.neurons += llamaNeurons(inChars, 0);
        return { ok: false, error: answer as AiError };
      }
      ai.neurons += llamaNeurons(inChars, answer.length);
      return { ok: true, value: answer };
    },
  };

  return ai;
}
