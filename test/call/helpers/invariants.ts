// Trace invariants for the model tests (P42, design 13.1 and 13.3).
// `checkTrace` asserts what one trace can show. It is used by the property tests of the
// reducer (PW-2, PW-4, PW-5, PW-14) and the loopback run (PW-23). It throws an Error that names
// the failing step, so fast-check prints a readable counterexample.
//
// The five rules:
//  1. At most one request in flight. No `api_*` command is emitted while a request is in flight,
//     except by the step that delivers that request's result. A tick in flight may meet a
//     queued turn, but the turn is sent only after the tick's response (D5).
//  2. After the call ended, no `api_*` command appears except the single hangup tail.
//  3. Every `api_event`, `api_turn` and `beacon_hangup` carries the latest `seq` (PW-2).
//  4. `release_mic` is emitted at most once per step, at least once before a call reaches a
//     terminal stage, and not after that until the next call starts (PW-14). A start response
//     with `ended = true` releases the mic when it arrives and its last line may release it
//     again when it drains. That is one call's worth, and the release itself is idempotent.
//  5. No `show_line` while a line is active, except in the step that finishes that very line.

import type { Cmd, Input } from '../../../src/call/model/types';
import type { Trace, TraceStep } from './run';

type ApiCmd = Extract<Cmd, { readonly tag: 'api_start' | 'api_event' | 'api_turn' }>;

function isApi(c: Cmd): c is ApiCmd {
  return c.tag === 'api_start' || c.tag === 'api_event' || c.tag === 'api_turn';
}

/** The hangup tail goes out as an `api_event hangup` or, on pagehide, as a beacon. */
function isHangupCmd(c: Cmd): boolean {
  return c.tag === 'beacon_hangup' || (c.tag === 'api_event' && c.event.tag === 'hangup');
}

/** True when this input delivers the result of the request that is in flight. */
function deliversResult(input: Input): boolean {
  return input.tag === 'response' || input.tag === 'request_failed';
}

function fail(i: number, step: TraceStep, rule: string): never {
  const cmds = step.cmds.map((c) => c.tag).join(',');
  throw new Error(
    `trace invariant violated at step ${i}: ${rule} (input ${step.input.tag}, ` +
      `stage ${step.model.stage.tag} -> ${step.model2.stage.tag}, cmds [${cmds}])`,
  );
}

export function checkTrace(trace: Trace): void {
  const first = trace[0];
  // A trace may start in the middle of a call (a fixture in the live stage).
  let callActive = first !== undefined && (first.model.stage.tag === 'connecting' || first.model.stage.tag === 'live');
  let releasesInCall = 0;
  let hangupCount = 0; // hangup commands in the current ended period

  trace.forEach((step, i) => {
    const { model, model2, input, cmds } = step;
    const pre = model.stage;
    const post = model2.stage;

    // ---- rule 1: one request in flight ----
    const requests = cmds.filter(isApi);
    if (requests.length > 1) fail(i, step, 'more than one request in one step');
    const sent = requests[0];
    if (sent !== undefined && pre.tag === 'live' && pre.live.inFlight !== null && !deliversResult(input)) {
      fail(i, step, `request emitted while a ${pre.live.inFlight.kind} request is in flight`);
    }
    if (sent !== undefined && post.tag === 'live') {
      const f = post.live.inFlight;
      if (f === null) fail(i, step, `${sent.tag} emitted but nothing is in flight afterwards`);
      if (sent.tag === 'api_turn' && f.kind !== 'turn') fail(i, step, 'api_turn without a turn in flight');
      if (sent.tag === 'api_event') {
        if (f.kind !== sent.kind) fail(i, step, `api_event ${sent.kind} but ${f.kind} in flight`);
        if (f.event === null || f.event.tag !== sent.event.tag) {
          fail(i, step, 'in-flight event differs from the event sent');
        }
      }
    }

    // ---- rule 2: nothing after the end except the hangup tail ----
    if (pre.tag !== 'ended') hangupCount = 0;
    const hangups = cmds.filter(isHangupCmd);
    if (post.tag === 'ended') {
      for (const c of requests) {
        if (!(c.tag === 'api_event' && c.event.tag === 'hangup')) fail(i, step, `${c.tag} emitted in the ended stage`);
      }
      hangupCount += hangups.length;
      if (hangupCount > 1) fail(i, step, 'more than one hangup tail');
      if (pre.tag === 'ended' && hangups.length > 0) {
        if (input.tag !== 'response') fail(i, step, 'hangup tail sent without a response to answer');
        if (pre.tail === null || pre.tail.state !== 'queued') fail(i, step, 'hangup sent without a queued tail');
        if (post.tail === null || post.tail.state !== 'sent') fail(i, step, 'tail not marked sent after sending');
      }
    } else if (hangups.length > 0) {
      fail(i, step, 'hangup emitted outside the ended stage');
    }

    // ---- rule 3: the latest seq and the call's token ----
    const expectedSeq: number | null =
      input.tag === 'response' ? input.response.seq : pre.tag === 'live' ? pre.live.wire.seq : null;
    const expectedToken: string | null =
      pre.tag === 'live'
        ? pre.live.wire.token
        : post.tag === 'live'
          ? post.live.wire.token
          : pre.tag === 'ended' && pre.tail !== null
            ? pre.tail.token
            : null;
    for (const c of cmds) {
      if (c.tag !== 'api_event' && c.tag !== 'api_turn' && c.tag !== 'beacon_hangup') continue;
      if (expectedSeq === null || c.seq !== expectedSeq) {
        fail(i, step, `${c.tag} carries seq ${c.seq}, expected ${String(expectedSeq)}`);
      }
      if (expectedToken === null || c.token !== expectedToken) fail(i, step, `${c.tag} carries the wrong token`);
    }

    // ---- rule 4: release_mic ----
    const releases = cmds.filter((c) => c.tag === 'release_mic').length;
    if (releases > 1) fail(i, step, 'release_mic more than once in one step');
    if (post.tag === 'connecting' && pre.tag !== 'connecting') {
      callActive = true;
      releasesInCall = 0;
    }
    if (!callActive && releases > 0) fail(i, step, 'release_mic emitted after the call reached its terminal stage');
    releasesInCall += releases;
    if (callActive && (post.tag === 'ended' || post.tag === 'intro')) {
      if (releasesInCall < 1) fail(i, step, 'call reached a terminal stage without release_mic');
      callActive = false;
    }

    // ---- rule 5: no show_line while a line is active ----
    const shows = cmds.filter((c) => c.tag === 'show_line').length;
    if (shows > 1) fail(i, step, 'more than one show_line in one step');
    if (shows === 1) {
      if (pre.tag === 'live' && pre.live.lineActive) {
        const finishesIt = input.tag === 'line_finished' && pre.live.line !== null && input.id === pre.live.line.id;
        if (!finishesIt) fail(i, step, 'show_line while a line is active');
      }
      if (post.tag !== 'live' || !post.live.lineActive) fail(i, step, 'show_line but no line is active afterwards');
    }
  });
}
