// Manual smoke test for the real Workers AI models on the Free plan (W148, US-33.5, O-6, O-11,
// worker-api design 11.6). It is not part of `npm test` and `npm run check`.
//
// Run:   npx tsx scripts/smoke-ai.ts
// Needs: a Cloudflare login (`wrangler login`) and `wrangler.toml` in the current directory.
//
// How it reaches the models: `getPlatformProxy` from wrangler loads the same `wrangler.toml`
// that `wrangler dev` uses and hands back the real `AI` binding (Workers AI always runs on
// Cloudflare, so these calls spend this account's Neurons). The script calls the binding
// directly instead of going through the HTTP API, because the API hides the raw error shapes
// and Whisper fields this script exists to record.
//
// Audio: no audio file ships in the repo (tech.md). Point these variables at short invented
// recordings you made yourself. A missing variable skips that step and says so.
//   SMOKE_RU_AUDIO     a short Russian sample
//   SMOKE_TG_AUDIO     a short Tajik sample
//   SMOKE_AUDIO_10S    a recording of about 10 s, uploaded as declared 10 000 ms
//   SMOKE_AUDIO_60S    a recording of about 60 s, uploaded as declared 60 000 ms
//
// What to do with the output (task W148):
//   1. Neuron numbers   -> comments in src/worker/neurons.ts and src/worker/ai.ts. Compare with
//                          the usage shown in the Cloudflare dashboard, since the binding does
//                          not report usage. Update the "recalled" date when checked.
//   2. PBKDF2 CPU       -> PIN_ITERATIONS in src/worker/routes/owner-auth.ts.
//   3. Upload sizes     -> MAX_UPLOAD_BYTES in src/worker/routes/call-turn.ts.
//   4. Quota error shape and Whisper fields -> src/worker/ai-errors.ts and the errors fixture.

import { readFile } from 'node:fs/promises';
import { getPlatformProxy } from 'wrangler';
import {
  parseClassifierOutput,
  parseHauntTurn,
  parseScreeningTurn,
  type CheckMessageInput,
  type ClassifierInput,
  type HauntTurnInput,
  type ScreeningTurnInput,
} from '../src/core';
import { base64Chunked, pbkdf2 } from '../src/worker/crypto';
import { isQuotaError } from '../src/worker/ai-errors';
import { llamaNeurons, whisperNeurons } from '../src/worker/neurons';
import {
  CLASSIFIER_OPTIONS,
  HAUNT_OPTIONS,
  SCREENING_OPTIONS,
  checkMessageMessages,
  classifierMessages,
  hauntMessages,
  screeningMessages,
} from '../src/worker/prompts';

const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
// Live check on 2026-11-30: @cf/meta/llama-3.1-8b-instruct now fails with
// '5028: @cf/meta/infire-llama-3.1-8b-instruct was deprecated on 2026-05-30'. The owner picked
// the 70B fp8-fast model. Same check: llama-3.1-8b-instruct-fast (0.4 s) called a fake bank
// call SALES, llama-3.2-3b-instruct (0.3 s) said SCAM, and this model (1.5 s) said SCAM with
// the best Russian.
//
// Price, recalled on 2026-11-30, NOT read from the platform: about 26,668 Neurons per million
// input tokens and 204,805 Neurons per million output tokens (USD 0.293 and 2.253 per million
// tokens, at USD 0.011 per 1,000 Neurons). These numbers must be checked against the Cloudflare
// dashboard / pricing page before anyone relies on them. The output rate is about 7.7 times the
// input rate, so a 10,000 Neuron/day Free allowance goes much faster than with the 8B model.
// The Neuron estimate printed below comes from llamaNeurons() in src/worker/neurons.ts, which
// must carry these rates too, or the estimate is for the old model.
const LLAMA_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// Upload size reference: 60 s of Opus at 128 kbit/s, the figure behind MAX_UPLOAD_BYTES.
const BYTES_PER_SECOND_REF = 16_000;
const FREE_CPU_LIMIT_MS = 10;

interface Runner {
  run(model: string, input: unknown): Promise<unknown>;
}

