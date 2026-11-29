// Stored dialogue lines and how they are rendered for prompts (US-32.3, US-11.8, US-17.1,
// design D6, D7, 6.7, 8.3). All functions are pure and never change their input.
//
// Caller text is scrubbed when it is written, not at the end of the call, so a secret read out
// loud never sits in D1, even for a call that is abandoned (D6).

import { FIELD_BOUNDS, bound, scrubDigitRuns, scrubSpokenDigits } from '../../core';
import type { DialogueLine, Lang, SpeakSpec } from '../../core';
import { renderSay } from '../../shared/i18n';
import type { PageId } from '../../shared/pages';
import type { Phase, StoredLine } from '../db/rows';

// Runs of this many digits, numerals or spoken words, are replaced (core limits.longDigitRun).
const MIN_RUN = 6;

// The last lines of a conversation that go into a screening prompt.
const PROMPT_LINES = 8;

// Each line in a prompt is bounded. Same bound as a model turn (core FIELD_BOUNDS.turnText).
const PROMPT_LINE_MAX = FIELD_BOUNDS.turnText;

// Haunt lines the classifier still sees, so a long Haunt cannot push the honest screening
// questions out of its view (D7).
const CLASSIFIER_HAUNT_LINES = 6;

// Matches digits written in groups ("4111 1111 1111 1111", "4111-1111"), with at most one
// separator between two digits. scrubDigitRuns alone would miss these.
const GROUPED_DIGITS = new RegExp(`[0-9](?:[\\s.\\-]?[0-9]){${MIN_RUN - 1},}`, 'g');

function scrubCaller(text: string, lang: Lang): string {
  const numerals = scrubDigitRuns(text.replace(GROUPED_DIGITS, '[number]'), MIN_RUN);
  return scrubSpokenDigits(numerals, lang, MIN_RUN);
}

export function appendCaller(
  lines: readonly StoredLine[],
  text: string,
  lang: Lang,
  at: number,
  phase: Phase,
): StoredLine[] {
  return [...lines, { r: 'c', t: scrubCaller(text, lang), at, p: phase }];
}

export function appendMachine(
  lines: readonly StoredLine[],
  say: SpeakSpec,
  at: number,
  phase: Phase,
): StoredLine[] {
  return [...lines, { r: 'm', say, at, p: phase }];
}

// A personal greeting renders as the standard greeting (renderSay), so owner text never
// reaches a prompt.
function toTurn(line: StoredLine, page: PageId): DialogueLine {
  return line.r === 'c'
    ? { role: 'caller', text: line.t }
    : { role: 'machine', text: renderSay(line.say, line.say.lang, page) };
}

export function forPrompt(lines: readonly StoredLine[], page: PageId): DialogueLine[] {
  return lines.slice(-PROMPT_LINES).map((line) => {
    const turn = toTurn(line, page);
    return { role: turn.role, text: bound(turn.text, PROMPT_LINE_MAX) };
  });
}

function totalLength(turns: readonly DialogueLine[]): number {
  return turns.reduce((sum, t) => sum + t.text.length, 0);
}

// Cuts every caller line to at most `cap` characters. Machine lines are never touched.
function capCallers(turns: readonly DialogueLine[], cap: number): DialogueLine[] {
  return turns.map((t) => (t.role === 'caller' && t.text.length > cap ? { role: t.role, text: bound(t.text, cap) } : t));
}

// The largest cap that makes the total fit, found by bisection. Lowering the cap only
// shortens the longest caller lines first, and no line is removed or emptied. If the machine
// lines alone are over the limit, the cap bottoms out at 1.
function fitCallers(turns: readonly DialogueLine[], limit: number): DialogueLine[] {
  let hi = turns.reduce((max, t) => (t.role === 'caller' ? Math.max(max, t.text.length) : max), 1);
  let lo = 1;
  if (totalLength(capCallers(turns, hi)) <= limit) return capCallers(turns, hi);
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (totalLength(capCallers(turns, mid)) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return capCallers(turns, lo);
}

export function classifierTurns(lines: readonly StoredLine[], page: PageId): DialogueLine[] {
  const limit = FIELD_BOUNDS.briefTranscript;

  // Indexes of the haunt lines to keep: the last CLASSIFIER_HAUNT_LINES, oldest dropped first.
  const hauntIdx: number[] = [];
  lines.forEach((line, i) => {
    if (line.p === 'haunt') hauntIdx.push(i);
  });
  let keptHaunt = hauntIdx.slice(-CLASSIFIER_HAUNT_LINES);

  const build = (haunt: readonly number[]): DialogueLine[] => {
    const keep = new Set(haunt);
    const out: DialogueLine[] = [];
    lines.forEach((line, i) => {
      if (line.p === 'screen' || keep.has(i)) out.push(toTurn(line, page));
    });
    return out;
  };

  let turns = build(keptHaunt);
  while (totalLength(turns) > limit && keptHaunt.length > 0) {
    keptHaunt = keptHaunt.slice(1);
    turns = build(keptHaunt);
  }
  return totalLength(turns) > limit ? fitCallers(turns, limit) : turns;
}
