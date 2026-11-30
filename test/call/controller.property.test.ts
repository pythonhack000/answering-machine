// Controller property test (P87, design 13.3 and US-24.3).
// The controller from `src/call/ui/controller.ts` (P88) runs with the fake ports of
// `helpers/fake-ports.ts` and the loopback server of `helpers/loopback.ts`, which runs the REAL
// core `step`. Each run has two phases:
//   1. a guided prefix plus a random suffix of caller acts (`arbGuidedRun`), executed through the
//      controller. A small driver settles the ports (typing, speech, clip, beep, answers) before
//      each act, so the run reaches the read-back, the keypad and Haunt waiting;
//   2. up to 30 chaotic events: UI inputs, late or repeated port callbacks, requests answered in
//      any order, clock jumps and holds.
// After every step the harness checks these rules (US-24.3):
//   - the microphone is muted outside a hold (hot only while the model says `held` or `stopping`);
//   - no recording starts, and none runs, while a line is active;
//   - no request after the call ended, except the single hangup tail (event or beacon);
//   - every track is stopped on every end, exactly once;
//   - no `haunt_tick` request outside Haunt waiting;
//   - at most one request in flight at the port, counted per call. A request of an earlier call
//     that is still unanswered after "Call again" does not count against the new call.
// The api answers only when the test says so (the gate below), so overlapping requests would show.
// Nothing here touches a browser API, the network, real timers or Workers AI (US-24.6).
// Transcripts and numbers are invented (privacy.md section 7).

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BEEP_MS, HAUNT_TICK_MS, IDLE_HANGUP_MS, LINE_PAUSE_MS, MIN_HOLD_MS } from '../../src/call/constants';
import type { PadKey } from '../../src/call/input/keypad';
import type { ApiPort, ClipFetch, Outcome, Ports } from '../../src/call/io/ports';
import type { Input, Live, Model } from '../../src/call/model/types';
import { createController } from '../../src/call/ui/controller';
import { RUNS } from '../core/helpers/fc-runs';
import { FAKE_VOICES, createFakePorts } from './helpers/fake-ports';
import type { FakePorts } from './helpers/fake-ports';
import { arbGuidedRun, createLoopbackServer } from './helpers/loopback';
import type { CallerAct, GuidedRun, LoopbackServer } from './helpers/loopback';

// ---------------------------------------------------------------------------
// Configuration of the fake world
// ---------------------------------------------------------------------------

interface Config {
  readonly mic: 'granted' | 'denied' | 'unavailable';
  readonly beepMs: number;
  readonly beginOk: boolean;
  readonly emptyRecording: boolean;
  readonly voices: 'both' | 'english' | 'empty';
  readonly clip: 'ok' | 'missing' | 'cannot_play';
  readonly autoEnd: boolean;
}

const arbConfig: fc.Arbitrary<Config> = fc.record({
  mic: fc.constantFrom<Config['mic']>(
    'granted', 'granted', 'granted', 'granted', 'granted', 'granted', 'granted', 'granted', 'denied', 'unavailable',
  ),
  beepMs: fc.constantFrom(500, 500, 500, 0),
  beginOk: fc.constantFrom(true, true, true, true, true, true, true, true, true, false),
  emptyRecording: fc.constantFrom(false, false, false, false, false, false, false, false, false, true),
  voices: fc.constantFrom<Config['voices']>('both', 'both', 'both', 'english', 'empty'),
  clip: fc.constantFrom<Config['clip']>('ok', 'ok', 'missing', 'cannot_play'),
  autoEnd: fc.constantFrom(false, false, false, true),
});

const CLIP_RESULTS: Readonly<Record<Config['clip'], ClipFetch>> = {
  ok: { status: 'ok', canPlay: true },
  missing: { status: 'missing' },
  cannot_play: { status: 'ok', canPlay: false },
};

function voicesFor(v: Config['voices']): typeof FAKE_VOICES {
  if (v === 'both') return FAKE_VOICES;
  if (v === 'english') return FAKE_VOICES.filter((x) => x.lang === 'en-US');
  return [];
}

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

type Controller = ReturnType<typeof createController>;
type RequestKind = 'start' | 'turn' | 'event' | 'tick' | 'beacon';

interface Held {
  readonly gen: number;
  resolve(): void;
}

