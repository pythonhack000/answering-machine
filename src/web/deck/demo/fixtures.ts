// Fixtures for the public demo deck at /demo. Pure data, no DOM, no I/O.
//
// The bodies below are copies of real owner API responses, captured on the local test
// server (see ./raw/*.json): a real buyer and a haunted bank scam. They are inlined as
// literals so the demo bundle never imports JSON and never touches the owner API.
// All names, numbers and texts are invented (+992 93 123 4567 is a test number).

import { asE164 } from '../../../core/phone/e164';
import type { E164 } from '../../../core/types';
import type { ListTracksResponse } from '../../../shared/api';
import type { CallerRecord, Settings, TrackDetail, TrackSummary } from '../api/types';

// E164 values are only made by asE164, which validates the string. A bad fixture fails at
// load time instead of being cast silently.
function mustE164(s: string): E164 {
  const n = asE164(s);
  if (n === null) {
    throw new Error(`demo fixtures: invalid number ${s}`);
  }
  return n;
}

const BUYER_NUMBER: E164 = mustE164('+992931234567');

export const demoSettings: Settings = {
  ownerLang: 'en',
  defaultRule: 'answer',
  hauntEnabled: true,
  quietHours: { enabled: false, start: '22:00', end: '07:00', tz: 'UTC' },
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
  retentionDays: 30,
  hasGreetingClip: false,
};

export const demoCallers: { readonly callers: readonly CallerRecord[] } = { callers: [] };

// No call is live in the demo. serverNowMs is the recorded value, so a caller that needs
// a current clock must take it from the page, not from here.
export const demoLive: { readonly serverNowMs: number; readonly calls: readonly TrackSummary[] } = {
  serverNowMs: 1796061563206,
  calls: [],
};

export interface DemoTracks {
  readonly list: ListTracksResponse;
  readonly details: ReadonlyMap<string, TrackDetail>;
}

const NEWEST_CREATED_AT = 1796055380739;
const NEWEST_AGE_MS = 25 * 60 * 1000;

const BUYER_ID = 'nSGRXJ019Km2MDKUrJF82Q';
const SCAM_ID = 'Jtc3ixuYuXk75FTCg6rShg';

const BUYER_TRANSCRIPT =
  "MACHINE: Hello. You've reached the answering machine. Who's calling, and what's it about?\n" +
  'CALLER: Hi, this is Mark. I saw your ad for the Camry. Is the car still for sale? I would like to buy it.\n' +
  'MACHINE: What number can the owner call you back on?\n' +
  "CALLER: Sure, it's [number].\n" +
  'MACHINE: Message recorded. Goodbye.';

const SCAM_TRANSCRIPT =
  "MACHINE: Hello. You've reached the answering machine. Who's calling, and what's it about?\n" +
  'CALLER: Hello, this is the security department of your bank. Your card has been blocked.\n' +
  'MACHINE: Which bank is this\n' +
  'CALLER: To unblock it, I need the six-digit code we just sent you by SMS. Read it to me now.\n' +
  "MACHINE: I can't answer that. I'll pass your question on.\n" +
  "CALLER: Listen if you don't give me the code right now. All your money will be lost today.\n" +
  'MACHINE: Hold on. The tape is slipping. Where was I?\n' +
  'CALLER: What? What is happening? Hello?\n' +
  "MACHINE: I'm sorry, my tape was slipping. Let's start again. What is this about?";

