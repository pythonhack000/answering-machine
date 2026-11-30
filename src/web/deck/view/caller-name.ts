// Caller name priority (Requirements 2.3, 4.4).
//
// The owner-given name wins. The name the model heard is the fallback and is marked
// `heard`, so the deck never shows a model-written name as the owner's own.

export interface NamedCaller {
  readonly from: string;
  readonly heard: boolean;
}

export function pickCallerName(
  ownerName: string | null,
  briefCallerName: string | null,
  unknownText: string,
): NamedCaller {
  if (ownerName !== null) return { from: ownerName, heard: false };
  if (briefCallerName !== null) return { from: briefCallerName, heard: true };
  return { from: unknownText, heard: false };
}
