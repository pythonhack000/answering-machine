// Neuron estimates for Workers AI calls (US-07.5, design 3, O-11).
// The daily Free allowance is 10 000 Neurons. These numbers feed `usage_daily`,
// so the budget gate in budget.ts can act before the real quota error.
//
// Source: Workers AI pricing page, recalled 2026-11-29, not yet re-checked (O-11).
// scripts/smoke-ai.ts prints real usage. Update the date here when it has been run.

// @cf/openai/whisper-large-v3-turbo, Neurons per audio minute.
const WHISPER_PER_MIN = 46.63;
// @cf/meta/llama-3.1-8b-instruct, Neurons per million input tokens.
const LLAMA_IN_PER_M = 25_608;
// @cf/meta/llama-3.1-8b-instruct, Neurons per million output tokens.
const LLAMA_OUT_PER_M = 75_147;
// Margin so the counter errs on the high side. A low count would let the real
// quota run out before the "out of tape" gate closes.
const SAFETY = 1.15;
// The Worker has no tokenizer. Three characters per token overcounts Latin text
// and is close for Cyrillic, which is the safe direction.
const CHARS_PER_TOKEN = 3;

/** Neurons for one Whisper call, prorated on the audio duration in milliseconds. */
export const whisperNeurons = (audioMs: number): number =>
  (audioMs / 60_000) * WHISPER_PER_MIN * SAFETY;

/** Neurons for one Llama call, from input and output sizes in characters. */
export const llamaNeurons = (inChars: number, outChars: number): number => {
  const inTokens = Math.ceil(inChars / CHARS_PER_TOKEN);
  const outTokens = Math.ceil(outChars / CHARS_PER_TOKEN);
  return ((inTokens * LLAMA_IN_PER_M + outTokens * LLAMA_OUT_PER_M) / 1e6) * SAFETY;
};
