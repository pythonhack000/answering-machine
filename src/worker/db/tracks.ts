// Row to wire type: `TrackSummary` and `TrackDetail` for the deck (US-22.3 to 22.6,
// US-23.1, US-28.2, worker-api design 4.2).
//
// Pure. The clock comes in as `serverNowMs`, so nothing here reads `Date.now()`. Neither
// function throws: a damaged JSON column degrades through `parseRow` to an UNCLASSIFIED
// brief with the readable lines, never to an error (US-29.5).
//
// No column name, hash or storage field name (`r`, `t`, `at`, `p`) leaves this module.

import { hauntElapsedMs } from '../../core';
import type { Brief, Lang } from '../../core';
import type { LiveInfo, TrackDetail, TrackSummary, TranscriptLine } from '../../shared/api';
import { resolvePage } from '../../shared/pages';
import type { TrackRow } from './calls-query';
import { parseRow } from './rows';
import type { CallRow, ParsedRow, StoredLine } from './rows';

// `parseRow` takes a whole `CallRow`. The three hash columns are never read by it, and a
// `TrackRow` has none, so they are filled with null.
function asCallRow(row: TrackRow): CallRow {
  return { ...row, token_hash: null, device_hash: null, phone_hash: null };
}

// Only the owner-given name counts. `brief.callerName` is what the model heard and is a
// different field (US-22.5).
function callerOf(row: TrackRow): TrackSummary['caller'] {
  if (row.caller_id === null || row.caller_name === null) return null;
  return { id: row.caller_id, name: row.caller_name };
}

function liveOf(row: TrackRow, parsed: ParsedRow, serverNowMs: number): LiveInfo | null {
  if (row.status !== 'live') return null;
  const inHaunt = parsed.state !== null && parsed.state.tag === 'haunt';
  const startedAt = inHaunt ? row.haunt_started_at : null;
  return {
    phase: inHaunt ? 'haunt' : 'screening',
    hauntStartedAtMs: startedAt,
    // The Worker clock, capped at the Haunt limit by the core (US-28.2).
    hauntMs: startedAt === null ? 0 : hauntElapsedMs(startedAt, serverNowMs),
    serverNowMs,
    pendingOwnerCommand: row.pending_cmd,
  };
}

function withoutTranscript(brief: Brief): Omit<Brief, 'transcript'> {
  const { transcript: _transcript, ...rest } = brief;
  return rest;
}

function lineOf(line: StoredLine): TranscriptLine {
  return line.r === 'c'
    ? { role: 'caller', text: line.t, atMs: line.at }
    : { role: 'machine', say: line.say, atMs: line.at };
}

function build(
  row: TrackRow,
  serverNowMs: number,
  ownerLang: Lang,
): { summary: TrackSummary; parsed: ParsedRow } {
  const parsed = parseRow(asCallRow(row), ownerLang);
  const summary: TrackSummary = {
    id: row.id,
    createdAt: row.created_at,
    status: row.status,
    source: row.source,
    page: resolvePage(row.page),
    read: row.read !== 0,
    held: row.notify_after !== null && row.notify_after > serverNowMs,
    brief: parsed.brief === null ? null : withoutTranscript(parsed.brief),
    flags: parsed.flags,
    caller: callerOf(row),
    repeatCount: row.repeat_count,
    ghostIds: row.ghost_ids,
    live: liveOf(row, parsed, serverNowMs),
  };
  return { summary, parsed };
}

export function toSummary(row: TrackRow, serverNowMs: number, ownerLang: Lang): TrackSummary {
  return build(row, serverNowMs, ownerLang).summary;
}

export function toDetail(row: TrackRow, serverNowMs: number, ownerLang: Lang): TrackDetail {
  const { summary, parsed } = build(row, serverNowMs, ownerLang);
  return { ...summary, brief: parsed.brief, lines: parsed.lines.map(lineOf) };
}