interface Harness {
  readonly fake: FakePorts;
  readonly server: LoopbackServer;
  readonly controller: Controller;
  readonly violations: string[];
  readonly held: Held[];
  model(): Model;
  /** Answers the request at `pick % held.length`. Does nothing when none is pending. */
  answer(pick: number): void;
  answerAll(): void;
  observe(label: string): void;
  tickRequests(): number;
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const MAX_VIOLATIONS = 10;

function createHarness(g: GuidedRun, cfg: Config): Harness {
  const server = createLoopbackServer(g.options);
  const fake = createFakePorts({ voices: voicesFor(cfg.voices), beepMs: cfg.beepMs });
  fake.capture.acquireResult = cfg.mic;
  fake.capture.beginResult = cfg.beginOk;
  if (cfg.emptyRecording) fake.capture.endResult = { ok: false };
  fake.speech.autoEnd = cfg.autoEnd;
  fake.clip.fetchResult = CLIP_RESULTS[cfg.clip];

  const violations: string[] = [];
  const held: Held[] = [];
  const bad = (msg: string): void => {
    if (violations.length < MAX_VIOLATIONS) violations.push(msg);
  };

  let controller: Controller | null = null;
  const modelNow = (): Model => {
    if (controller === null) throw new Error('controller not created yet');
    return controller.model();
  };

  // A recording must never start while a line is active, or when the model did not ask for it.
  const realBegin = fake.capture.begin.bind(fake.capture);
  fake.capture.begin = (): boolean => {
    const stage = modelNow().stage;
    if (stage.tag !== 'live') bad(`recording started in stage ${stage.tag}`);
    else {
      if (stage.live.lineActive) bad('recording started while a line is active');
      if (stage.live.talk !== 'held') bad(`recording started with talk ${stage.live.talk}`);
    }
    return realBegin();
  };

  let gen = 0;
  let hangupTails = 0;
  let ticks = 0;

  function checkRequest(kind: RequestKind, tag: string | null): void {
    const stage = modelNow().stage;
    const where = `${kind}${tag === null ? '' : ` ${tag}`} in stage ${stage.tag}`;
    switch (kind) {
      case 'start':
        if (stage.tag !== 'connecting') bad(`request outside connecting: ${where}`);
        gen += 1;
        hangupTails = 0;
        break;
      case 'turn':
        if (stage.tag !== 'live') bad(`turn outside the live stage: ${where}`);
        break;
      case 'event':
      case 'tick':
      case 'beacon':
        if (stage.tag === 'ended') {
          if (tag !== 'hangup') bad(`request after the call ended: ${where}`);
          hangupTails += 1;
          if (hangupTails > 1) bad('more than one hangup tail');
        } else if (stage.tag !== 'live') {
          bad(`request outside a call: ${where}`);
        }
        break;
    }
    if (kind === 'tick') {
      ticks += 1;
      if (stage.tag === 'live') {
        const l = stage.live;
        if (!l.hauntWait) bad('tick outside Haunt waiting');
        if (l.talk === 'held' || l.talk === 'stopping') bad('tick while recording');
        if (l.lineActive) bad('tick while a line is active');
      }
    }
  }

  function send(kind: Exclude<RequestKind, 'beacon'>, tag: string | null, run: () => Outcome): Promise<Outcome> {
    checkRequest(kind, tag);
    const outcome = run();
    return new Promise<Outcome>((resolve) => {
      held.push({ gen, resolve: () => resolve(outcome) });
      if (held.filter((x) => x.gen === gen).length > 1) bad(`more than one request in flight: ${kind}`);
    });
  }

  const api: ApiPort = {
    start: (req) =>
      send('start', null, () =>
        server.start({ lang: req.lang, ...(req.page === undefined ? {} : { page: req.page }) }),
      ),
    turn: (a) => send('turn', null, () => server.turn({ token: a.token, seq: a.seq, audioMs: a.audioMs })),
    event: (a) =>
      send(a.kind, a.event.tag, () => server.event({ token: a.token, seq: a.seq, kind: a.kind, event: a.event })),
    beacon: (token, seq) => {
      checkRequest('beacon', 'hangup');
      server.event({ token, seq, kind: 'beacon', event: { tag: 'hangup' } });
    },
  };

  const ports: Ports = { ...fake, api };
  controller = createController(ports, {
    pickedLang: g.lang,
    page: g.page,
    support: { ok: true },
    reducedMotion: false,
  });

  function observe(label: string): void {
    const stage = modelNow().stage;
    const cap = fake.capture;
    if (cap.isHot()) {
      if (stage.tag !== 'live') bad(`${label}: microphone hot in stage ${stage.tag}`);
      else {
        if (stage.live.talk !== 'held' && stage.live.talk !== 'stopping') {
          bad(`${label}: microphone hot with talk ${stage.live.talk}`);
        }
        if (stage.live.lineActive) bad(`${label}: microphone hot while a line is active`);
      }
    }
    if ((stage.tag === 'ended' || stage.tag === 'intro') && cap.liveTrackCount() > 0) {
      bad(`${label}: tracks still live in stage ${stage.tag}`);
    }
    for (const t of cap.tracks) if (t.stopCalls > 1) bad(`${label}: track ${t.id} stopped ${t.stopCalls} times`);
    if (cap.maxRecorders > 1) bad(`${label}: more than one recorder at once`);
  }

  return {
    fake,
    server,
    controller,
    violations,
    held,
    model: modelNow,
    answer(pick) {
      if (held.length === 0) return;
      held.splice(pick % held.length, 1)[0]?.resolve();
    },
    answerAll() {
      for (let h = held.shift(); h !== undefined; h = held.shift()) h.resolve();
    },
    observe,
    tickRequests: () => ticks,
  };
}

// ---------------------------------------------------------------------------
// Settling the fake world, and the scripted caller
// ---------------------------------------------------------------------------

const liveOf = (h: Harness): Live | null => {
  const s = h.model().stage;
  return s.tag === 'live' ? s.live : null;
};

const isSettled = (l: Live): boolean =>
  !l.lineActive && l.inFlight === null && l.queue.length === 0 && l.respEnded === null && !l.speechDoneDue;

/**
 * Finishes everything the outside world owes the page: answers requests, ends typing, speech and
 * clips, lets pauses and beeps run out. Stops when nothing is left to finish.
 */
async function settle(h: Harness): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await flush();
    h.observe('settle');
    if (h.held.length > 0) {
      h.answerAll();
      continue;
    }
    const l = liveOf(h);
    if (l !== null && l.lineActive) {
      h.fake.animator.finishTyping();
      h.fake.clip.started();
      h.fake.clip.ended();
      h.fake.speech.endLast();
      h.fake.clock.advance(LINE_PAUSE_MS + 1);
      continue;
    }
    if (l !== null && l.talk === 'arming') {
      h.fake.clock.advance(BEEP_MS + 100);
      continue;
    }
    break;
  }
  await flush();
  h.observe('settled');
}

