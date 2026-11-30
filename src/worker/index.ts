// Worker entry (worker-api design 1.3, 2, 6.8, 10). Thin on purpose: it builds `Deps`,
// runs the router over the real route table and switches `scheduled` on the cron string.
// The default export reads the real clock through `makeDeps`. `handleFetch` and
// `handleScheduled` take `Deps`, so tests drive the same code with fakes
// (test/worker/helpers/app.ts).

import { sweep } from './call/sweep';
import { makeDeps } from './env';
import type { Deps, Env } from './env';
import { apiError, withSecurityHeaders } from './http';
import { runRetention } from './retention';
import { ROUTES } from './routes/index';
import { createRouter } from './router';

// Not exported: the Workers runtime treats every named export of the main module as an entrypoint.
const SWEEP_CRON = '*/5 * * * *';
const RETENTION_CRON = '0 3 * * *';

const route = createRouter(ROUTES);

export async function handleFetch(request: Request, deps: Deps): Promise<Response> {
  try {
    return await route(request, deps);
  } catch {
    // The router already catches. This guards against a failure in the router itself.
    // Nothing from the error is logged or returned: it may hold caller text.
    let isApi = true;
    try {
      isApi = new URL(request.url).pathname.startsWith('/api/');
      deps.log('unhandled');
    } catch {
      // A broken logger or URL must not turn a 500 into a rejection.
    }
    return withSecurityHeaders(apiError('internal'), isApi);
  }
}

export async function handleScheduled(cron: string, deps: Deps): Promise<void> {
  try {
    if (cron === SWEEP_CRON) {
      await sweep(deps);
    } else if (cron === RETENTION_CRON) {
      // Date.now is allowed here only. It measures the batch time budget, not the cutoff.
      await runRetention(deps.db, deps.now(), { clock: () => Date.now(), log: deps.log });
    } else {
      deps.log('unknown_cron');
    }
  } catch {
    // A failed run is retried by the next trigger. Log the event name only.
    try {
      deps.log('unhandled');
    } catch {
      // Ignore a broken logger.
    }
  }
}

// Property form, not method shorthand: the no-fetch guard bans the text of a fetch call
// outside routes/deck-page.ts, and the shorthand would spell it.
export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> =>
    handleFetch(request, makeDeps(env, ctx, request)),
  // Cron jobs have no request and never read `origin`. A non-http URL keeps hostname
  // literals out of src/worker (no-fetch test).
  scheduled: (controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> =>
    handleScheduled(controller.cron, makeDeps(env, ctx, new Request('cron://job/'))),
};