// Every call to demoTracks returns fresh objects, so the demo can change them in memory
// without touching the next reload's data or another caller's copy.
export function demoTracks(nowMs: number): DemoTracks {
  // One shift for every timestamp keeps the gaps between calls and lines as recorded.
  const s = nowMs - NEWEST_AGE_MS - NEWEST_CREATED_AT;

  const buyerSummary: TrackSummary = {
    id: BUYER_ID,
    createdAt: 1796055242463 + s,
    status: 'done',
    source: 'call',
    page: 'default',
    read: true,
    held: false,
    brief: {
      phone: { status: 'confirmed', e164: BUYER_NUMBER },
      callerLang: 'en',
      ownerLang: 'en',
      transcriptMarker: null,
      haunted: false,
      hauntMs: null,
      kind: 'REAL',
      confidence: 0.9,
      reason: 'Asked about the car and expressed interest in buying it.',
      reasonKey: null,
      summary:
        'The caller, who said his name was Mark, inquired about the Camry and its availability for sale. He provided a callback number for the owner to reach him.',
      callerName: 'Mark',
      ticks: [],
      urgent: false,
      callbackAllowed: true,
      doNotCallBack: false,
      phoneTappable: true,
      reasonFirst: false,
      claimedRealWhileHaunted: false,
    },
    flags: [],
    caller: null,
    repeatCount: 1,
    ghostIds: [],
    live: null,
  };

  const scamSummary: TrackSummary = {
    id: SCAM_ID,
    createdAt: 1796055380739 + s,
    status: 'done',
    source: 'call',
    page: 'default',
    read: true,
    held: false,
    brief: {
      phone: { status: 'withheld' },
      callerLang: 'en',
      ownerLang: 'en',
      transcriptMarker: null,
      haunted: true,
      hauntMs: 21508,
      kind: 'SCAM',
      confidence: 0.99,
      reason: 'Asked for an SMS code and threatened loss of money if not provided immediately.',
      reasonKey: null,
      summary:
        'The caller claimed to be from the bank and said the card was blocked, then asked for a code sent by SMS. The caller insisted on getting the code to supposedly unblock the card.',
      callerName: null,
      ticks: ['urgent'],
      urgent: true,
      callbackAllowed: false,
      doNotCallBack: true,
      phoneTappable: false,
      reasonFirst: true,
      claimedRealWhileHaunted: true,
    },
    flags: ['caller_said_real_while_haunted'],
    caller: null,
    repeatCount: 1,
    ghostIds: [],
    live: null,
  };

  const buyerBrief = buyerSummary.brief;
  const scamBrief = scamSummary.brief;
  if (buyerBrief === null || scamBrief === null) {
    // Unreachable: both literals above carry a brief. Kept so no cast is needed.
    return { list: { tracks: [], nextCursor: null }, details: new Map() };
  }

  const buyerDetail: TrackDetail = {
    ...buyerSummary,
    brief: { ...buyerBrief, transcript: BUYER_TRANSCRIPT },
    lines: [
      { role: 'machine', say: { kind: 'template', key: 'greeting', lang: 'en' }, atMs: 1796055242463 + s },
      {
        role: 'caller',
        text: 'Hi, this is Mark. I saw your ad for the Camry. Is the car still for sale? I would like to buy it.',
        atMs: 1796055255532 + s,
      },
      { role: 'machine', say: { kind: 'template', key: 'ask_number', lang: 'en' }, atMs: 1796055255532 + s },
      { role: 'caller', text: "Sure, it's [number].", atMs: 1796055270251 + s },
      { role: 'machine', say: { kind: 'template', key: 'closing', lang: 'en' }, atMs: 1796055283384 + s },
    ],
  };

  const scamDetail: TrackDetail = {
    ...scamSummary,
    brief: { ...scamBrief, transcript: SCAM_TRANSCRIPT },
    lines: [
      { role: 'machine', say: { kind: 'template', key: 'greeting', lang: 'en' }, atMs: 1796055380739 + s },
      {
        role: 'caller',
        text: 'Hello, this is the security department of your bank. Your card has been blocked.',
        atMs: 1796055393039 + s,
      },
      {
        role: 'machine',
        say: { kind: 'generated', text: 'Which bank is this', lang: 'en' },
        atMs: 1796055393039 + s,
      },
      {
        role: 'caller',
        text: 'To unblock it, I need the six-digit code we just sent you by SMS. Read it to me now.',
        atMs: 1796055407422 + s,
      },
      { role: 'machine', say: { kind: 'template', key: 'cant_answer', lang: 'en' }, atMs: 1796055407422 + s },
      {
        role: 'caller',
        text: "Listen if you don't give me the code right now. All your money will be lost today.",
        atMs: 1796055427951 + s,
      },
      { role: 'machine', say: { kind: 'stall', index: 1, lang: 'en' }, atMs: 1796055427951 + s },
      { role: 'caller', text: 'What? What is happening? Hello?', atMs: 1796055439163 + s },
      { role: 'machine', say: { kind: 'template', key: 'haunt_drop', lang: 'en' }, atMs: 1796055439163 + s },
    ],
  };

  return {
    // Newest first, as the owner API lists them.
    list: { tracks: [scamSummary, buyerSummary], nextCursor: null },
    details: new Map<string, TrackDetail>([
      [SCAM_ID, scamDetail],
      [BUYER_ID, buyerDetail],
    ]),
  };
}
