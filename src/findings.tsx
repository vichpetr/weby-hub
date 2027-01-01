import type { FC } from 'hono/jsx';
import type { Env } from './env';
import { formatDateTime, startOfDay } from './util';
import { describe } from './wp';

const PER_PAGE = 25;

const STATE = { otevrene: 'Otevřené', opravene: 'Opravené', ignorovane: 'Ignorované', vse: 'Všechny' } as const;
type State = keyof typeof STATE;

const SEVERITY: Record<string, [cls: string, label: string]> = { critical: ['bad', 'Kritické'], warn: ['warn', 'Varování'], info: ['mute', 'Info'] };

/** Tools of the WP Audit Reader plugin. */
const TYPE: Record<string, string> = {
  environment: 'Prostředí serveru',
  'plugins-themes': 'Pluginy a šablony',
  'core-integrity': 'Soubory WordPressu',
  'plugin-integrity': 'Soubory pluginů',
  'suspicious-files': 'Podezřelé soubory',
  'content-scan': 'Obsah webu',
  'users-access': 'Uživatelé a přístup',
  configuration: 'Nastavení',
  cron: 'Plánované úlohy',
  database: 'Databáze',
  'debug-log': 'Záznam chyb',
  'self-check': 'Kontrola auditu',
};

export interface Filter {
  state: State;
  severity: string;
  type: string;
  from: string;
  to: string;
  page: number;
}

interface Finding {
  key: string;
  locator: string;
  tool: string;
  severity: string;
  title: string;
  evidence: string;
  first_seen: string;
  resolved_at: string | null;
  ignored: number;
}

const day = (v: string | null) => {
  const t = v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(v) : NaN;
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v ? '' : v;
};

/** Anything unknown falls back to the default, so a broken link still shows the list. */
export function parseFilter(q: URLSearchParams): Filter {
  const [state, severity, type] = [q.get('stav') ?? '', q.get('zavaznost') ?? '', q.get('typ') ?? ''];
  const page = Number(q.get('strana'));
  return {
    state: Object.hasOwn(STATE, state) ? (state as State) : 'otevrene',
    severity: Object.hasOwn(SEVERITY, severity) ? severity : '',
    type: Object.hasOwn(TYPE, type) ? type : '',
    from: day(q.get('od')),
    to: day(q.get('do')),
    page: Number.isInteger(page) && page > 0 && page < 1e6 ? page : 1,
  };
}

export function findingsUrl(siteId: string, f: Filter): string {
  const q = new URLSearchParams();
  if (f.state !== 'otevrene') q.set('stav', f.state);
  if (f.severity) q.set('zavaznost', f.severity);
  if (f.type) q.set('typ', f.type);
  if (f.from) q.set('od', f.from);
  if (f.to) q.set('do', f.to);
  if (f.page > 1) q.set('strana', String(f.page));
  return `/web/${siteId}${q.size ? `?${q}` : ''}#nalezy`;
}

export async function siteFindings(env: Env, siteId: string, filter: Filter) {
  const nextDay = filter.to && new Date(Date.parse(filter.to) + 864e5).toISOString().slice(0, 10);
  const where = `site_id = ?1 AND (?2 = '' OR severity = ?2) AND (?3 = '' OR tool = ?3) AND (?4 = '' OR first_seen >= ?4) AND (?5 = '' OR first_seen < ?5)`;
  const binds = [siteId, filter.severity, filter.type, filter.from && startOfDay(filter.from, env.TIMEZONE), nextDay && startOfDay(nextDay, env.TIMEZONE)];
  const counts = (await env.DB.prepare(
    `SELECT COUNT(*) AS vse, COUNT(resolved_at) AS opravene, COALESCE(SUM(resolved_at IS NULL AND ignored = 1), 0) AS ignorovane,
            COALESCE(SUM(resolved_at IS NULL AND ignored = 0), 0) AS otevrene FROM findings WHERE ${where}`,
  )
    .bind(...binds)
    .first<Record<State, number>>())!;
  const pages = Math.max(1, Math.ceil(counts[filter.state] / PER_PAGE));
  const page = Math.min(filter.page, pages);
  const rows = await env.DB.prepare(
    `SELECT key, locator, tool, severity, title, evidence, first_seen, resolved_at, ignored FROM findings
      WHERE ${where} AND CASE ?6 WHEN 'otevrene' THEN resolved_at IS NULL AND ignored = 0 WHEN 'ignorovane' THEN resolved_at IS NULL AND ignored = 1 WHEN 'opravene' THEN resolved_at IS NOT NULL ELSE 1 END
      ORDER BY CASE WHEN ?6 = 'opravene' THEN resolved_at END DESC, resolved_at IS NOT NULL, ignored,
               CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, first_seen DESC, key, locator LIMIT ?7 OFFSET ?8`,
  )
    .bind(...binds, filter.state, PER_PAGE, (page - 1) * PER_PAGE)
    .all<Finding>();
  return { rows: rows.results, counts, pages, filter: { ...filter, page } };
}

