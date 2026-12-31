import type { Env } from './env';

/**
 * Changes whenever something shown on the pages does. Open pages ask for it often, so it reads only small tables:
 * a full page reads a month of checks, and doing that on every poll would use up D1's free daily reads.
 */
export async function revision(env: Env): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT (SELECT group_concat(id || active || COALESCE(last_check_at, '') || COALESCE(last_ok, '')) FROM sites) AS sites,
            (SELECT group_concat(id || COALESCE(last_ok_at, '') || COALESCE(status, '') || COALESCE(message, '') || COALESCE(last_error, '')) FROM sources) AS sources,
            (SELECT group_concat(site_id || tool_index || COALESCE(last_run_at, '') || COALESCE(last_error, '')) FROM wp_connections) AS wp,
            (SELECT group_concat(site_id || COALESCE(loaded_at, '')) FROM google_stats) AS google,
            (SELECT COUNT(*) || MAX(opened_at) || COALESCE(MAX(closed_at), '') || COUNT(closed_at) FROM incidents) AS incidents`,
  ).first();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(row)));
  return [...new Uint8Array(digest.slice(0, 8))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Swaps the content of an open page when the revision changes. Labels must match duration() in util.ts. */
export const LIVE_JS = `(() => {
  const EVERY = 30000;
  const state = document.getElementById('live');
  let rev = state.dataset.rev, timer = 0, busy = false;

  const label = (at) => {
    const min = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60000));
    return min < 60 ? min + ' min' : min < 2880 ? Math.floor(min / 60) + ' h ' + (min % 60) + ' min' : Math.floor(min / 1440) + ' dní';
  };
  const times = () => document.querySelectorAll('time[data-ago]').forEach((t) => { t.textContent = label(t.dateTime); });
  const show = (text, bad) => { state.textContent = text; state.className = bad ? 'off' : ''; };

  // Never throw away what is being typed or selected.
  const editing = () => {
    const a = document.activeElement;
    if (a && a.closest('main form') && a.matches('input, select, textarea')) return true;
    if (String(getSelection())) return true;
    return [...document.querySelectorAll('main input, main textarea')].some((i) => i.type === 'checkbox' ? i.checked !== i.defaultChecked : i.type !== 'hidden' && i.value !== i.defaultValue)
      || [...document.querySelectorAll('main select')].some((s) => s.selectedIndex !== Math.max(0, [...s.options].findIndex((o) => o.defaultSelected)));
  };

  const get = async (url) => {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!r.ok || r.redirected) throw new Error('HTTP ' + r.status);
    return r;
  };

  async function poll() {
    clearTimeout(timer);
    if (document.hidden || busy) return;
    busy = true;
    try {
      const next = (await (await get('/live')).json()).rev;
      if (next !== rev) {
        if (editing()) { show('Čeká nový stav'); return; }
        const doc = new DOMParser().parseFromString(await (await get(location.href)).text(), 'text/html');
        if (editing()) { show('Čeká nový stav'); return; }
        document.querySelector('main').replaceWith(doc.querySelector('main'));
        document.title = doc.title;
        rev = doc.getElementById('live').dataset.rev;
      }
      show('Živě, ' + new Date().toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' }));
    } catch {
      show('Bez spojení, obnov stránku', true);
    } finally {
      times();
      busy = false;
      timer = setTimeout(poll, EVERY);
    }
  }
  document.addEventListener('visibilitychange', poll);
  poll();
})();
`;
