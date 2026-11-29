// Model answers often wrap the JSON in code fences or prose. This pulls out the first
// brace-balanced object so the parser can hand it to JSON.parse. It does not validate
// JSON: a returned string may still fail to parse.

/**
 * Returns the text of the first balanced top-level `{...}` object in `raw`, or `null`.
 *
 * The scan starts at the first `{`. Braces inside JSON strings are ignored, and a
 * backslash escapes the next character inside a string. If that first `{` never
 * balances, the result is `null`: a later object is not used, because text after an
 * unclosed brace cannot be trusted to be the intended answer. Never throws.
 */
export function extractFirstObject(raw: string): string | null {
  const start = raw.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < raw.length; i += 1) {
    const ch = raw.charAt(i);

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }

  return null;
}