type Outcome =
  | { readonly ok: true; readonly value: unknown; readonly ms: number }
  | { readonly ok: false; readonly ms: number; readonly shape: string; readonly quota: boolean; readonly forbidden: boolean };

let totalNeurons = 0;
let quotaSeen = false;
let forbiddenSeen = false;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}

// Prints the error as the binding raised it: names, codes and a short message, following the
// cause chain a few levels. This is the "403 or quota error shape" the task asks for.
function describeError(e: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = e;
  for (let depth = 0; depth < 5 && isRecord(current) && !seen.has(current); depth += 1) {
    seen.add(current);
    const fields: string[] = [];
    for (const key of ['name', 'code', 'status', 'statusCode']) {
      const v = current[key];
      if (typeof v === 'string' || typeof v === 'number') fields.push(`${key}=${String(v)}`);
    }
    const message = current['message'];
    if (typeof message === 'string') fields.push(`message=${JSON.stringify(message.slice(0, 300))}`);
    fields.push(`keys=[${Object.keys(current).join(',')}]`);
    parts.push(fields.join(' '));
    current = current['cause'];
  }
  if (parts.length === 0) parts.push(`non-object throw: ${typeof e} ${String(e).slice(0, 200)}`);
  return parts.join(' <- cause: ');
}

function looksForbidden(e: unknown, shape: string): boolean {
  if (isRecord(e) && (e['status'] === 403 || e['statusCode'] === 403 || e['code'] === 403)) return true;
  return /\b403\b|forbidden|not allowed on the free/i.test(shape);
}