async function dispatch(h: Harness, input: Input): Promise<void> {
  h.controller.dispatch(input);
  await flush();
  h.observe(input.tag);
}

async function hold(h: Harness, heldMs: number): Promise<void> {
  await dispatch(h, { tag: 'press' });
  await dispatch(h, { tag: 'release', heldMs });
}

const PAD_KEY = /^[0-9+]$/;

async function openKeypad(h: Harness): Promise<boolean> {
  let l = liveOf(h);
  if (l === null || !isSettled(l) || !l.typeNumberVisible) return false;
  if (l.keypad.open && l.keypad.value !== '') await dispatch(h, { tag: 'keypad_back' });
  l = liveOf(h);
  if (l !== null && !l.keypad.open) await dispatch(h, { tag: 'keypad_open' });
  l = liveOf(h);
  return l !== null && l.keypad.open;
}

const canTalk = (l: Live | null): l is Live =>
  l !== null && l.talk === 'ready' && isSettled(l) && !l.keypad.open;

/** One act of the scripted caller, through the controller. An act that does not fit the screen is skipped. */
async function perform(h: Harness, act: CallerAct): Promise<void> {
  // A person who acts also touches the page, which restarts the idle timer.
  await dispatch(h, { tag: 'interaction' });
  switch (act.tag) {
    case 'say':
    case 'silence': {
      if (!canTalk(liveOf(h))) return;
      const transcript = act.tag === 'silence' ? '' : act.transcript;
      h.server.enqueueCaller(
        act.tag === 'say' && act.detectedLang !== undefined
          ? { transcript, detectedLang: act.detectedLang }
          : { transcript },
      );
      await hold(h, Math.max(act.tag === 'say' ? (act.heldMs ?? 1500) : 1500, MIN_HOLD_MS));
      break;
    }
    case 'short_hold':
      if (!canTalk(liveOf(h))) return;
      await hold(h, Math.max(0, MIN_HOLD_MS - 300));
      break;
    case 'type': {
      if (!(await openKeypad(h))) return;
      for (const ch of Array.from(act.digits)) {
        if (PAD_KEY.test(ch)) await dispatch(h, { tag: 'keypad_key', key: ch as PadKey });
      }
      await dispatch(h, { tag: 'keypad_submit' });
      break;
    }
    case 'refuse':
      if (!(await openKeypad(h))) return;
      await dispatch(h, { tag: 'no_number' });
      break;
    case 'yes':
    case 'no': {
      const l = liveOf(h);
      if (l === null || l.readback === null || !isSettled(l)) return;
      await dispatch(h, { tag: 'confirm', answer: act.tag });
      break;
    }
    case 'tick':
      // The real route: time passes and the page's own tick timer fires.
      h.fake.clock.advance(HAUNT_TICK_MS);
      await flush();
      break;
    case 'hangup':
      await dispatch(h, { tag: 'hangup_tapped' });
      break;
    case 'idle':
      h.fake.clock.advance(IDLE_HANGUP_MS);
      await flush();
      break;
    case 'pagehide':
      await dispatch(h, { tag: 'pagehide' });
      break;
    case 'input':
      await dispatch(h, act.input);
      break;
  }
  await settle(h);
}

