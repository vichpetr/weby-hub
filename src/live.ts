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

/**
 * Swaps the content of an open page when the revision changes, and sends forms in the background so the page keeps its position.
 * Without it the forms work as usual. A form with data-native is left to the browser. Labels must match duration() in util.ts.
 */
export const LIVE_JS = `(() => {
  const EVERY = 30000;
  const state = document.getElementById('live');
  let rev = state.dataset.rev, timer = 0, busy = false, sending = false, moved = false, changes = 0, hideNote = 0;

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
    return [...document.querySelectorAll('main input, main select, main textarea')].some(dirty);
  };

  const parse = (text) => new DOMParser().parseFromString(text, 'text/html');

  const note = document.createElement('div');
  note.id = 'note';
  note.setAttribute('aria-live', 'polite');
  document.body.append(note);
  /** A token is shown only once, so only its own button removes it. */
  const close = () => { clearTimeout(hideNote); note.querySelectorAll('.msg:not(:has(code))').forEach((m) => m.remove()); };
  /** An error, a token or a link stays until it is closed, the rest goes away by itself. */
  const tell = (content, bad) => {
    close();
    const box = document.createElement('div');
    const button = document.createElement('button');
    const text = document.createElement('div');
    box.className = bad ? 'msg err' : 'msg';
    button.type = 'button';
    button.className = 'sm';
    button.textContent = 'Zavřít';
    button.addEventListener('click', () => box.remove());
    text.append(...content);
    box.append(text, button);
    note.append(box);
    if (!bad && !text.querySelector('code, a')) hideNote = setTimeout(close, 6000);
  };

  const dirty = (i) => i.type === 'checkbox' ? i.checked !== i.defaultChecked
    : i.tagName === 'SELECT' ? i.selectedIndex !== Math.max(0, [...i.options].findIndex((o) => o.defaultSelected))
    : i.type !== 'hidden' && i.value !== i.defaultValue;

  /** Replaces the content and keeps the position. What is filled in in other forms stays, done is the form that was sent. */
  const swap = (doc, done) => {
    const old = document.querySelector('main'), next = doc.querySelector('main');
    for (const form of old.querySelectorAll('form[method=post], form:not([method])')) {
      const same = form !== done && [...next.querySelectorAll('form')].find((f) => ['id', 'action'].every((a) => f.getAttribute(a) === form.getAttribute(a)));
      if (!same) continue;
      for (const i of form.querySelectorAll('input[name], select[name]')) {
        const to = dirty(i) && same.elements[i.name];
        if (!to) continue;
        if (i.type === 'checkbox') to.checked = i.checked; else to.value = i.value;
      }
    }
    for (const d of old.querySelectorAll('details[open]')) {
      const same = [...next.querySelectorAll('details')].find((n) => n.firstElementChild.textContent === d.firstElementChild.textContent);
      if (same) same.open = true;
    }
    // Something above may have changed its height, so the section on the screen decides, not the distance from the top.
    const heads = (main) => [...main.querySelectorAll('h1, h2, [id]')];
    const top = (el) => el.getBoundingClientRect().top;
    const label = (el) => el.id || el.textContent;
    const head = heads(old).findLast((h) => top(h) < innerHeight / 2);
    const y = scrollY, was = head && top(head);
    old.replaceWith(next);
    document.title = doc.title;
    const same = y && head && heads(next).find((h) => label(h) === label(head));
    scrollTo({ top: same ? scrollY + top(same) - was : y, behavior: 'instant' });
    rev = doc.getElementById('live')?.dataset.rev ?? rev;
    changes++;
    times();
  };

  /** Back or Forward pressed during a request: the address has already changed, so its content is loaded afterwards. */
  const finish = () => {
    sending = false;
    if (!moved) return;
    moved = false;
    view(location.href, false);
  };

  /** Loads another view of the same page, such as the next page of findings. */
  const view = async (url, push, done) => {
    if (sending) return;
    sending = true;
    try {
      const doc = parse(await (await get(url)).text());
      if (moved) return;
      if (push) history.pushState(null, '', url);
      swap(doc, done);
    } catch {
      if (!moved) location.assign(url);
    } finally {
      finish();
    }
  };

  const send = async (form, button) => {
    if (sending) return;
    sending = true;
    close();
    const url = new URL(form.getAttribute('action'), location.href);
    // The answer shows the same page, so it needs to know its filter.
    if (!url.search) url.search = location.search;
    const body = new FormData(form, button);
    if (button) button.disabled = true;
    form.setAttribute('aria-busy', 'true');
    try {
      const r = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(90000) });
      const to = new URL(r.url);
      const outside = r.headers.get('refresh')?.replace(/^.*?url=/, '');
      if (r.status === 401) return location.assign('/prihlaseni');
      if (r.ok && outside) return location.assign(outside);
      if (r.ok && r.redirected && to.pathname !== location.pathname) return location.assign(to);
      const html = (r.headers.get('content-type') || '').includes('html');
      const text = await r.text();
      const doc = html ? parse(text) : null;
      const msg = doc?.querySelector('main .msg:not([hidden])');
      msg?.remove();
      // A refused form stays filled in, only the reason is shown.
      if (!r.ok) return tell(msg ? [...msg.childNodes] : [doc?.querySelector('main h1')?.textContent || (r.status < 500 && text) || 'Nepovedlo se to, zkus to znovu.'], true);
      if (!moved && r.redirected && to.search !== location.search) history.replaceState(null, '', to.pathname + to.search);
      swap(doc, form);
      if (msg) tell([...msg.childNodes]);
    } catch {
      tell(['Odpověď nepřišla. Než to zkusíš znovu, obnov stránku a ověř, jestli se změna uložila.'], true);
    } finally {
      finish();
      if (button) button.disabled = false;
      form.removeAttribute('aria-busy');
    }
  };

  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (e.defaultPrevented || !form.matches('main form[action]') || 'native' in form.dataset) return;
    e.preventDefault();
    if (form.getAttribute('method') === 'post') return send(form, e.submitter);
    const url = new URL(form.getAttribute('action'), location.href);
    url.search = new URLSearchParams([...new FormData(form)].filter(([, v]) => v));
    view(url.href, true, form);
  });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('main a[href]');
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.origin !== location.origin || a.pathname !== location.pathname) return;
    e.preventDefault();
    view(a.href, true);
  });
  addEventListener('popstate', () => { if (sending) moved = true; else view(location.href, false); });
  /** From passkey.js. */
  document.addEventListener('hub:refresh', (e) => { e.preventDefault(); view(location.href, false, e.detail); });

  const get = async (url) => {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!r.ok || r.redirected) throw new Error('HTTP ' + r.status);
    return r;
  };

  async function poll() {
    clearTimeout(timer);
    if (document.hidden || busy) return;
    busy = true;
    const before = changes;
    try {
      const next = (await (await get('/live')).json()).rev;
      if (next !== rev) {
        if (editing()) { show('Čeká nový stav'); return; }
        const doc = parse(await (await get(location.href)).text());
        if (editing()) { show('Čeká nový stav'); return; }
        // Loaded before an action of the user finished, so it may be older than what is shown.
        if (sending || before !== changes) return;
        swap(doc);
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
