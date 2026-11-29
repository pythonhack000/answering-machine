// Decoding of Worker responses (design 6.3). Hand-written and total: nothing here throws.
// The Worker is trusted less than its types say (a newer Worker may send actions this page
// does not know), so unknown shapes become `unknown` entries instead of errors, and every
// array and string is bounded.

import { bound, stripControl } from '../../core';
import type { Lang, Result } from '../../core';
import type { CallResponse, ClientAction, EndKind } from '../../shared/api';
import { PAGES } from '../../shared/pages';
import type { PageId } from '../../shared/pages';
import { MAX_ACTIONS } from '../constants';

const MAX_SAY_TEXT = 300;
const MAX_TEMPLATE_KEY = 64;
// A read-back is at most 15 digits. These caps are far above any real value. A longer field
// is not truncated (a cut number would be shown as if it were the number), the action is
// dropped as unknown instead.
const MAX_READBACK_FIELD = 400;
const MAX_CHUNKS = 20;
const MAX_CHUNK_LENGTH = 40;
const MAX_RETRY_AFTER_SEC = 86_400;

/** A `say` the page cannot interpret. `tryRenderSay` maps it to `null`, so the line is skipped. */
export interface UnknownSay {
  readonly kind: 'unknown';
}

/** Same as `SpeakSpec`, plus `unknown`. A template key is kept as data even if the table lacks it. */
export type WireSay =
  | Extract<ClientAction, { readonly tag: 'speak' }>['say']
  | UnknownSay;

export type WireAction =
  | { readonly tag: 'speak'; readonly say: WireSay; readonly style: 'normal' | 'possessed' }
  | Exclude<ClientAction, { readonly tag: 'speak' }>
  | { readonly tag: 'unknown' };

export interface DecodedResponse extends Omit<CallResponse, 'actions'> {
  readonly actions: readonly WireAction[];
  /** Only on a start response. */
  readonly callToken?: string;
  readonly page?: PageId;
}

const UNKNOWN_ACTION: WireAction = Object.freeze({ tag: 'unknown' });
const UNKNOWN_SAY: UnknownSay = Object.freeze({ kind: 'unknown' });

// Own properties only, so an inherited or `__proto__` value is never read as data.
function own(o: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(o, key) ? (o as Record<string, unknown>)[key] : undefined;
}

function isRecord(v: unknown): v is object {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asLang(v: unknown): Lang | null {
  return v === 'en' || v === 'ru' || v === 'tg' ? v : null;
}

function asEndKind(v: unknown): EndKind | null {
  return v === 'done' || v === 'not_taking_calls' || v === 'out_of_tape' || v === 'rate_limited' ? v : null;
}

function cleanField(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > MAX_READBACK_FIELD) return null;
  return stripControl(v);
}

function decodeSay(raw: unknown): WireSay {
  if (!isRecord(raw)) return UNKNOWN_SAY;
  const kind = own(raw, 'kind');
  const lang = asLang(own(raw, 'lang'));
  if (lang === null) return UNKNOWN_SAY;

  if (kind === 'template') {
    const key = own(raw, 'key');
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_TEMPLATE_KEY) return UNKNOWN_SAY;
    // The key is not checked against the table here. A key from a newer Worker must reach
    // tryRenderSay, which returns null for it, so the line is skipped in one place.
    return { kind: 'template', key: key as Extract<WireSay, { kind: 'template' }>['key'], lang };
  }
  if (kind === 'stall') {
    const index = own(raw, 'index');
    if (typeof index !== 'number' || !Number.isInteger(index)) return UNKNOWN_SAY;
    return { kind: 'stall', index, lang };
  }
  if (kind === 'generated' || kind === 'personal') {
    const text = own(raw, 'text');
    if (typeof text !== 'string') return UNKNOWN_SAY;
    return { kind, text: bound(stripControl(text), MAX_SAY_TEXT), lang };
  }
  return UNKNOWN_SAY;
}

