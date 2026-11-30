// Property tests of the page model (P65, design 13.3): PW-2, PW-4, PW-5, PW-11, PW-13, PW-14,
// PW-15, PW-16 and PW-19.
//
// The sequences come from `arbInputSequence`. A bare random sequence seldom gets past the intro
// screen, so each property also runs behind a guided prefix (tap, microphone granted, start
// answer), in a normal and in a Haunt flavour. Without the Haunt flavour the tick rules (PW-15)
// would pass because no tick could ever be planned.
//
// `checkTrace` (helpers/invariants.ts) holds the per-step rules of PW-2, PW-4, PW-5 and PW-14.
// Numbers and tokens are invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MIN_HOLD_MS } from '../../src/call/constants';
import { waitingForCaller } from '../../src/call/model/derive';
import { reduce } from '../../src/call/model/reduce';
import { timersFor } from '../../src/call/model/timers';
import type { Cmd, Input, Model } from '../../src/call/model/types';
import { toViewModel } from '../../src/call/model/view-model';
import type { ViewModel } from '../../src/call/model/view-model';
import { decide } from '../../src/call/protocol/net-plan';
import type { WireAction } from '../../src/call/protocol/wire';
import { I18N } from '../../src/shared/i18n/index';
import { RUNS } from '../core/helpers/fc-runs';
import { arbAttempts, arbInputSequence, arbLang, arbRaw, arbRequestKind } from './helpers/arbitraries';
import { checkTrace } from './helpers/invariants';
import { introModel, liveModel, speakResp } from './helpers/model-fixtures';
import { runInputs } from './helpers/run';
import type { Trace } from './helpers/run';

// ---- sequences ----

const TOKEN = 'tok-prop-0001-abcd';

/** Tap, microphone granted, start answer. The Haunt flavour ends on a possessed line with no listen. */
function prefix(haunt: boolean): readonly Input[] {
  const response = haunt
    ? speakResp('ask_who', { seq: 1, callToken: TOKEN, style: 'possessed' })
    : speakResp('greeting', { seq: 1, callToken: TOKEN, then: [{ tag: 'listen' }] });
  return [
    { tag: 'call_tapped' },
    { tag: 'mic_result', result: 'granted' },
    { tag: 'response', req: 'start', event: null, response },
    { tag: 'line_finished', id: 0 },
  ];
}

const arbBare: fc.Arbitrary<readonly Input[]> = arbInputSequence;
const arbGuided: fc.Arbitrary<readonly Input[]> = fc
  .tuple(fc.boolean(), arbInputSequence)
  .map(([haunt, rest]) => [...prefix(haunt), ...rest]);
const arbAny: fc.Arbitrary<readonly Input[]> = fc.oneof(arbBare, arbGuided);

const traceOf = (inputs: readonly Input[]): Trace => runInputs(reduce, introModel(), inputs);

const isApi = (c: Cmd): boolean => c.tag === 'api_start' || c.tag === 'api_event' || c.tag === 'api_turn';

// ---- PW-2, PW-4, PW-5, PW-14: the trace invariants ----

