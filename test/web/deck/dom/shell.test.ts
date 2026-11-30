// Requirements 1.8, 3.2, 3.4, 3.5, 3.6, 3.7, 3.9, 12.7, 12.9, 15.3, 15.7, 16.7: the Deck_Shell.
//
// The module under test is `src/web/deck/dom/shell.ts` (task D63). This file fixes its
// contract. The module exports one factory:
//
//   createDeckShell({ root, doc, link, api, sound, speech, now, formatTime, confirm, clipboard })
//     -> { start(): Promise<void>, stop(): void }
//
// - `root` is the element the shell owns. The shell builds every region inside it with the
//   view modules (PIN gate, Tape_Index, Slip, panels) and decides nothing itself.
// - `doc` is the document. The shell sets `doc.body.dataset.state` and
//   `doc.documentElement.lang` on it (6.1, 17.6).
// - `link` is the token from the last segment of `location.pathname`.
// - `api` is an `ApiClient`. It never throws and returns `Result` values. The shell is the only
//   place that reacts to `unauthorized`: one response wrapper clears all Track data and shows
//   the PIN gate (1.8). It never retries a request with stored credentials (16.7).
// - `sound` is a `TapeSound`. `speech` is `{ cancel(), getVoices() } | null`, the slice of
//   `speechSynthesis` the shell reads, and `null` when the browser has none (12.7).
// - `now()` is the deck's monotonic clock in milliseconds. After a 429 with `Retry-After`, the
//   shell sends no second request of the same kind before `now()` has moved on that many
//   seconds (15.7). The shell reads no other clock.
// - `formatTime(ms)` turns `createdAt` into display text.
// - `confirm(message)` is the delete dialog (3.5). It returns true when the owner confirms.
// - `clipboard` is `{ writeText }` or `null`.
// - `start()` requests `GET /api/owner/settings`. A 401 shows the PIN gate. Otherwise it sets the
//   language, loads the first page of tracks with `{ kind: null, limit: 30, cursor: null }` and
//   draws the tape. No Track is selected until the owner selects one (or taps Skip).
//
// Selectors used here, besides the ones of the view modules (`button[data-track-id]`,
// `[data-marker="unread"]`, `[data-role="empty"]`, `[data-role="from"]`, `[data-role="message"]`,
// `input[type="password"]`, and the Slip keys):
//   Play / Skip / Erase keys   button[data-action="play"|"skip"|"erase"]
//   error line                 [data-role="error-line"]  (text from the i18n table only)
//   voice note                 [data-role="voice-note"]
//   lines as text              [data-role="playback-text"]  (one [data-role="playback-line"] each)
//
// Fake `api` and `sound`, jsdom for the DOM. No call reaches a real Worker. All data is invented.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { E164, Result } from '../../../../src/core';
import { asE164 } from '../../../../src/core/phone/e164';
import { t } from '../../../../src/shared/i18n/index';
import type {
  ListTracksResponse,
  Settings,
  TrackDetail,
  TrackSummary,
} from '../../../../src/shared/api';
import type { ApiClient, ApiError } from '../../../../src/web/deck/api/client';
import { createDeckShell } from '../../../../src/web/deck/dom/shell';
import type { TapeSound } from '../../../../src/web/deck/sound/tape-sound';

type Code = ApiError['code'];
type Reply<T> = Promise<Result<T, ApiError>>;
type WireBrief = NonNullable<TrackDetail['brief']>;

const SETTINGS: Settings = {
  ownerLang: 'en',
  defaultRule: 'answer',
  hauntEnabled: true,
  quietHours: { enabled: false, start: '22:00', end: '07:00', tz: 'Asia/Dushanbe' },
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
  retentionDays: 30,
  hasGreetingClip: false,
};

const MACHINE_TEXT = 'Which car is it?';

// E164 is a branded type, so test data goes through the real validator. A null here would
// mean the invented number is invalid, which is a bug in the test, so fail loudly.
function testNumber(): E164 {
  const number = asE164('+992900000000');
  if (number === null) throw new Error('test number is not valid E.164');
  return number;
}