function decodeReadback(raw: object): WireAction {
  const number = cleanField(own(raw, 'number'));
  const spoken = cleanField(own(raw, 'spoken'));
  const display = cleanField(own(raw, 'display'));
  const lang = asLang(own(raw, 'lang'));
  const chunksRaw = own(raw, 'chunks');
  if (number === null || spoken === null || display === null || lang === null) return UNKNOWN_ACTION;
  if (!Array.isArray(chunksRaw) || chunksRaw.length > MAX_CHUNKS) return UNKNOWN_ACTION;
  const chunks: string[] = [];
  for (let i = 0; i < chunksRaw.length; i += 1) {
    const c: unknown = chunksRaw[i];
    if (typeof c !== 'string' || c.length > MAX_CHUNK_LENGTH) return UNKNOWN_ACTION;
    chunks.push(stripControl(c));
  }
  return { tag: 'readback', number, spoken, display, chunks, lang };
}

function decodeAction(raw: unknown): WireAction {
  if (!isRecord(raw)) return UNKNOWN_ACTION;
  const tag = own(raw, 'tag');
  if (tag === 'listen') return { tag: 'listen' };
  if (tag === 'show_keypad') return { tag: 'show_keypad' };
  if (tag === 'speak') {
    const style = own(raw, 'style') === 'possessed' ? 'possessed' : 'normal';
    return { tag: 'speak', say: decodeSay(own(raw, 'say')), style };
  }
  if (tag === 'readback') return decodeReadback(raw);
  return UNKNOWN_ACTION;
}

function decodeUnsafe(body: unknown): DecodedResponse | null {
  if (!isRecord(body)) return null;

  const seq = own(body, 'seq');
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null;
  const ended = own(body, 'ended');
  if (typeof ended !== 'boolean') return null;
  const actionsRaw = own(body, 'actions');
  if (!Array.isArray(actionsRaw)) return null;

  // Only the first MAX_ACTIONS entries are read, so a huge array costs nothing.
  const count = Math.min(actionsRaw.length, MAX_ACTIONS);
  const actions: WireAction[] = [];
  for (let i = 0; i < count; i += 1) actions.push(decodeAction(actionsRaw[i] as unknown));

  const nowRaw = own(body, 'serverNowMs');
  const retryRaw = own(body, 'retryAfterSec');
  const base = {
    seq,
    serverNowMs: typeof nowRaw === 'number' && Number.isFinite(nowRaw) ? nowRaw : 0,
    ended,
    endKind: asEndKind(own(body, 'endKind')),
    retryAfterSec:
      typeof retryRaw === 'number' && Number.isInteger(retryRaw) && retryRaw >= 0 && retryRaw <= MAX_RETRY_AFTER_SEC
        ? retryRaw
        : null,
    actions,
  };

  const callToken = own(body, 'callToken');
  const page = own(body, 'page');
  const withToken = typeof callToken === 'string' ? { ...base, callToken } : base;
  const pageId = typeof page === 'string' && Object.prototype.hasOwnProperty.call(PAGES, page) ? (page as PageId) : null;
  return pageId === null ? withToken : { ...withToken, page: pageId };
}

export function decodeResponse(body: unknown): Result<DecodedResponse, 'bad_shape'> {
  try {
    const value = decodeUnsafe(body);
    return value === null ? { ok: false, error: 'bad_shape' } : { ok: true, value };
  } catch {
    // A hostile object (throwing getter or proxy) is a bad shape, not a crash.
    return { ok: false, error: 'bad_shape' };
  }
}

/** Integer seconds from 0 to 86 400, else null. HTTP dates are not used by the Worker. */
export function parseRetryAfter(header: string | null): number | null {
  if (header === null || !/^[0-9]{1,6}$/.test(header)) return null;
  const n = Number(header);
  return n <= MAX_RETRY_AFTER_SEC ? n : null;
}
