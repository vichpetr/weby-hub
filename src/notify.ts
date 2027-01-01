import { APP_NAME } from './brand';
import type { Env } from './env';
import type { Incident } from './incidents';
import { duration, errorText, formatLocal, iso, localParts } from './util';

const SUMMARY_HOUR = 7;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface Block {
  heading: string;
  text?: string;
}

function render(env: Env, blocks: Block[]) {
  const link = env.PUBLIC_URL;
  return {
    text: [...blocks.map((b) => (b.text ? `${b.heading}\n${b.text}` : b.heading)), `Otevřít přehled: ${link}`].join('\n\n'),
    html:
      blocks.map((b) => `<p><strong>${esc(b.heading)}</strong>${b.text ? `<br>${esc(b.text).replace(/\n/g, '<br>')}` : ''}</p>`).join('') +
      `<p><a href="${esc(link)}">Otevřít přehled</a></p>`,
  };
}

async function send(env: Env, subject: string, blocks: Block[]): Promise<void> {
  await env.EMAIL!.send({ from: { email: env.NOTIFY_FROM, name: APP_NAME }, to: env.NOTIFY_TO, subject, ...render(env, blocks) });
}

/** One e-mail with everything that opened or closed since the last one. Unsent changes wait for the next run. */
export async function mailIncidents(env: Env, now: number): Promise<number> {
  if (!env.EMAIL) return 0;
  const rows = (
    await env.DB.prepare('SELECT * FROM incidents WHERE open_mail_at IS NULL OR (closed_at IS NOT NULL AND close_mail_at IS NULL) ORDER BY opened_at LIMIT 50').all<Incident>()
  ).results;
  if (!rows.length) return 0;
  const open = rows.filter((i) => !i.closed_at);
  const closed = rows.filter((i) => i.closed_at);
  const blocks: Block[] = [
    ...open.map((i) => ({ heading: `🔴 ${i.title}`, text: [i.detail, `Od ${formatLocal(i.opened_at, env.TIMEZONE)}`].filter(Boolean).join('\n') })),
    ...closed.map((i) => ({ heading: `🟢 Vyřešeno: ${i.title}`, text: `Trvalo ${duration(i.opened_at, Date.parse(i.closed_at!))}.` })),
  ];
  const first = open[0] ? open[0].title : `Vyřešeno: ${closed[0]!.title}`;
  await send(env, rows.length > 1 ? `${first} (+${rows.length - 1})` : first, blocks);
  await env.DB.prepare(
    `UPDATE incidents SET open_mail_at = COALESCE(open_mail_at, ?1), close_mail_at = CASE WHEN id IN (SELECT value FROM json_each(?2)) THEN ?1 ELSE close_mail_at END
      WHERE id IN (SELECT value FROM json_each(?3))`,
  )
    .bind(iso(now), JSON.stringify(closed.map((i) => i.id)), JSON.stringify(rows.map((i) => i.id)))
    .run();
  return rows.length;
}

/** The daily summary, sent once a day from SUMMARY_HOUR local time. */
export async function mailSummary(env: Env, now: number): Promise<boolean> {
  if (!env.EMAIL) return false;
  const { day, hour } = localParts(now, env.TIMEZONE);
  if (hour < SUMMARY_HOUR) return false;
  const last = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'summary_day'`).first<{ value: string }>();
  if (last?.value === day) return false;
  const since = iso(now - 864e5);
  const [open, sites, updates] = await Promise.all([
    env.DB.prepare('SELECT title, opened_at FROM incidents WHERE closed_at IS NULL ORDER BY opened_at').all<{ title: string; opened_at: string }>(),
    env.DB.prepare(
      `SELECT s.name, (SELECT AVG(ok) FROM checks c WHERE c.site_id = s.id AND c.at >= ?1) AS up,
              (SELECT visits FROM traffic_daily t WHERE t.site_id = s.id AND t.day = ?2) AS visits,
              (SELECT visits_human FROM traffic_daily t WHERE t.site_id = s.id AND t.day = ?2) AS human
         FROM sites s WHERE s.active = 1 ORDER BY s.name`,
    )
      .bind(since, since.slice(0, 10))
      .all<{ name: string; up: number | null; visits: number | null; human: number | null }>(),
    env.DB.prepare(
      `SELECT s.name, COUNT(*) AS n FROM wp_items i JOIN sites s ON s.id = i.site_id WHERE i.update_to IS NOT NULL AND s.active = 1 GROUP BY s.id`,
    ).all<{ name: string; n: number }>(),
  ]);
  const siteLines = sites.results.map((s) => {
    const up = s.up === null ? 'zatím neměřeno' : `dostupnost ${(Math.floor(s.up * 1000) / 10).toLocaleString('cs-CZ')} %`;
    return `${s.name}: ${up}${s.visits === null ? '' : `, návštěv ${s.visits}${s.human === null ? '' : `, z toho nejspíš lidé ${s.human}`}`}`;
  });
  const n = open.results.length;
  await send(env, n ? `Weby: otevřené problémy (${n})` : 'Weby: vše v pořádku', [
    { heading: 'Otevřené problémy', text: n ? open.results.map((i) => `${i.title} (${duration(i.opened_at, now)})`).join('\n') : 'Žádné.' },
    { heading: 'Weby za posledních 24 hodin (návštěvy za včerejšek)', text: siteLines.join('\n') },
    ...(updates.results.length ? [{ heading: 'Čekající aktualizace WordPressu', text: updates.results.map((u) => `${u.name}: ${u.n}`).join('\n') }] : []),
  ]);
  await env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('summary_day', ?)`).bind(day).run();
  return true;
}

export async function safeMail(env: Env, now: number): Promise<void> {
  for (const job of [mailIncidents, mailSummary]) {
    try {
      await job(env, now);
    } catch (e) {
      console.error(job.name, 'failed', errorText(e));
    }
  }
}