describe('PW-2: every request carries the seq of the last applied response', () => {
  it('holds for arbitrary input sequences', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        const trace = traceOf(inputs);
        checkTrace(trace);
        for (const step of trace) {
          const pre = step.model.stage;
          for (const c of step.cmds) {
            if (c.tag !== 'api_event' && c.tag !== 'api_turn' && c.tag !== 'beacon_hangup') continue;
            const expected =
              step.input.tag === 'response'
                ? step.input.response.seq
                : pre.tag === 'live'
                  ? pre.live.wire.seq
                  : pre.tag === 'ended' && pre.tail !== null
                    ? pre.tail.seq
                    : null;
            expect(c.seq).toBe(expected);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('PW-4: nothing is requested after the end except the hangup tail', () => {
  it('holds for arbitrary input sequences', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        const trace = traceOf(inputs);
        checkTrace(trace);
        for (const step of trace) {
          if (step.model2.stage.tag !== 'ended') continue;
          for (const c of step.cmds) {
            if (!isApi(c)) continue;
            expect(c.tag === 'api_event' && c.event.tag === 'hangup').toBe(true);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('a pagehide or a hang-up tap on a drained ended call sends nothing more', () => {
    const ended: Model = {
      ...introModel(),
      stage: { tag: 'ended', end: { kind: 'done' }, line: null, number: null, tail: null },
    };
    fc.assert(
      fc.property(arbInputSequence, (inputs) => {
        const trace = runInputs(reduce, ended, inputs);
        for (const step of trace) expect(step.cmds.filter(isApi)).toEqual([]);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('PW-5: at most one request is in flight', () => {
  it('holds for arbitrary input sequences', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        const trace = traceOf(inputs);
        checkTrace(trace);
        for (const step of trace) expect(step.cmds.filter(isApi).length).toBeLessThanOrEqual(1);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('PW-14: release_mic exactly once on every end path', () => {
  it('holds for arbitrary input sequences', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        checkTrace(traceOf(inputs));
      }),
      { numRuns: RUNS },
    );
  });

  it('is emitted when the call is hung up from a live call', () => {
    const out = reduce(liveModel({ talk: 'ready' }), { tag: 'hangup_tapped' });
    expect(out.cmds.filter((c) => c.tag === 'release_mic')).toHaveLength(1);
  });
});

// ---- PW-11: a short hold is never sent ----

describe('PW-11: a hold shorter than MIN_HOLD_MS sends nothing', () => {
  it('emits no api_turn and sets hold_hint, for any short hold', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MIN_HOLD_MS - 1 }), (heldMs) => {
        const out = reduce(liveModel({ talk: 'held' }), { tag: 'release', heldMs });
        expect(out.cmds.some((c) => c.tag === 'api_turn' || c.tag === 'stop_recording')).toBe(false);
        const stage = out.model.stage;
        expect(stage.tag).toBe('live');
        if (stage.tag === 'live') {
          expect(stage.live.hint).toBe('hold_hint');
          expect(stage.live.inFlight).toBeNull();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('emits no api_turn on a short release anywhere in an arbitrary sequence', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        for (const step of traceOf(inputs)) {
          if (step.input.tag === 'release' && step.input.heldMs < MIN_HOLD_MS) {
            expect(step.cmds.some((c) => c.tag === 'api_turn')).toBe(false);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });
});

// ---- PW-13: the caller only sees table text ----

// The chips name each language in its own language (view-model.ts), so they are not table keys.
const CHIP_NAMES: readonly string[] = ['English', 'Русский', 'Тоҷикӣ'];

const TABLE_TEXTS: ReadonlySet<string> = new Set([
  ...CHIP_NAMES,
  ...Object.values(I18N).flatMap((table) => Object.values(table)),
]);

/** Texts the model itself carries: the machine's own lines, rendered by the reducer. */
function lineTexts(m: Model): string[] {
  const stage = m.stage;
  if (stage.tag === 'live') return stage.live.line === null ? [] : [stage.live.line.text];
  if (stage.tag === 'ended') return stage.line === null ? [] : [stage.line.text];
  return [];
}

function isAllowed(s: string, m: Model): boolean {
  if (TABLE_TEXTS.has(s)) return true;
  if (lineTexts(m).includes(s)) return true;
  const stage = m.stage;
  if (stage.tag === 'ended' && stage.number !== null) {
    const number = stage.number;
    for (const table of Object.values(I18N)) {
      const template = table['ended_number'];
      if (template !== undefined && s === template.split('{digits}').join(number)) return true;
    }
  }
  // "Too many calls. 5 min": a table text plus a bounded number of minutes and a unit.
  for (const table of Object.values(I18N)) {
    const base = table['too_many_calls'];
    if (base === undefined || !s.startsWith(`${base} `)) continue;
    if (/^\d{1,2} (min|мин|дақ)$/.test(s.slice(base.length + 1))) return true;
  }
  return false;
}

/** Every string of the view-model that a caller reads or hears. */
function visibleTexts(vm: ViewModel): string[] {
  const out: string[] = [vm.pageLabel];
  const add = (s: string | null): void => {
    if (s !== null) out.push(s);
  };
  add(vm.status);
  add(vm.tajikNote);
  add(vm.noVoice);
  if (vm.notices !== null) out.push(vm.notices.machine, vm.notices.recording, vm.notices.number, vm.notices.privacyLink);
  if (vm.announce !== null) out.push(vm.announce.text);
  const s = vm.screen;
  switch (s.kind) {
    case 'intro':
      out.push(s.title, s.sub);
      add(s.problem);
      break;
    case 'line':
      out.push(s.text);
      break;
    case 'readback':
      out.push(s.sentence);
      break;
    case 'keypad':
      add(s.invalidMsg);
      break;
    case 'end':
      out.push(s.text);
      add(s.sub);
      add(s.number);
      break;
  }
  const c = vm.controls;
  switch (c.kind) {
    case 'intro':
      for (const chip of c.langs) out.push(chip.name);
      break;
    case 'call':
      out.push(c.talkLabel);
      add(c.hint);
      break;
    case 'keypad':
    case 'end':
      break;
  }
  return out;
}

// A status number or an error code in a caller-facing text is a leak.
const LEAK = /\b[45]\d\d\b|bad_request|unsupported_media_type|payload_too_large|audio_too_long|rate_limited|ai_unavailable|unauthorized|not_found|internal/;

function expectOnlyAllowedTexts(m: Model): void {
  for (const text of visibleTexts(toViewModel(m))) {
    expect(isAllowed(text, m), `not an i18n member or a line of the call: ${JSON.stringify(text)}`).toBe(true);
    expect(LEAK.test(text), `leaks a code: ${JSON.stringify(text)}`).toBe(false);
  }
}

describe('PW-13: every visible string is an i18n member or the server line', () => {
  it('holds after any HTTP or network outcome has gone through `decide` and the reducer', () => {
    fc.assert(
      fc.property(arbRequestKind, arbAttempts, arbRaw, arbLang, (kind, attempts, raw, lang) => {
        const base = { pickedLang: lang, chromeLang: lang };
        const before: Model =
          kind === 'start'
            ? { ...introModel(base), stage: { tag: 'connecting', step: 'start' } }
            : liveModel({ inFlight: { kind, event: kind === 'event' ? { tag: 'speech_done' } : null } }, base);
        const d = decide(kind, attempts, raw);
        let after: Model = before;
        if (d.tag === 'fail') {
          after = reduce(before, { tag: 'request_failed', req: kind, failure: d.failure }).model;
        } else if (d.tag === 'ok') {
          const response =
            kind === 'start' ? speakResp('ask_who', { callToken: TOKEN, lang }) : speakResp('ask_who', { lang });
          const event = kind === 'event' ? ({ tag: 'speech_done' } as const) : null;
          after = reduce(before, { tag: 'response', req: kind, event, response }).model;
        }
        expectOnlyAllowedTexts(before);
        expectOnlyAllowedTexts(after);
      }),
      { numRuns: RUNS },
    );
  });

  it('holds in every model of an arbitrary input sequence', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        for (const step of traceOf(inputs)) expectOnlyAllowedTexts(step.model2);
      }),
      { numRuns: RUNS },
    );
  });
});

// ---- PW-15: ticks only while Haunt is waiting ----

describe('PW-15: a tick command appears only under Haunt waiting', () => {
  it('holds for arbitrary input sequences, and timersFor plans tickMs under the same condition only', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        for (const step of traceOf(inputs)) {
          const pre = step.model.stage;
          for (const c of step.cmds) {
            if (c.tag !== 'api_event' || c.kind !== 'tick') continue;
            expect(pre.tag).toBe('live');
            if (pre.tag === 'live') {
              expect(pre.live.hauntWait).toBe(true);
              expect(waitingForCaller(pre.live)).toBe(true);
              expect(pre.live.inFlight).toBeNull();
            }
          }
          for (const m of [step.model, step.model2]) {
            const plan = timersFor(m);
            const stage = m.stage;
            const expected = stage.tag === 'live' && stage.live.hauntWait && waitingForCaller(stage.live);
            expect(plan.tickMs !== null).toBe(expected);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('is not vacuous: a waiting Haunt call ticks, and a normal one does not', () => {
    const haunt = reduce(liveModel({ hauntWait: true }), { tag: 'tick' });
    expect(haunt.cmds.map((c) => c.tag)).toEqual(['api_event']);
    const normal = reduce(liveModel({ hauntWait: false }), { tag: 'tick' });
    expect(normal.cmds).toEqual([]);
  });
});

// ---- PW-16: the line style changes nothing but show_line.style ----

const flipStyle = (s: 'normal' | 'possessed'): 'normal' | 'possessed' => (s === 'normal' ? 'possessed' : 'normal');

function flipAction(a: WireAction): WireAction {
  return a.tag === 'speak' ? { ...a, style: flipStyle(a.style) } : a;
}

function flipLine<L extends { readonly style: 'normal' | 'possessed' } | null>(line: L): L {
  return (line === null ? line : { ...line, style: flipStyle(line.style) }) as L;
}

function flipModel(m: Model): Model {
  const stage = m.stage;
  if (stage.tag === 'live') {
    const live = stage.live;
    return { ...m, stage: { tag: 'live', live: { ...live, line: flipLine(live.line), queue: live.queue.map(flipAction) } } };
  }
  if (stage.tag === 'ended') return { ...m, stage: { ...stage, line: flipLine(stage.line) } };
  return m;
}

function flipInput(i: Input): Input {
  if (i.tag !== 'response') return i;
  return { ...i, response: { ...i.response, actions: i.response.actions.map(flipAction) } };
}

/** Commands with `show_line.style` erased, so two runs compare equal when only the style differs. */
function withoutStyle(cmds: readonly Cmd[]): Cmd[] {
  return cmds.map((c): Cmd => (c.tag === 'show_line' ? { ...c, line: { ...c.line, style: 'normal' } } : c));
}

describe('PW-16: flipping the style of every line changes only show_line.style', () => {
  it('leaves toViewModel and the other commands unchanged, for arbitrary sequences', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        for (const step of traceOf(inputs)) {
          expect(toViewModel(flipModel(step.model))).toEqual(toViewModel(step.model));
          const flipped = reduce(flipModel(step.model), flipInput(step.input));
          expect(withoutStyle(flipped.cmds)).toEqual(withoutStyle(step.cmds));
          expect(toViewModel(flipped.model)).toEqual(toViewModel(step.model2));
        }
      }),
      { numRuns: RUNS },
    );
  });
});

// ---- PW-19: no dead end ----

describe('PW-19: a live call with nothing in flight and no line always has a way forward', () => {
  it('holds in every model of an arbitrary input sequence', () => {
    fc.assert(
      fc.property(arbAny, (inputs) => {
        for (const step of traceOf(inputs)) {
          const m = step.model2;
          if (m.stage.tag !== 'live') continue;
          const live = m.stage.live;
          if (live.inFlight !== null || live.lineActive) continue;
          const vm = toViewModel(m);
          const plan = timersFor(m);
          const draining = live.queue.length > 0 || live.respEnded !== null || live.speechDoneDue;
          // A hold or a stop in progress ends by a release or a recorder result, both caller or
          // shell inputs. Design 5.7 lists them as states of the talk button.
          const recording = live.talk === 'held' || live.talk === 'stopping';
          const talkReady = live.talk === 'ready' || live.talk === 'arming';
          const keypad = live.keypad.open || live.typeNumberVisible;
          const yesNo = vm.controls.kind === 'call' && vm.controls.yesNo === 'enabled';
          const timer = plan.tickMs !== null || plan.idleMs !== null;
          expect(
            talkReady || keypad || yesNo || draining || recording || timer,
            `dead end at step input ${step.input.tag}, talk ${live.talk}`,
          ).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });
});
