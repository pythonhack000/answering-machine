// The only file under src/worker/ allowed to touch `console` (lint:worker).
// A log line is an event name plus integer counts. Nothing else can get in,
// so a transcript, number, token or IP cannot reach the logs by accident
// (privacy.md section 3, US-05.1).

export type LogSink = (line: string) => void;

export type Log = (
  event: string,
  counts?: Readonly<Record<string, number>>,
) => void;

const EVENT_NAME = /^[a-z_]+$/;

// Keys that must never become fields: `event` would overwrite the name, and
// `__proto__` would change the shape of the line.
const RESERVED_KEYS: ReadonlySet<string> = new Set(['event', '__proto__']);

export function makeLog(sink: LogSink): Log {
  return (event, counts) => {
    if (typeof event !== 'string' || !EVENT_NAME.test(event)) return;

    const line: Record<string, unknown> = { event };

    if (typeof counts === 'object' && counts !== null && !Array.isArray(counts)) {
      // Object.keys reads own enumerable properties only, never inherited ones.
      for (const key of Object.keys(counts)) {
        if (RESERVED_KEYS.has(key)) continue;
        const value: unknown = (counts as Record<string, unknown>)[key];
        if (typeof value === 'number' && Number.isInteger(value)) {
          line[key] = value;
        }
      }
    }

    sink(JSON.stringify(line));
  };
}

// Production sink. Workers collect console output as-is, one line per call.
export const consoleSink: LogSink = (line) => {
  console.log(line);
};