function brief(name: string, over: Partial<WireBrief> = {}): WireBrief {
  return {
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the listing.',
    reasonKey: null,
    summary: `Summary for ${name}.`,
    callerName: name,
    phone: { status: 'confirmed', e164: testNumber() },
    callerLang: 'en',
    ownerLang: 'en',
    ticks: [],
    urgent: false,
    callbackAllowed: true,
    doNotCallBack: false,
    phoneTappable: false,
    reasonFirst: false,
    transcriptMarker: null,
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    transcript: 'Caller: hello',
    ...over,
  };
}

function summary(id: string, name: string, over: Partial<TrackSummary> = {}): TrackSummary {
  const { transcript: _transcript, ...wire } = brief(name);
  return {
    id,
    createdAt: Number(id.replace(/\D/g, '')) * 1_000,
    status: 'done',
    source: 'call',
    page: 'default',
    read: true,
    held: false,
    brief: wire,
    flags: [],
    caller: null,
    repeatCount: 1,
    ghostIds: [],
    live: null,
    ...over,
  };
}

function detailOf(track: TrackSummary): TrackDetail {
  return {
    ...track,
    brief: brief(track.brief?.callerName ?? 'Nobody', track.brief?.kind === 'SCAM' ? { kind: 'SCAM' } : {}),
    lines: [{ role: 'machine', say: { kind: 'generated', text: MACHINE_TEXT, lang: 'en' }, atMs: 1 }],
  };
}

const ok = <T>(value: T): Result<T, ApiError> => ({ ok: true, value });
const fail = (code: Code, retryAfterSec: number | null = null): Result<never, ApiError> => ({
  ok: false,
  error: { code, retryAfterSec },
});

interface Fixture {
  readonly tracks: TrackSummary[];
  readonly api: { [K in keyof ApiClient]: ReturnType<typeof vi.fn<ApiClient[K]>> };
}

function makeApi(tracks: TrackSummary[]): Fixture['api'] {
  const byId = (id: string): TrackSummary | undefined => tracks.find((x) => x.id === id);
  return {
    getSettings: vi.fn<ApiClient['getSettings']>(() => Promise.resolve(ok(SETTINGS))),
    login: vi.fn<ApiClient['login']>(() => Promise.resolve(ok({ ok: true as const }))),
    logout: vi.fn<ApiClient['logout']>(() => Promise.resolve(ok({ ok: true as const }))),
    listTracks: vi.fn<ApiClient['listTracks']>(() =>
      Promise.resolve(ok<ListTracksResponse>({ tracks: [...tracks], nextCursor: null })),
    ),
    getTrack: vi.fn<ApiClient['getTrack']>((id) => {
      const found = byId(id);
      return Promise.resolve(found === undefined ? fail('not_found') : ok(detailOf(found)));
    }),
    patchTrack: vi.fn<ApiClient['patchTrack']>((id, body) => {
      const found = byId(id);
      return Promise.resolve(found === undefined ? fail('not_found') : ok({ ...found, read: body.read }));
    }),
    deleteTrack: vi.fn<ApiClient['deleteTrack']>(() => Promise.resolve(ok({ ok: true as const }))),
    deleteAllTracks: vi.fn<ApiClient['deleteAllTracks']>(() =>
      Promise.resolve(ok({ deleted: { tracks: 0, callers: 0, clip: 0 as const, sessions: 0 } })),
    ),
    putCaller: vi.fn<ApiClient['putCaller']>(() => Promise.resolve(fail('internal'))),
    listCallers: vi.fn<ApiClient['listCallers']>(() => Promise.resolve(ok({ callers: [] }))),
    putCallerRecord: vi.fn<ApiClient['putCallerRecord']>(() => Promise.resolve(fail('internal'))),
    deleteCaller: vi.fn<ApiClient['deleteCaller']>(() => Promise.resolve(ok({ ok: true as const }))),
    putSettings: vi.fn<ApiClient['putSettings']>(() => Promise.resolve(ok(SETTINGS))),
    haunt: vi.fn<ApiClient['haunt']>(() => Promise.resolve(fail('internal'))),
    getLive: vi.fn<ApiClient['getLive']>(() => Promise.resolve(ok({ serverNowMs: 0, calls: [] }))),
    checkMessage: vi.fn<ApiClient['checkMessage']>(() => Promise.resolve(fail('internal'))),
  };
}

