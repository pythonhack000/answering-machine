// Ghost stack (Requirements 10.1, 10.6, 10.9).
//
// Pure: picks which earlier tracks from the same device are drawn behind a track.
// Ids not in the loaded list are dropped, so the cap of 5 applies after filtering and an
// unknown id never takes a place.

const MAX_GHOSTS = 5;

export function ghostStack(
  ghostIds: readonly string[],
  selfId: string,
  loadedIds: ReadonlySet<string>,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ghostIds) {
    if (out.length >= MAX_GHOSTS) break;
    if (id === selfId || !loadedIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