async function callBinding(binding: Runner, model: string, input: unknown): Promise<Outcome> {
  const started = performance.now();
  try {
    const value = await binding.run(model, input);
    return { ok: true, value, ms: performance.now() - started };
  } catch (e: unknown) {
    const shape = describeError(e);
    const quota = isQuotaError(e);
    const forbidden = looksForbidden(e, shape);
    quotaSeen ||= quota;
    forbiddenSeen ||= forbidden;
    return { ok: false, ms: performance.now() - started, shape, quota, forbidden };
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function report(name: string, outcome: Outcome, neurons: number, extra: readonly string[] = []): void {
  totalNeurons += neurons;
  if (outcome.ok) {
    console.log(`[ok]   ${name}: ${outcome.ms.toFixed(0)} ms, about ${neurons.toFixed(1)} Neurons`);
  } else {
    console.log(
      `[FAIL] ${name}: ${outcome.ms.toFixed(0)} ms, quota=${outcome.quota}, 403=${outcome.forbidden}\n       ${outcome.shape}`,
    );
  }
  for (const line of extra) console.log(`       ${line}`);
}

// Same reads as the adapter in src/worker/ai.ts, so the smoke run checks the shapes it relies on.
function readChat(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const choices = value['choices'];
  if (Array.isArray(choices) && isRecord(choices[0]) && isRecord(choices[0]['message'])) {
    const content = choices[0]['message']['content'];
    if (typeof content === 'string') return content;
  }
  return null;
}

async function readOptional(name: string): Promise<Uint8Array | null> {
  const path = process.env[name];
  if (path === undefined || path === '') {
    console.log(`[skip] ${name} is not set`);
    return null;
  }
  return new Uint8Array(await readFile(path));
}

// Whisper: base64 time, then the call. Prints the fields of `transcription_info`, which is how
// the duration field (O-11) and the Tajik language label get confirmed.
async function whisperStep(
  binding: Runner,
  label: string,
  audio: Uint8Array,
  declaredMs: number,
): Promise<void> {
  const t0 = performance.now();
  const encoded = base64Chunked(audio);
  const encodeMs = performance.now() - t0;
  const kbps = declaredMs > 0 ? (audio.length * 8) / declaredMs : 0;
  const outcome = await callBinding(binding, WHISPER_MODEL, { audio: encoded });
  const extra = [
    `bytes=${audio.length} (${(audio.length / (declaredMs / 1000)).toFixed(0)} B/s, about ${kbps.toFixed(0)} kbit/s), base64 ${encodeMs.toFixed(1)} ms (Node wall time)`,
  ];
  if (outcome.ok && isRecord(outcome.value)) {
    const v = outcome.value;
    extra.push(`top-level keys=[${Object.keys(v).join(',')}], text length=${typeof v['text'] === 'string' ? v['text'].length : 'n/a'}`);
    const info = v['transcription_info'];
    if (isRecord(info)) {
      extra.push(`transcription_info: ${JSON.stringify(info)}`);
    } else {
      extra.push('transcription_info: absent');
    }
  } else if (outcome.ok) {
    extra.push(`unexpected answer type: ${typeof outcome.value}`);
  }
  report(`Whisper ${label}`, outcome, whisperNeurons(declaredMs), extra);
}

// Base64 time for a body of the stated size, without calling the model. Node wall time is only
// a guide: the Workers Free limit is CPU time, measured by the platform.
function base64Timing(label: string, seconds: number): void {
  const bytes = new Uint8Array(seconds * BYTES_PER_SECOND_REF);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) & 0xff;
  const t0 = performance.now();
  const cpu0 = process.cpuUsage();
  base64Chunked(bytes);
  const cpu = process.cpuUsage(cpu0);
  console.log(
    `[time] base64 of ${label} (${bytes.length} bytes): wall ${(performance.now() - t0).toFixed(1)} ms, cpu ${((cpu.user + cpu.system) / 1000).toFixed(1)} ms`,
  );
}

async function llmStep(
  binding: Runner,
  name: string,
  messages: readonly { readonly role: 'system' | 'user'; readonly content: string }[],
  options: { readonly temperature: number; readonly maxTokens: number },
  check: (raw: string) => string,
): Promise<void> {
  const outcome = await callBinding(binding, LLAMA_MODEL, {
    messages,
    temperature: options.temperature,
    max_tokens: options.maxTokens,
  });
  const inChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  let outChars = 0;
  const extra: string[] = [];
  if (outcome.ok) {
    const content = readChat(outcome.value);
    if (content === null) {
      extra.push(`no choices[0].message.content. keys=[${isRecord(outcome.value) ? Object.keys(outcome.value).join(',') : typeof outcome.value}]`);
    } else {
      outChars = content.length;
      extra.push(`input ${inChars} chars, output ${outChars} chars`);
      extra.push(`core parser: ${check(content)}`);
    }
  }
  report(name, outcome, llamaNeurons(inChars, outChars), extra);
}

// PBKDF2 at the two candidate iteration counts. Five runs each. CPU time comes from the Node
// process, so it shows the order of magnitude and the ratio. The Workers Free limit (10 ms)
// is only confirmed by deploying and logging a real login, which is a manual follow-up.
async function pbkdfStep(): Promise<void> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  for (const iterations of [50_000, 100_000]) {
    const wall: number[] = [];
    const cpuMs: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const cpu0 = process.cpuUsage();
      const t0 = performance.now();
      await pbkdf2('000000', salt, iterations);
      wall.push(performance.now() - t0);
      const cpu = process.cpuUsage(cpu0);
      cpuMs.push((cpu.user + cpu.system) / 1000);
    }
    const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
    console.log(
      `[time] PBKDF2-SHA-256 ${iterations} iterations: median wall ${median(wall).toFixed(1)} ms, median cpu ${median(cpuMs).toFixed(1)} ms (Free limit ${FREE_CPU_LIMIT_MS} ms per request)`,
    );
  }
}