function fakeSound(): { [K in keyof TapeSound]: ReturnType<typeof vi.fn<TapeSound[K]>> } {
  return {
    clunk: vi.fn<TapeSound['clunk']>(),
    beep: vi.fn<TapeSound['beep']>(),
    startHiss: vi.fn<TapeSound['startHiss']>(),
    stopHiss: vi.fn<TapeSound['stopHiss']>(),
    // Records the script. The real sound calls `onDone` when the last line ends, so the tests
    // do that by hand with `finishScript`.
    playScript: vi.fn<TapeSound['playScript']>(),
    stopScript: vi.fn<TapeSound['stopScript']>(),
  };
}

// Plays the end of the last recorded script, as the real sound does after the last line.
function finishScript(sound: ReturnType<typeof fakeSound>): void {
  const last = sound.playScript.mock.calls.at(-1);
  if (last === undefined) throw new Error('no script was played');
  last[1].onDone();
}

interface Speech {
  cancel(): void;
  getVoices(): readonly { readonly lang: string }[];
}

interface Options {
  readonly tracks?: TrackSummary[];
  readonly speech?: Speech | null;
  readonly confirmAnswer?: boolean;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function threeTracks(): TrackSummary[] {
  return [
    summary('trk-3', 'Carol', { read: false }),
    summary('trk-2', 'Bobby'),
    summary('trk-1', 'Aziz'),
  ];
}

async function boot(options: Options = {}) {
  const tracks = options.tracks ?? threeTracks();
  const api = makeApi(tracks);
  const sound = fakeSound();
  const root = document.createElement('div');
  document.body.appendChild(root);
  let clock = 1_000_000;
  const confirm = vi.fn<(message: string) => boolean>(() => options.confirmAnswer ?? true);
  const speech: Speech | null =
    options.speech === undefined ? { cancel: vi.fn(), getVoices: () => [{ lang: 'en-US' }] } : options.speech;
  const shell = createDeckShell({
    root,
    doc: document,
    link: 'link-token',
    api,
    sound,
    speech,
    now: () => clock,
    formatTime: (ms: number) => `at-${ms}`,
    confirm,
    clipboard: null,
  });
  await shell.start();
  await flush();
  return {
    root,
    api,
    sound,
    confirm,
    shell,
    tracks,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function trackButton(root: HTMLElement, id: string): HTMLButtonElement {
  const el = root.querySelector<HTMLButtonElement>(`button[data-track-id="${id}"]`);
  if (el === null) throw new Error(`missing track ${id}`);
  return el;
}

function ids(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-track-id]')).map(
    (b) => b.dataset['trackId'] ?? '',
  );
}

function key(root: HTMLElement, action: string): HTMLButtonElement {
  const el = root.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`);
  if (el === null) throw new Error(`missing key ${action}`);
  return el;
}

async function tap(el: HTMLElement): Promise<void> {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await flush();
}

function errorLine(root: HTMLElement): string {
  return root.querySelector('[data-role="error-line"]')?.textContent ?? '';
}

function selectedId(root: HTMLElement): string | null {
  const pressed = root.querySelector<HTMLButtonElement>('button[data-track-id][aria-pressed="true"]');
  return pressed?.dataset['trackId'] ?? null;
}

function expectGate(root: HTMLElement): void {
  expect(root.querySelector('input[type="password"]')).not.toBeNull();
  expect(root.querySelectorAll('form')).toHaveLength(1);
  expect(root.querySelectorAll('button[data-track-id]')).toHaveLength(0);
  for (const secret of ['Carol', 'Bobby', 'Aziz', 'Summary for', MACHINE_TEXT]) {
    expect(root.textContent ?? '').not.toContain(secret);
  }
}

beforeEach(() => {
  document.body.replaceChildren();
  delete document.body.dataset['state'];
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('start', () => {
  it('shows the gate and no data when the first request is 401 (1.2)', async () => {
    const tracks = threeTracks();
    const api = makeApi(tracks);
    api.getSettings.mockResolvedValue(fail('unauthorized'));
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = createDeckShell({
      root,
      doc: document,
      link: 'link-token',
      api,
      sound: fakeSound(),
      speech: null,
      now: () => 0,
      formatTime: String,
      confirm: () => true,
      clipboard: null,
    });
    await shell.start();
    await flush();
    expectGate(root);
    expect(api.listTracks).not.toHaveBeenCalled();
  });

  it('sets the document language and lists the tracks in the order given', async () => {
    const { root, api } = await boot();
    expect(document.documentElement.lang).toBe('en');
    expect(api.listTracks).toHaveBeenCalledWith({ kind: null, limit: 30, cursor: null });
    expect(ids(root)).toEqual(['trk-3', 'trk-2', 'trk-1']);
    expect(document.body.dataset['state']).toBe('real');
  });
});

describe('a 401 from any call (1.8, 16.7)', () => {
  type Setup = (f: Awaited<ReturnType<typeof boot>>) => Promise<void>;

  const cases: ReadonlyArray<readonly [string, Setup]> = [
    [
      'selecting a track',
      async (f) => {
        f.api.getTrack.mockResolvedValue(fail('unauthorized'));
        await tap(trackButton(f.root, 'trk-2'));
      },
    ],
    [
      'marking a track read',
      async (f) => {
        f.api.patchTrack.mockResolvedValue(fail('unauthorized'));
        await tap(trackButton(f.root, 'trk-3'));
      },
    ],
    [
      'changing the filter',
      async (f) => {
        f.api.listTracks.mockResolvedValue(fail('unauthorized'));
        await tap(f.root.querySelector<HTMLButtonElement>('button[data-filter="scam"]') as HTMLElement);
      },
    ],
    [
      'erasing a track',
      async (f) => {
        await tap(trackButton(f.root, 'trk-2'));
        f.api.deleteTrack.mockResolvedValue(fail('unauthorized'));
        await tap(key(f.root, 'erase'));
      },
    ],
  ];

  it.each(cases)('clears every track and shows the gate after %s', async (_name, act) => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-1'));
    expect(f.root.textContent).toContain('Summary for Aziz');

    await act(f);

    expectGate(f.root);
    // The shell does not log in again with anything it kept, and does not repeat the request.
    expect(f.api.login).not.toHaveBeenCalled();
  });

  it('handles the 401 once even when two requests fail together', async () => {
    const f = await boot();
    f.api.getTrack.mockResolvedValue(fail('unauthorized'));
    f.api.patchTrack.mockResolvedValue(fail('unauthorized'));
    trackButton(f.root, 'trk-3').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();
    expectGate(f.root);
    expect(f.api.getTrack).toHaveBeenCalledTimes(1);
  });

  it('resets the danger state with the data', async () => {
    const tracks = [summary('trk-9', 'Mallory')];
    const f = await boot({ tracks });
    f.api.getTrack.mockResolvedValue(ok({ ...detailOf(tracks[0] as TrackSummary), brief: brief('Mallory', { kind: 'SCAM' }) }));
    await tap(trackButton(f.root, 'trk-9'));
    expect(document.body.dataset['state']).toBe('scam');
    f.api.listTracks.mockResolvedValue(fail('unauthorized'));
    await tap(f.root.querySelector<HTMLButtonElement>('button[data-filter="real"]') as HTMLElement);
    expectGate(f.root);
    expect(document.body.dataset['state']).toBe('real');
  });
});

describe('a network error (15.3)', () => {
  it('shows the fixed line and keeps the data on screen', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-1'));
    f.api.listTracks.mockResolvedValue(fail('network'));

    await tap(f.root.querySelector<HTMLButtonElement>('button[data-filter="sales"]') as HTMLElement);

    expect(errorLine(f.root)).toBe(t('en', 'deck_error_network'));
    expect(ids(f.root)).toEqual(['trk-3', 'trk-2', 'trk-1']);
    expect(f.root.textContent).toContain('Summary for Aziz');
    expect(f.root.querySelector('input[type="password"]')).toBeNull();
  });

  it('shows the same fixed line when a track fails to load, and keeps the list', async () => {
    const f = await boot();
    f.api.getTrack.mockResolvedValue(fail('network'));
    await tap(trackButton(f.root, 'trk-2'));
    expect(errorLine(f.root)).toBe(t('en', 'deck_error_network'));
    expect(ids(f.root)).toHaveLength(3);
  });
});

describe('selecting a track marks it read (3.2) and rolls back on failure (3.4)', () => {
  it('sends read: true after the slip is shown, and clears the unread marker', async () => {
    const f = await boot();
    expect(trackButton(f.root, 'trk-3').querySelector('[data-marker="unread"]')).not.toBeNull();

    await tap(trackButton(f.root, 'trk-3'));

    expect(f.root.querySelector('[data-role="message"]')?.textContent).toBe('Summary for Carol.');
    expect(f.api.patchTrack).toHaveBeenCalledWith('trk-3', { read: true });
    expect(trackButton(f.root, 'trk-3').querySelector('[data-marker="unread"]')).toBeNull();
  });

  it('restores the unread marker and shows the error line when the PATCH fails', async () => {
    const f = await boot();
    f.api.patchTrack.mockResolvedValue(fail('internal'));

    await tap(trackButton(f.root, 'trk-3'));

    expect(f.api.patchTrack).toHaveBeenCalledTimes(1);
    expect(trackButton(f.root, 'trk-3').querySelector('[data-marker="unread"]')).not.toBeNull();
    expect(errorLine(f.root)).toBe(t('en', 'deck_error_internal'));
    // The slip stays: only the read state is rolled back.
    expect(f.root.querySelector('[data-role="message"]')?.textContent).toBe('Summary for Carol.');
  });

  it('sends no PATCH for a track that is already read', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-2'));
    expect(f.api.patchTrack).not.toHaveBeenCalled();
  });
});

describe('Erase (3.5, 3.6, 3.7, 3.9)', () => {
  it('asks first, naming the caller and the time, and deletes nothing when declined', async () => {
    const f = await boot({ confirmAnswer: false });
    await tap(trackButton(f.root, 'trk-2'));

    await tap(key(f.root, 'erase'));

    expect(f.confirm).toHaveBeenCalledTimes(1);
    const message = f.confirm.mock.calls[0]?.[0] ?? '';
    expect(message).toContain('Bobby');
    expect(message).toContain('at-2000');
    expect(f.api.deleteTrack).not.toHaveBeenCalled();
    expect(ids(f.root)).toEqual(['trk-3', 'trk-2', 'trk-1']);
  });

  it('deletes after confirmation, removes the track and selects the next one', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-2'));

    await tap(key(f.root, 'erase'));

    expect(f.api.deleteTrack).toHaveBeenCalledWith('trk-2');
    expect(ids(f.root)).toEqual(['trk-3', 'trk-1']);
    expect(selectedId(f.root)).toBe('trk-1');
    expect(f.api.getTrack).toHaveBeenLastCalledWith('trk-1');
    expect(f.root.querySelector('[data-role="message"]')?.textContent).toBe('Summary for Aziz.');
  });

  it('shows the empty state when the last track is erased', async () => {
    const f = await boot({ tracks: [summary('trk-1', 'Aziz')] });
    await tap(trackButton(f.root, 'trk-1'));

    await tap(key(f.root, 'erase'));

    expect(ids(f.root)).toEqual([]);
    expect(f.root.querySelector('[data-role="empty"]')).not.toBeNull();
    expect(f.root.querySelector('[data-role="message"]')).toBeNull();
    expect(document.body.dataset['state']).toBe('real');
  });

  it('keeps the track and shows the error line when the DELETE fails', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-2'));
    f.api.deleteTrack.mockResolvedValue(fail('internal'));

    await tap(key(f.root, 'erase'));

    expect(ids(f.root)).toEqual(['trk-3', 'trk-2', 'trk-1']);
    expect(selectedId(f.root)).toBe('trk-2');
    expect(errorLine(f.root)).toBe(t('en', 'deck_error_internal'));
  });

  it('does nothing when no track is selected', async () => {
    const f = await boot();
    await tap(key(f.root, 'erase'));
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.api.deleteTrack).not.toHaveBeenCalled();
  });
});

describe('a 429 (15.7)', () => {
  it('is not retried before Retry-After, and is sent again after it', async () => {
    const f = await boot();
    f.api.getTrack.mockResolvedValue(fail('rate_limited', 30));

    await tap(trackButton(f.root, 'trk-2'));
    expect(f.api.getTrack).toHaveBeenCalledTimes(1);
    expect(errorLine(f.root)).toBe(t('en', 'deck_error_rate_limited').replace('{seconds}', '30'));

    f.advance(10_000);
    await tap(trackButton(f.root, 'trk-2'));
    await tap(trackButton(f.root, 'trk-2'));
    expect(f.api.getTrack).toHaveBeenCalledTimes(1);

    f.advance(21_000);
    f.api.getTrack.mockImplementation((id) => {
      const found = f.tracks.find((x) => x.id === id);
      return Promise.resolve(found === undefined ? fail('not_found') : ok(detailOf(found)));
    });
    await tap(trackButton(f.root, 'trk-2'));
    expect(f.api.getTrack).toHaveBeenCalledTimes(2);
    expect(f.root.querySelector('[data-role="message"]')?.textContent).toBe('Summary for Bobby.');
  });

  it('keeps the data on screen and does not show the gate', async () => {
    const f = await boot();
    f.api.listTracks.mockResolvedValue(fail('rate_limited', 5));
    await tap(f.root.querySelector<HTMLButtonElement>('button[data-filter="real"]') as HTMLElement);
    expect(ids(f.root)).toHaveLength(3);
    expect(f.root.querySelector('input[type="password"]')).toBeNull();
  });
});

describe('Play without speechSynthesis (12.7)', () => {
  it('shows the machine lines as text and the no-voice line, and speaks nothing', async () => {
    const f = await boot({ speech: null });
    await tap(trackButton(f.root, 'trk-2'));

    await tap(key(f.root, 'play'));

    expect(f.root.querySelector('[data-role="voice-note"]')?.textContent).toBe(t('en', 'deck_no_voice'));
    const lines = Array.from(f.root.querySelectorAll('[data-role="playback-text"] [data-role="playback-line"]'));
    // Each line carries its speaker label from the i18n table.
    expect(lines.map((l) => l.textContent)).toEqual([`${t('en', 'deck_transcript_machine')}: ${MACHINE_TEXT}`]);
    expect(f.sound.playScript).not.toHaveBeenCalled();
  });

  it('shows the same lines when the browser has no voice for the language', async () => {
    const f = await boot({ speech: { cancel: vi.fn(), getVoices: () => [] } });
    await tap(trackButton(f.root, 'trk-2'));
    await tap(key(f.root, 'play'));
    expect(f.root.querySelector('[data-role="voice-note"]')?.textContent).toBe(t('en', 'deck_no_voice'));
    expect(f.root.querySelector('[data-role="playback-text"]')?.textContent).toContain(MACHINE_TEXT);
  });

  it('speaks the lines and shows no voice note when a voice exists', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-2'));

    await tap(key(f.root, 'play'));

    expect(f.sound.playScript).toHaveBeenCalledTimes(1);
    const [script] = f.sound.playScript.mock.calls[0] ?? [];
    expect(script).toEqual([{ text: MACHINE_TEXT, lang: 'en-US', role: 'machine' }]);
    expect(f.root.querySelector('[data-role="voice-note"]')?.textContent ?? '').toBe('');
  });

  it('plays machine and caller lines as one script in time order, with their roles', async () => {
    const f = await boot();
    f.api.getTrack.mockImplementation((id) => {
      const found = f.tracks.find((x) => x.id === id);
      if (found === undefined) return Promise.resolve(fail('not_found'));
      return Promise.resolve(
        ok<TrackDetail>({
          ...detailOf(found),
          // Stored out of order on purpose: the shell sorts by atMs.
          lines: [
            { role: 'caller', text: 'The blue one', atMs: 3_000 },
            { role: 'machine', say: { kind: 'generated', text: 'Which colour?', lang: 'en' }, atMs: 4_000 },
            { role: 'machine', say: { kind: 'generated', text: MACHINE_TEXT, lang: 'en' }, atMs: 1 },
          ],
        }),
      );
    });
    await tap(trackButton(f.root, 'trk-2'));

    await tap(key(f.root, 'play'));

    expect(f.sound.playScript).toHaveBeenCalledTimes(1);
    const [script, opts] = f.sound.playScript.mock.calls[0] ?? [];
    expect(script).toEqual([
      { text: MACHINE_TEXT, lang: 'en-US', role: 'machine' },
      { text: 'The blue one', lang: 'en-US', role: 'caller' },
      { text: 'Which colour?', lang: 'en-US', role: 'machine' },
    ]);
    expect(opts?.possessed).toBe(false);
  });

  it('stops the hiss and shows the key released when the script ends', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-2'));
    await tap(key(f.root, 'play'));
    expect(key(f.root, 'play').getAttribute('aria-pressed')).toBe('true');
    f.sound.stopHiss.mockClear();

    finishScript(f.sound);

    expect(f.sound.stopHiss).toHaveBeenCalled();
    expect(key(f.root, 'play').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('Skip (12.9)', () => {
  it('selects the next track in the list', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-3'));

    await tap(key(f.root, 'skip'));

    expect(selectedId(f.root)).toBe('trk-2');
    expect(f.api.getTrack).toHaveBeenLastCalledWith('trk-2');
    expect(f.root.querySelector('[data-role="message"]')?.textContent).toBe('Summary for Bobby.');
  });

  it('selects the first track after the last', async () => {
    const f = await boot();
    await tap(trackButton(f.root, 'trk-1'));
    expect(selectedId(f.root)).toBe('trk-1');

    await tap(key(f.root, 'skip'));

    expect(selectedId(f.root)).toBe('trk-3');
    expect(f.api.getTrack).toHaveBeenLastCalledWith('trk-3');
  });

  it('wraps around a list of one track to the same track', async () => {
    const f = await boot({ tracks: [summary('trk-1', 'Aziz')] });
    await tap(trackButton(f.root, 'trk-1'));
    await tap(key(f.root, 'skip'));
    expect(selectedId(f.root)).toBe('trk-1');
  });

  it('cancels speech and the hiss when the owner skips', async () => {
    const cancel = vi.fn();
    const f = await boot({ speech: { cancel, getVoices: () => [{ lang: 'en-US' }] } });
    await tap(trackButton(f.root, 'trk-3'));
    await tap(key(f.root, 'play'));
    cancel.mockClear();
    f.sound.stopHiss.mockClear();

    await tap(key(f.root, 'skip'));

    expect(cancel).toHaveBeenCalled();
    expect(f.sound.stopScript).toHaveBeenCalled();
    expect(f.sound.stopHiss).toHaveBeenCalled();
  });
});
