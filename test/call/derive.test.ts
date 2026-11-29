import { describe, expect, it } from 'vitest';
import { derivePhase, waitingForCaller } from '../../src/call/model/derive';
import type { Phase } from '../../src/call/model/derive';
import type { InFlight, Live, Model, ShownLine } from '../../src/call/model/types';
import { introModel, liveModel, liveOf } from './helpers/model-fixtures';

const LINE: ShownLine = { id: 1, text: 'Who is calling, please?', lang: 'en', style: 'normal', clip: false };

const turnInFlight: InFlight = { kind: 'turn', event: null };
const startInFlight: InFlight = { kind: 'start', event: null };
const eventInFlight: InFlight = { kind: 'event', event: { tag: 'speech_done' } };
const tickInFlight: InFlight = { kind: 'tick', event: { tag: 'haunt_tick' } };

const phaseOf = (live: Partial<Live>): Phase => derivePhase(liveModel(live));
const waiting = (live: Partial<Live>): boolean => waitingForCaller(liveOf(liveModel(live)));

describe('derivePhase: stages other than live', () => {
  it('intro stage gives intro', () => {
    expect(derivePhase(introModel())).toBe('intro');
  });

  it('intro stage with an unsupported browser or a blocked mic is still intro', () => {
    expect(derivePhase(introModel({}, { support: { ok: false, reason: 'no_mime' } }))).toBe('intro');
    expect(derivePhase(introModel({}, { micBlocked: true }))).toBe('intro');
  });

  it('connecting stage gives connecting for both steps', () => {
    for (const step of ['mic', 'start'] as const) {
      const m: Model = { ...introModel(), stage: { tag: 'connecting', step } };
      expect(derivePhase(m)).toBe('connecting');
    }
  });

  it('ended stage gives ended for every end screen', () => {
    const screens = [
      { kind: 'done' },
      { kind: 'hung_up' },
      { kind: 'not_taking_calls' },
      { kind: 'out_of_tape' },
      { kind: 'unavailable' },
      { kind: 'line_dropped' },
      { kind: 'rate_limited', waitMin: null },
      { kind: 'rate_limited', waitMin: 5 },
    ] as const;
    for (const end of screens) {
      const m: Model = { ...introModel(), stage: { tag: 'ended', end, line: null, number: null, tail: null } };
      expect(derivePhase(m)).toBe('ended');
    }
  });
});

describe('derivePhase: live stage', () => {
  it('an active line gives speaking', () => {
    expect(phaseOf({ line: LINE, lineActive: true })).toBe('speaking');
  });

  it('a held talk button gives recording', () => {
    expect(phaseOf({ talk: 'held' })).toBe('recording');
  });

  it('a stopping recording gives thinking', () => {
    expect(phaseOf({ talk: 'stopping' })).toBe('thinking');
  });

  it('a start, turn or event request in flight gives thinking', () => {
    for (const inFlight of [startInFlight, turnInFlight, eventInFlight]) {
      expect(phaseOf({ inFlight })).toBe('thinking');
    }
  });

  it('a tick in flight does not count: the phase is your_turn', () => {
    expect(phaseOf({ inFlight: tickInFlight })).toBe('your_turn');
    expect(phaseOf({ inFlight: tickInFlight, talk: 'ready' })).toBe('your_turn');
  });

  it('talk ready, arming or off with nothing else gives your_turn', () => {
    for (const talk of ['ready', 'arming', 'off'] as const) {
      expect(phaseOf({ talk })).toBe('your_turn');
    }
  });

  it('an open keypad with nothing else gives your_turn', () => {
    expect(phaseOf({ keypad: { open: true, value: '+992', invalid: false } })).toBe('your_turn');
  });

  it('a shown line that is no longer active gives your_turn', () => {
    expect(phaseOf({ line: LINE, lineActive: false, talk: 'ready' })).toBe('your_turn');
  });

  it('an active line wins over a request in flight and over a stopping recording', () => {
    expect(phaseOf({ line: LINE, lineActive: true, inFlight: turnInFlight })).toBe('speaking');
    expect(phaseOf({ line: LINE, lineActive: true, talk: 'stopping' })).toBe('speaking');
  });

  it('a held button wins over a tick or a request in flight', () => {
    expect(phaseOf({ talk: 'held', inFlight: tickInFlight })).toBe('recording');
    expect(phaseOf({ talk: 'held', inFlight: turnInFlight })).toBe('recording');
  });

  it('only the derived phase differs: the same model gives the same phase every time', () => {
    const m = liveModel({ line: LINE, lineActive: true });
    expect(derivePhase(m)).toBe(derivePhase(m));
  });
});

describe('waitingForCaller', () => {
  it('is true for a calm live model', () => {
    expect(waiting({})).toBe(true);
  });

  it('is true for every idle talk state: off, arming and ready', () => {
    for (const talk of ['off', 'arming', 'ready'] as const) {
      expect(waiting({ talk })).toBe(true);
    }
  });

  it('is true while the keypad is open and nothing else is going on', () => {
    expect(waiting({ keypad: { open: true, value: '', invalid: false } })).toBe(true);
  });

  it('is false while a line is active', () => {
    expect(waiting({ line: LINE, lineActive: true })).toBe(false);
  });

  it('is true when a line was shown but is no longer active', () => {
    expect(waiting({ line: LINE, lineActive: false })).toBe(true);
  });

  it('is false while recording or stopping', () => {
    expect(waiting({ talk: 'held' })).toBe(false);
    expect(waiting({ talk: 'stopping' })).toBe(false);
  });

  it('is false while a start, turn or event request is in flight', () => {
    for (const inFlight of [startInFlight, turnInFlight, eventInFlight]) {
      expect(waiting({ inFlight })).toBe(false);
    }
  });

  it('counts a tick in flight as no request', () => {
    expect(waiting({ inFlight: tickInFlight })).toBe(true);
  });

  it('is false while the queue holds an action, known or unknown', () => {
    expect(waiting({ queue: [{ tag: 'listen' }] })).toBe(false);
    expect(waiting({ queue: [{ tag: 'unknown' }] })).toBe(false);
  });

  it('is false once the server ended the call', () => {
    for (const respEnded of ['done', 'not_taking_calls', 'out_of_tape', 'rate_limited'] as const) {
      expect(waiting({ respEnded })).toBe(false);
    }
  });

  it('is false while speech_done is due', () => {
    expect(waiting({ speechDoneDue: true })).toBe(false);
  });

  it('is true only when every condition holds: removing any one blocker is not enough alone', () => {
    const blocked: Partial<Live> = {
      lineActive: true,
      talk: 'held',
      inFlight: turnInFlight,
      queue: [{ tag: 'listen' }],
      respEnded: 'done',
      speechDoneDue: true,
    };
    expect(waiting(blocked)).toBe(false);
    expect(waiting({ ...blocked, lineActive: false })).toBe(false);
    expect(waiting({ ...blocked, lineActive: false, talk: 'ready' })).toBe(false);
    expect(waiting({ ...blocked, lineActive: false, talk: 'ready', inFlight: null })).toBe(false);
    expect(waiting({ ...blocked, lineActive: false, talk: 'ready', inFlight: null, queue: [] })).toBe(false);
    expect(
      waiting({ ...blocked, lineActive: false, talk: 'ready', inFlight: null, queue: [], respEnded: null }),
    ).toBe(false);
    expect(
      waiting({
        ...blocked,
        lineActive: false,
        talk: 'ready',
        inFlight: null,
        queue: [],
        respEnded: null,
        speechDoneDue: false,
      }),
    ).toBe(true);
  });
});