export const Findings: FC<{ siteId: string; data: Awaited<ReturnType<typeof siteFindings>>; canEdit: boolean; tz: string }> = ({ siteId, data, canEdit, tz }) => {
  const { rows, counts, pages, filter } = data;
  const narrowed = !!(filter.severity || filter.type || filter.from || filter.to);
  const url = (change: Partial<Filter>) => findingsUrl(siteId, { ...filter, page: 1, ...change });
  return (
    <div class="card" id="nalezy">
      <strong>Nálezy auditu</strong>
      <nav class="tabs" aria-label="Stav nálezů">
        {(Object.keys(STATE) as State[]).map((s) => (
          <a href={url({ state: s })} class={filter.state === s ? 'on' : ''} aria-current={filter.state === s ? 'true' : undefined}>
            {STATE[s]} ({counts[s]})
          </a>
        ))}
      </nav>
      <form class="grid filter" method="get" action={`/web/${siteId}#nalezy`}>
        {filter.state !== 'otevrene' && <input type="hidden" name="stav" value={filter.state} />}
        <label>
          Závažnost
          <select name="zavaznost">
            <option value="">Všechny</option>
            {Object.entries(SEVERITY).map(([v, [, label]]) => (
              <option value={v} selected={filter.severity === v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Typ
          <select name="typ">
            <option value="">Všechny</option>
            {Object.entries(TYPE).map(([v, label]) => (
              <option value={v} selected={filter.type === v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Nalezeno od
          <input name="od" type="date" value={filter.from} />
        </label>
        <label>
          Nalezeno do
          <input name="do" type="date" value={filter.to} />
        </label>
        <div class="row">
          <button class="pri">Filtrovat</button>
          {narrowed && (
            <a class="btn" href={url({ severity: '', type: '', from: '', to: '' })}>
              Zrušit filtr
            </a>
          )}
        </div>
      </form>
      {rows.length === 0 ? (
        <p class="mute">{narrowed ? 'Filtru nic neodpovídá.' : filter.state === 'opravene' ? 'Zatím nic opraveného.' : 'Žádný nález.'}</p>
      ) : (
        <div class="scroll">
          <table class="finds">
            <tr>
              <th>Nález</th>
              <th>Závažnost</th>
              <th>Kdy</th>
              {canEdit && filter.state !== 'opravene' && <th />}
            </tr>
            {rows.map((f) => {
              const [cls, label] = SEVERITY[f.severity] ?? SEVERITY.info!;
              return (
                <tr>
                  <td>
                    {f.title}
                    <span class="k">{describe(f)}</span>
                    <span class="k">{TYPE[f.tool] ?? f.tool}</span>
                  </td>
                  <td>
                    <span class={`st ${cls}`}>{label}</span>
                    {!!f.ignored && <span class="k">Ignorováno</span>}
                  </td>
                  <td class="when">
                    <span class="k">Nalezeno {formatDateTime(f.first_seen, tz)}</span>
                    {f.resolved_at && <span class="k good">Opraveno {formatDateTime(f.resolved_at, tz)}</span>}
                  </td>
                  {canEdit && filter.state !== 'opravene' && (
                    <td class="n">
                      {!f.resolved_at && (
                        <form method="post" action={`/web/${siteId}/nalez`}>
                          <input type="hidden" name="key" value={f.key} />
                          <input type="hidden" name="locator" value={f.locator} />
                          <input type="hidden" name="ignored" value={f.ignored ? '0' : '1'} />
                          <input type="hidden" name="filtr" value={findingsUrl(siteId, filter).split(/[?#]/)[1]} />
                          <button class="sm">{f.ignored ? 'Vrátit' : 'Ignorovat'}</button>
                        </form>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </table>
        </div>
      )}
      {pages > 1 && (
        <nav class="row pager" aria-label="Stránky nálezů">
          {filter.page > 1 && (
            <a class="btn" href={url({ page: filter.page - 1 })}>
              Předchozí
            </a>
          )}
          <span class="mute">
            Strana {filter.page} z {pages}
          </span>
          {filter.page < pages && (
            <a class="btn" href={url({ page: filter.page + 1 })}>
              Další
            </a>
          )}
        </nav>
      )}
      <span class="mute">Opravený je nález, který další úplný audit už nenašel.</span>
    </div>
  );
};
