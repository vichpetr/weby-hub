import { cleanAuth } from './auth';
import type { Env } from './env';
import { runGoogle } from './google';
import { safeMail } from './notify';
import { runSilence } from './sources';
import { runTraffic } from './traffic';
import { runUptime } from './uptime';
import { errorText, iso } from './util';
import { web } from './web';
import { runWp } from './wp';

const KEEP_CHECKS_MS = 90 * 864e5;

async function guarded(name: string, job: () => Promise<unknown>): Promise<void> {
  try {
    await job();
  } catch (e) {
    console.error(`${name} failed`, errorText(e));
  }
}

/** Work is split by the minute, so one run stays under the free plan's limit of 50 subrequests. */
export async function tick(env: Env, now: number): Promise<void> {
  const minute = new Date(now).getUTCMinutes();
  if (minute % 15 === 0) {
    await guarded('uptime', () => runUptime(env, now));
  } else if (minute % 15 === 5) {
    await guarded('wp', () => runWp(env, now));
  } else {
    await guarded('traffic', () => runTraffic(env, now));
    await guarded('google', () => runGoogle(env, now));
    await guarded('silence', () => runSilence(env, now));
    if (minute === 25) await guarded('auth cleanup', () => cleanAuth(env, now));
    if (minute === 10) await guarded('cleanup', () => env.DB.prepare('DELETE FROM checks WHERE at < ?').bind(iso(now - KEEP_CHECKS_MS)).run());
  }
  await safeMail(env, now);
  await env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('last_tick', ?)`).bind(iso(now)).run();
}

export default {
  fetch: (request, env, ctx) => web.fetch(request, env, ctx),
  scheduled: async (event, env) => tick(env, event.scheduledTime),
} satisfies ExportedHandler<Env>;
