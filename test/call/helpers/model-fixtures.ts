// Fixtures for the model tests (P40, design 13.1). Used by every test of the pure page model.
// Everything is plain data with calm defaults: a live call at seq 1, nothing in flight, no line,
// talk off, keypad closed. A test overrides only what it is about, so the intent stays visible.
// Numbers use the +992 90 000 0000 style (privacy.md section 7).

import type { Lang } from '../../../src/core';
import type { EndKind } from '../../../src/shared/api';
import type { PageId } from '../../../src/shared/pages';
import type { DecodedResponse, WireAction, WireSay } from '../../../src/call/protocol/wire';
import type { Cmd, Live, Model, Stage, Support } from '../../../src/call/model/types';

type TemplateSay = Extract<WireSay, { readonly kind: 'template' }>;
type ReadbackAction = Extract<WireAction, { readonly tag: 'readback' }>;
type IntroStage = Extract<Stage, { readonly tag: 'intro' }>;

/** The model fields outside `stage`, shared by `liveModel` and `introModel`. */
export type ModelOverrides = Partial<Omit<Model, 'stage'>>;

const BASE_MODEL: Omit<Model, 'stage'> = {
  pickedLang: 'en',
  chromeLang: 'en',
  page: 'default',
  reducedMotion: false,
  nextLineId: 0,
};

const BASE_LIVE: Live = {
  wire: { token: 'tok-test-0001', seq: 1 },
  inFlight: null,
  queue: [],
  respEnded: null,
  speechDoneDue: false,
  responseHadListen: false,
  digitsResponse: false,
  retryAfterSec: null,
  line: null,
  lineActive: false,
  talk: 'off',
  turnQueued: null,
  readback: null,
  lastReadback: null,
  confirmedDisplay: null,
  typeNumberVisible: false,
  keypad: { open: false, value: '', invalid: false },
  hint: null,
  hauntWait: false,
  activity: 0,
};

const SUPPORTED: Support = { ok: true };

/**
 * A model in the live stage. `live` overrides fields of `Live`, `model` overrides the rest.
 * Nested objects (`wire`, `keypad`) are replaced whole, not merged, so a test that sets
 * `keypad` states every field it cares about.
 */
export function liveModel(live: Partial<Live> = {}, model: ModelOverrides = {}): Model {
  return { ...BASE_MODEL, ...model, stage: { tag: 'live', live: { ...BASE_LIVE, ...live } } };
}

/** A model on the intro screen, as `initialModel` builds it: supported browser, mic not blocked. */
export function introModel(
  model: ModelOverrides = {},
  stage: Partial<Omit<IntroStage, 'tag'>> = {},
): Model {
  return {
    ...BASE_MODEL,
    ...model,
    stage: { tag: 'intro', support: SUPPORTED, micBlocked: false, ...stage },
  };
}

/** The `Live` of a model built by `liveModel`. Throws for any other stage, which is a test bug. */
export function liveOf(m: Model): Live {
  if (m.stage.tag !== 'live') throw new Error(`expected live stage, got ${m.stage.tag}`);
  return m.stage.live;
}

// ---- response builders ----

export interface RespOpts {
  readonly seq?: number;
  readonly serverNowMs?: number;
  readonly retryAfterSec?: number | null;
  /** Set on a start response only. */
  readonly callToken?: string;
  readonly page?: PageId;
}

function response(actions: readonly WireAction[], ended: boolean, endKind: EndKind | null, o: RespOpts): DecodedResponse {
  const base = {
    seq: o.seq ?? 2,
    serverNowMs: o.serverNowMs ?? 1_000_000,
    ended,
    endKind,
    retryAfterSec: o.retryAfterSec ?? null,
    actions,
  };
  return {
    ...base,
    ...(o.callToken === undefined ? {} : { callToken: o.callToken }),
    ...(o.page === undefined ? {} : { page: o.page }),
  };
}

export interface SpeakOpts extends RespOpts {
  readonly lang?: Lang;
  readonly style?: 'normal' | 'possessed';
  /** Actions after the speak, for example `[{ tag: 'listen' }]`. */
  readonly then?: readonly WireAction[];
}

/** One `speak` of a template line, optionally followed by more actions. Not ended. */
export function speakResp(key: TemplateSay['key'] = 'ask_who', o: SpeakOpts = {}): DecodedResponse {
  const speak: WireAction = {
    tag: 'speak',
    say: { kind: 'template', key, lang: o.lang ?? 'en' },
    style: o.style ?? 'normal',
  };
  return response([speak, ...(o.then ?? [])], false, null, o);
}

export interface ListenOpts extends RespOpts {
  /** Actions before the `listen`. */
  readonly before?: readonly WireAction[];
}

/** A response whose last action is `listen`. With no `before`, it is the bare `listen`. Not ended. */
export function listenResp(o: ListenOpts = {}): DecodedResponse {
  return response([...(o.before ?? []), { tag: 'listen' }], false, null, o);
}

export interface ReadbackOpts extends RespOpts {
  /** Digits without the plus. Default is an invented number in the +992 90 000 0000 range. */
  readonly digits?: string;
  readonly lang?: Lang;
}

/** A response that holds one `readback` action. Not ended. `spoken` and `display` agree with `digits`. */
export function readbackResp(o: ReadbackOpts = {}): DecodedResponse {
  const digits = o.digits ?? '992900000000';
  const chunks: string[] = [];
  for (let i = 0; i < digits.length; i += 3) chunks.push(digits.slice(i, i + 3));
  const action: ReadbackAction = {
    tag: 'readback',
    number: `+${digits}`,
    spoken: `plus ${digits.split('').join(' ')}`,
    display: `+${chunks.join(' ')}`,
    chunks,
    lang: o.lang ?? 'en',
  };
  return response([action], false, null, o);
}

export interface EndedOpts extends RespOpts {
  readonly actions?: readonly WireAction[];
}

/** A response that ends the call. With no `actions` the last line is the closing template. */
export function endedResp(endKind: EndKind = 'done', o: EndedOpts = {}): DecodedResponse {
  const key: TemplateSay['key'] =
    endKind === 'not_taking_calls' ? 'not_taking_calls' : endKind === 'out_of_tape' ? 'out_of_tape' : 'closing';
  const actions: readonly WireAction[] =
    o.actions ?? [{ tag: 'speak', say: { kind: 'template', key, lang: 'en' }, style: 'normal' }];
  return response(actions, true, endKind, o);
}

/** The `tag` of every command, in order. Tests compare this list to see command order at a glance. */
export function cmdTags(cmds: readonly Cmd[]): string[] {
  return cmds.map((c) => c.tag);
}