// ---------------------------------------------------------------------------
// Chaos: events a real page can see in any order
// ---------------------------------------------------------------------------

type Chaos =
  | { readonly tag: 'ui'; readonly input: Input }
  | { readonly tag: 'hold'; readonly heldMs: number }
  | { readonly tag: 'answer'; readonly pick: number }
  | { readonly tag: 'typed'; readonly pick: number }
  | { readonly tag: 'speech_end'; readonly pick: number }
  | { readonly tag: 'speech_error'; readonly pick: number }
  | { readonly tag: 'clip'; readonly what: 'started' | 'failed' | 'ended' | 'error' }
  | { readonly tag: 'advance'; readonly ms: number }
  | { readonly tag: 'say'; readonly transcript: string };

const arbPadKey: fc.Arbitrary<PadKey> = fc.constantFrom<PadKey>(
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', 'back',
);

// The inputs a person or the page's own listeners can cause. Results of requests, lines and
// recordings come from the ports, so they are not generated here.
const arbUiInput: fc.Arbitrary<Input> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Input>({ tag: 'call_tapped' }) },
  { weight: 3, arbitrary: fc.constant<Input>({ tag: 'press' }) },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 14_000 }).map((heldMs): Input => ({ tag: 'release', heldMs })) },
  { weight: 2, arbitrary: fc.constantFrom<'yes' | 'no'>('yes', 'no').map((answer): Input => ({ tag: 'confirm', answer })) },
  { weight: 2, arbitrary: fc.constant<Input>({ tag: 'keypad_open' }) },
  { weight: 3, arbitrary: arbPadKey.map((key): Input => ({ tag: 'keypad_key', key })) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'keypad_back' }) },
  { weight: 2, arbitrary: fc.constant<Input>({ tag: 'keypad_submit' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'no_number' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'hangup_tapped' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'pagehide' }) },
  { weight: 2, arbitrary: fc.constant<Input>({ tag: 'recording_cancelled' }) },
  { weight: 2, arbitrary: fc.constant<Input>({ tag: 'interaction' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'hint_timeout' }) },
  { weight: 1, arbitrary: fc.boolean().map((value): Input => ({ tag: 'reduced_motion', value })) },
  { weight: 1, arbitrary: fc.constantFrom<'en' | 'ru' | 'tg'>('en', 'ru', 'tg').map((lang): Input => ({ tag: 'lang_picked', lang })) },
);

const arbChaos: fc.Arbitrary<Chaos> = fc.oneof(
  { weight: 5, arbitrary: arbUiInput.map((input): Chaos => ({ tag: 'ui', input })) },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 14_000 }).map((heldMs): Chaos => ({ tag: 'hold', heldMs })) },
  { weight: 4, arbitrary: fc.nat(3).map((pick): Chaos => ({ tag: 'answer', pick })) },
  { weight: 3, arbitrary: fc.nat(3).map((pick): Chaos => ({ tag: 'typed', pick })) },
  { weight: 3, arbitrary: fc.nat(3).map((pick): Chaos => ({ tag: 'speech_end', pick })) },
  { weight: 1, arbitrary: fc.nat(3).map((pick): Chaos => ({ tag: 'speech_error', pick })) },
  { weight: 1, arbitrary: fc.constantFrom<'started' | 'failed' | 'ended' | 'error'>('started', 'failed', 'ended', 'error').map((what): Chaos => ({ tag: 'clip', what })) },
  { weight: 4, arbitrary: fc.constantFrom(50, 400, 600, 1200, HAUNT_TICK_MS, HAUNT_TICK_MS, 20_000).map((ms): Chaos => ({ tag: 'advance', ms })) },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom('hello, my name is Aziz', 'is the price final', 'your card is blocked', 'it is an emergency')
      .map((transcript): Chaos => ({ tag: 'say', transcript })),
  },
);

