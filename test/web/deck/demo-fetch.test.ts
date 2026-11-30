// The demo deck runs on createDemoFetch instead of the owner API. These tests check that a
// real Api_Client built on it lists, reads, patches and deletes the fixture tracks, that
// tts uses only the pre-rendered file under /demo/voice/, and that nothing else leaves
// the module. All data is invented.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../../src/web/deck/api/client';
import type { ApiClient } from '../../../src/web/deck/api/client';
import { createDemoFetch } from '../../../src/web/deck/demo/demo-fetch';
import { voiceFamily, voiceHash } from '../../../src/shared/voice-hash';

const NOW = 1_796_061_563_206;
const KNOWN_TEXT = 'Hello. You have reached the answering machine.';
const AUDIO = new Uint8Array([1, 2, 3, 4]);

let staticFetch: ReturnType<typeof vi.fn>;
let demoFetch: typeof fetch;
let client: ApiClient;

async function knownUrl(): Promise<string> {
  return `/demo/voice/${await voiceHash(voiceFamily('en'), KNOWN_TEXT)}.mp3`;
}

beforeEach(async () => {
  const wanted = await knownUrl();
  staticFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === wanted) {
      return new Response(AUDIO, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    }
    return new Response('missing', { status: 404 });
  });
  demoFetch = createDemoFetch({ now: () => NOW, staticFetch: staticFetch as unknown as typeof fetch });
  client = createApiClient({ fetch: demoFetch });
});

async function list(kind: 'REAL' | 'SALES' | 'SCAM' | null = null) {
  const res = await client.listTracks({ kind, limit: 30, cursor: null });
  if (!res.ok) throw new Error(`list failed: ${res.error.code}`);
  return res.value.tracks;
}

function tts(text: string): Promise<Response> {
  return demoFetch('/api/owner/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, lang: 'en' }),
  });
}

describe('createDemoFetch with the deck Api_Client', () => {
  it('lists two tracks, one REAL and one SCAM', async () => {
    const tracks = await list();
    expect(tracks).toHaveLength(2);
    expect(tracks.map((t) => t.brief?.kind).sort()).toEqual(['REAL', 'SCAM']);
  });

  it('returns the detail of a track', async () => {
    const [first] = await list();
    expect(first).toBeDefined();
    const res = await client.getTrack(first!.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.id).toBe(first!.id);
    expect(res.value.lines.length).toBeGreaterThan(0);
  });

  it('a PATCH read=true changes the list', async () => {
    const before = await list();
    const target = before.find((t) => t.brief?.kind === 'REAL');
    expect(target).toBeDefined();
    // Mark it unread first, so the change is visible whatever the fixture says.
    const unread = await client.patchTrack(target!.id, { read: false });
    expect(unread.ok).toBe(true);
    expect((await list()).find((t) => t.id === target!.id)?.read).toBe(false);

    const patched = await client.patchTrack(target!.id, { read: true });
    expect(patched.ok).toBe(true);
    expect((await list()).find((t) => t.id === target!.id)?.read).toBe(true);
  });

  it('a DELETE removes a track', async () => {
    const before = await list();
    const victim = before[0]!;
    const res = await client.deleteTrack(victim.id);
    expect(res).toEqual({ ok: true, value: { ok: true } });

    const after = await list();
    expect(after).toHaveLength(1);
    expect(after.some((t) => t.id === victim.id)).toBe(false);
    const gone = await client.getTrack(victim.id);
    expect(gone.ok).toBe(false);
    if (!gone.ok) expect(gone.error.code).toBe('not_found');
  });

  it('the kind filter returns only that kind', async () => {
    const scam = await list('SCAM');
    expect(scam).toHaveLength(1);
    expect(scam[0]?.brief?.kind).toBe('SCAM');
    const real = await list('REAL');
    expect(real).toHaveLength(1);
    expect(real[0]?.brief?.kind).toBe('REAL');
    expect(await list('SALES')).toHaveLength(0);
  });

  it('tts for a text with a file returns audio from staticFetch', async () => {
    const res = await tts(KNOWN_TEXT);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(AUDIO);
    expect(staticFetch).toHaveBeenCalledTimes(1);
    expect(staticFetch).toHaveBeenCalledWith(await knownUrl());
  });

  it('tts for any other text returns 204', async () => {
    const res = await tts('A line that has no recording.');
    expect(res.status).toBe(204);
  });

  it('an unknown route returns 403 with code demo', async () => {
    for (const [path, method] of [
      ['/api/owner/check', 'POST'],
      ['/api/owner/nothing-here', 'GET'],
      ['/somewhere/else', 'GET'],
    ] as const) {
      const res = await demoFetch(path, { method });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('demo');
    }
  });

  it('staticFetch is called only for /demo/voice/ urls', async () => {
    await list();
    const [first] = await list();
    await client.getTrack(first!.id);
    await client.patchTrack(first!.id, { read: true });
    await client.getSettings();
    await client.getLive();
    await client.listCallers();
    await client.checkMessage('hello');
    await demoFetch('/api/owner/nothing-here');
    await tts(KNOWN_TEXT);
    await tts('A line that has no recording.');
    await client.deleteTrack(first!.id);

    expect(staticFetch.mock.calls.length).toBeGreaterThan(0);
    for (const call of staticFetch.mock.calls) {
      expect(String(call[0]).startsWith('/demo/voice/')).toBe(true);
    }
  });

  it('staticFetch is never called by routes other than tts', async () => {
    const [first] = await list();
    await client.getTrack(first!.id);
    await client.patchTrack(first!.id, { read: false });
    await client.deleteTrack(first!.id);
    await demoFetch('/api/owner/unknown');
    expect(staticFetch).not.toHaveBeenCalled();
  });
});
