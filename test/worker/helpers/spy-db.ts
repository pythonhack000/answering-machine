// Wraps a D1Database and records every value passed to `bind()`, so the
// privacy test (W146) can look at everything the Worker tried to write or
// query: no audio bytes, no raw IP, no PIN, no token, no long digit runs.
//
// The wrapper changes nothing about behaviour. `bind()` returns the real bound
// statement, so `batch()`, `first()`, `all()` and `run()` work as usual.

/** One statement that reached D1, with the values bound to it in order. */
export interface RecordedCall {
  readonly sql: string;
  readonly args: readonly unknown[];
}

export interface SpyDb {
  /** Pass this where the code under test expects `env.DB` / `deps.db`. */
  readonly db: D1Database;
  /** Every statement seen so far, in order. A statement run without `bind()` has empty `args`. */
  readonly calls: readonly RecordedCall[];
  /** Every bound value from every statement, flattened, in order. */
  allArgs(): unknown[];
  /** Bound values that are binary: `ArrayBuffer`, typed arrays or `DataView`. */
  binaryArgs(): RecordedCall[];
  /** Forgets everything recorded so far. */
  clear(): void;
}

type AnyFn = (...args: unknown[]) => unknown;

/** True for any value that can carry raw bytes. */
export function isBinary(value: unknown): boolean {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

export function createSpyDb(real: D1Database): SpyDb {
  const calls: RecordedCall[] = [];
  // Maps each statement proxy back to the real statement, so `batch()` gets
  // objects the runtime accepts.
  const realOf = new WeakMap<object, D1PreparedStatement>();

  function record(sql: string, args: readonly unknown[]): void {
    calls.push({ sql, args: [...args] });
  }

  function wrapStatement(sql: string, stmt: D1PreparedStatement): D1PreparedStatement {
    const proxy: D1PreparedStatement = new Proxy(stmt, {
      get(target, prop) {
        if (prop === 'bind') {
          return (...values: unknown[]): D1PreparedStatement => {
            record(sql, values);
            return target.bind(...values);
          };
        }
        const value: unknown = Reflect.get(target, prop);
        if (typeof value !== 'function') return value;
        // Reached only for a statement that was never bound.
        if (prop === 'run' || prop === 'all' || prop === 'first' || prop === 'raw') {
          return (...a: unknown[]): unknown => {
            record(sql, []);
            return (value as AnyFn).apply(target, a);
          };
        }
        return (value as AnyFn).bind(target);
      },
    });
    realOf.set(proxy, stmt);
    return proxy;
  }

  const db: D1Database = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string): D1PreparedStatement => wrapStatement(sql, target.prepare(sql));
      }
      if (prop === 'batch') {
        return (statements: D1PreparedStatement[]): unknown =>
          target.batch(statements.map((s) => realOf.get(s) ?? s));
      }
      if (prop === 'exec') {
        return (sql: string): unknown => {
          record(sql, []);
          return target.exec(sql);
        };
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === 'function' ? (value as AnyFn).bind(target) : value;
    },
  });

  return {
    db,
    calls,
    allArgs: () => calls.flatMap((c) => c.args),
    binaryArgs: () => calls.filter((c) => c.args.some(isBinary)),
    clear: () => {
      calls.length = 0;
    },
  };
}