async function main(): Promise<void> {
  const proxy = await getPlatformProxy<{ AI: Runner }>();
  try {
    const binding = proxy.env.AI;

    section('Whisper (real audio, set the SMOKE_* variables)');
    const ru = await readOptional('SMOKE_RU_AUDIO');
    if (ru !== null) await whisperStep(binding, 'Russian sample', ru, 10_000);
    const tg = await readOptional('SMOKE_TG_AUDIO');
    if (tg !== null) await whisperStep(binding, 'Tajik sample', tg, 10_000);
    const ten = await readOptional('SMOKE_AUDIO_10S');
    if (ten !== null) await whisperStep(binding, '10 s upload', ten, 10_000);
    const sixty = await readOptional('SMOKE_AUDIO_60S');
    if (sixty !== null) await whisperStep(binding, '60 s upload', sixty, 60_000);
    console.log(`[info] MAX_UPLOAD_BYTES is the size of 60 s at ${BYTES_PER_SECOND_REF} B/s plus margin. Compare with the B/s printed above.`);

    section('Base64 time for 10 s and 60 s bodies');
    base64Timing('10 s', 10);
    base64Timing('60 s', 60);

    if (quotaSeen) {
      console.log('\nQuota error seen. Stopping before the LLM steps so the run does not loop on a spent allowance.');
    } else {
      section('Llama (invented dialogue)');
      const screening: ScreeningTurnInput = {
        callLang: 'en',
        dialogue: [
          { role: 'machine', text: "Hello. You've reached the answering machine. Who's calling, and what's it about?" },
          { role: 'caller', text: 'Hi, I saw the listing for the blue bicycle. Is it still there?' },
        ],
        questionsAsked: 1,
        questionsLeft: 3,
        slotsMissing: ['name', 'subject'],
        page: { from: 'default' },
        transcriptMayHaveErrors: false,
        repair: null,
      };
      await llmStep(binding, 'screening turn', screeningMessages(screening), SCREENING_OPTIONS, (raw) => {
        const r = parseScreeningTurn(raw);
        return r.ok ? 'ok' : `error ${r.error.code}`;
      });

      const haunt: HauntTurnInput = {
        callLang: 'en',
        lastCallerText: 'Your account is blocked. Please tell me the code from the message.',
        avoidMove: null,
        turnIndex: 3,
        repair: null,
      };
      await llmStep(binding, 'Haunt turn', hauntMessages(haunt), HAUNT_OPTIONS, (raw) => {
        const r = parseHauntTurn(raw);
        return r.ok ? `ok, move=${r.value.move}` : `error ${r.error.code}`;
      });

      const classifier: ClassifierInput = {
        ownerLang: 'en',
        callerLang: 'en',
        turns: [
          { role: 'machine', text: "Hello. You've reached the answering machine. Who's calling, and what's it about?" },
          { role: 'caller', text: 'This is the security department of your bank. Your account is blocked.' },
          { role: 'machine', text: 'Which bank is this?' },
          { role: 'caller', text: 'Just tell me the code from the SMS right now, it is urgent.' },
        ],
        numberStatus: 'refused',
        transcriptMayHaveErrors: false,
        page: { from: 'default' },
        repair: null,
      };
      await llmStep(binding, 'classifier', classifierMessages(classifier), CLASSIFIER_OPTIONS, (raw) => {
        const r = parseClassifierOutput(raw, 'en');
        return r.ok ? `ok, kind=${String(r.value.kind)}` : `error ${r.error.code}`;
      });

      const check: CheckMessageInput = {
        ownerLang: 'en',
        text: 'Your parcel is held. Pay the fee at the link in this message today.',
        source: 'text',
        transcriptMayHaveErrors: false,
        repair: null,
      };
      await llmStep(binding, 'check a message', checkMessageMessages(check), CLASSIFIER_OPTIONS, (raw) => {
        const r = parseClassifierOutput(raw, 'en');
        return r.ok ? `ok, kind=${String(r.value.kind)}` : `error ${r.error.code}`;
      });
    }

    section('PBKDF2 CPU');
    await pbkdfStep();

    section('Summary');
    console.log(`Estimated Neurons spent by this run: about ${totalNeurons.toFixed(1)} (from neurons.ts, not from the platform).`);
    console.log(`403 seen: ${forbiddenSeen}. Quota error seen: ${quotaSeen}.`);
    console.log('Next: compare with the dashboard, then update neurons.ts comments, PIN_ITERATIONS and MAX_UPLOAD_BYTES.');
  } finally {
    await proxy.dispose();
  }
}

main().catch((e: unknown) => {
  console.error(`smoke-ai failed: ${describeError(e)}`);
  process.exitCode = 1;
});