async function runChaos(h: Harness, ev: Chaos): Promise<void> {
  const f = h.fake;
  switch (ev.tag) {
    case 'ui':
      h.controller.dispatch(ev.input);
      break;
    case 'hold':
      await hold(h, ev.heldMs);
      return;
    case 'answer':
      h.answer(ev.pick);
      break;
    case 'typed':
      // Any earlier line, so a late or repeated callback is exercised too.
      f.animator.finishTyping(f.animator.starts.length === 0 ? undefined : ev.pick % f.animator.starts.length);
      break;
    case 'speech_end':
      if (f.speech.spoken.length > 0) f.speech.endAt(ev.pick % f.speech.spoken.length);
      break;
    case 'speech_error':
      if (f.speech.spoken.length > 0) f.speech.errorAt(ev.pick % f.speech.spoken.length);
      break;
    case 'clip':
      if (ev.what === 'started') f.clip.started();
      else if (ev.what === 'failed') f.clip.failed();
      else if (ev.what === 'ended') f.clip.ended();
      else f.clip.errorWhilePlaying();
      break;
    case 'advance':
      f.clock.advance(ev.ms);
      break;
    case 'say':
      h.server.enqueueCaller({ transcript: ev.transcript });
      break;
  }
  await flush();
  h.observe(ev.tag);
}

// ---------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------

// Counted over the whole property, so the checks cannot pass for nothing.
const coverage = { holds: 0, ticks: 0, readbacks: 0, ended: 0 };

describe('controller properties (US-24.3)', () => {
  it(
    'keeps the mic muted, the requests ordered and every track stopped over arbitrary UI event sequences',
    async () => {
      await fc.assert(
        fc.asyncProperty(arbGuidedRun, arbConfig, fc.array(arbChaos, { maxLength: 30 }), async (g, cfg, chaos) => {
          const h = createHarness(g, cfg);
          h.observe('boot');

          // Phase 1: the guided prefix and the random acts, through the controller.
          await dispatch(h, { tag: 'call_tapped' });
          await settle(h);
          for (const act of g.acts) await perform(h, act);

          // Phase 2: late callbacks, reordered answers and random UI inputs.
          for (const ev of chaos) await runChaos(h, ev);

          // Let everything that is owed arrive, then check the end state.
          await settle(h);
          h.observe('final');

          expect(h.violations).toEqual([]);

          const stage = h.model().stage;
          if (stage.tag === 'ended' || stage.tag === 'intro') {
            for (const t of h.fake.capture.tracks) {
              expect(t.stopCalls, `track ${t.id} must be stopped exactly once`).toBe(1);
            }
            expect(h.fake.capture.liveTrackCount()).toBe(0);
          }
          // A hold that chaos pressed and never released is the only legitimate hot state.
          if (stage.tag !== 'live' || stage.live.talk !== 'held') expect(h.fake.capture.isHot()).toBe(false);
          expect(h.fake.capture.maxRecorders).toBeLessThanOrEqual(1);

          coverage.holds += h.fake.capture.beginCount;
          coverage.ticks += h.tickRequests();
          if (h.fake.dom.applied.some((vm) => vm.screen.kind === 'readback')) coverage.readbacks += 1;
          if (stage.tag === 'ended') coverage.ended += 1;
        }),
        { numRuns: RUNS },
      );

      // A generator that never held the button, never ticked or never read a number back would
      // make the rules above pass for nothing (compare test/call/reachability.test.ts).
      if (RUNS >= 200) {
        expect(coverage.holds).toBeGreaterThan(0);
        expect(coverage.ticks).toBeGreaterThan(0);
        expect(coverage.readbacks).toBeGreaterThan(0);
        expect(coverage.ended).toBeGreaterThan(0);
      }
    },
    180_000,
  );
});
