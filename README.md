# Maják (weby-hub)

Přehled a hlídání webů ve správě. Jeden Cloudflare Worker (Hono, D1) na `weby.petrvich.work`.

## Co dělá

| Co | Jak často | Kde |
|---|---|---|
| Dostupnost: HTTP kontrola, druhý pokus po 8 s, volitelně text na stránce | 15 min | `src/uptime.ts` |
| Ticho: zdroj přestal posílat data | 15 min | `src/sources.ts` |
| Návštěvnost s odhadem lidí a robotů, zdroje návštěv a AI roboti z Cloudflare GraphQL (posledních 7 dní se doplní samo) | denně | `src/traffic.ts`, `src/bots.ts` |
| Návštěvy po dnech a jejich zdroje z Google Analytics (nepovinné, posledních 28 dní) | denně | `src/google.ts` |
| Audit WordPressu přes čtecí REST routy pluginu [PeekAudit](https://github.com/vichpetr/PeekAudit) (dřív WP Audit Reader) | denně, po částech, každý web zvlášť vedle ostatních | `src/wp.ts` |
| Hlášení vlastních aplikací a úloh, `POST /api/report` | podle aplikace | `src/sources.ts` |
| E-mail při problému, po vyřešení a denní souhrn od 7:00 | 5 min | `src/notify.ts` |

Do sledovaných webů hub nic nezapisuje a nepřidává žádný skript.

Otevřená stránka se sama obnovuje (`src/live.ts`): každých 30 s se zeptá, jestli se něco změnilo, a jen tehdy načte nový obsah. Na pozadí a při vyplňování formuláře čeká. Stejný skript odesílá formuláře na pozadí: obsah se vymění na místě, stránka neposkočí, rozepsané údaje v ostatních formulářích zůstanou a výsledek se ukáže dole. Bez JavaScriptu fungují formuláře běžně. Formulář, který má odeslat sám prohlížeč, označ `data-native`.

## Název a vzhled

Aplikace se jmenuje Maják. Repo, Worker, databáze i adresa zůstávají `weby-hub` a `weby.petrvich.work`: na adrese závisí přihlášení přes Google, passkey a připojení WordPressu.

- Název a nápis v hlavičce: `src/brand.tsx`. Barvy: začátek `src/ui.tsx`.
- Logo na světlé a tmavé pozadí: `brand/`. Ikony pro prohlížeč a telefon: `public/`, jsou veřejné i bez přihlášení.
- Písmo nápisu je Barlow Condensed Bold (licence SIL OFL), v aplikaci jen jako křivky.

## Limity

- Hub běží na Cloudflare, stejně jako většina sledovaných webů. Velký výpadek Cloudflare proto nenahlásí. `/healthz` vrací 503, když cron 20 minut neběžel nebo se ještě nerozběhl; má ho hlídat něco mimo Cloudflare.
- Roboti se poznávají podle user agentu, který jde podvrhnout. Počet lidí je odhad: aktuální prohlížeč, který kromě stránky načetl i její skripty nebo styly. Robot s opravdovým prohlížečem se počítá mezi lidi, člověk se stránkou uloženou v prohlížeči může chybět.
- Zdroje návštěv poskytuje Cloudflare jen u placených tarifů zóny. U zón na tarifu Free je ukáže jen Google Analytics, a to pouze za lidi, kteří povolili měření.
- Weby mimo Cloudflare (školy na WordPressu) mají návštěvnost jen z Google Analytics, tedy bez robotů a bez lidí, kteří měření nepovolili.
- Hledání v Googlu hub nesleduje, dělá to Plánovač příspěvků (social.petrvich.work).
- Návštěva z AI asistentů bez hlavičky Referer se počítá jako „Přímo nebo neznámo“.

## Nasazení

Nasazuje Cloudflare (Workers Builds, Worker `weby-hub` napojený na toto repo). Merge do `main` spustí testy (`npm run build`), migrace D1 a nasazení (`npm run deploy`). Po úspěchu GitHub ověří běžící aplikaci (`.github/workflows/smoke.yml`). Databáze D1 a Cloudflare Access už existují.

Nastavení v Cloudflare u Workeru `weby-hub`:

- **Settings → Build:** build command `npm run build`, deploy command `npm run deploy`.
- **Náhledy větví (Previews)** jsou vypnuté: hub má jen produkční databázi a přihlášení, změny kontroluje CI.
- **API token buildu** (`weby-hub build token`) potřebuje k výchozím oprávněním navíc **Account → D1 → Edit**, jinak migrace selžou.
- **Settings → Variables and Secrets**, typ Secret:

| Secret | Obsah |
|---|---|
| `CF_ANALYTICS_TOKEN` | jen **Zone → Analytics → Read** pro zóny ve třech účtech se sledovanými weby (hlavní, bru-tech, Plan and Pan) |
| `TOKEN_ENC_KEY` | `openssl rand -hex 32`, ulož i do 1Password; bez něj se uložená hesla WordPressu nedají přečíst |

| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | nepovinné: přihlášení Google účtem, viz níže |
| `GOOGLE_SA_KEY` | nepovinné: celý obsah JSON klíče servisního účtu Googlu |

Bez prvních dvou secrets se nasazení zastaví.

### Přihlášení Google účtem

1. V [Google Auth Platform](https://console.cloud.google.com/auth/clients) založ klienta typu **Web application** s adresou pro přesměrování `https://weby.petrvich.work/prihlaseni/google/zpet`.
2. V části **Audience** nastav External a stav **In production**. Aplikace žádá jen o e-mail, ověření Googlem nepotřebuje.
3. Client ID vlož jako secret `GOOGLE_CLIENT_ID`, client secret jako `GOOGLE_CLIENT_SECRET`.
4. Přihlas se na `/prihlaseni` a na stránce Účet si přidej passkey. Teprve když obojí funguje, jde vypnout Cloudflare Access.

### Google data

1. V projektu Google Cloud, kde je servisní účet, zapni **Google Analytics Data API**.
2. Servisnímu účtu (jeho e-mail) dej v Google Analytics roli **Čtenář** pro celý účet „Petr Vích weby“ (Správce → Správa přístupu k účtu). Platí pak pro všechny weby.
3. Vlož jeho JSON klíč jako secret `GOOGLE_SA_KEY`.
4. Čísla služeb dosavadních webů doplní migrace `0008_ga_visits.sql`. U nového webu ho zapiš v Nastavení webu (jen číslice, ne měřicí ID `G-…`).
5. Do 24 hodin se u webů objeví zdroje návštěv. Chybu přístupu ukáže detail webu.

Doména `petrvich.work` musí mít zapnuté Cloudflare Email Sending (plánovač příspěvků ji už používá).

## Zabezpečení

- Dovnitř se dostane jen aktivní uživatel hubu. Přihlásí se Google účtem nebo pomocí passkey. Cloudflare Access je od 31. 12. 2026 vypnutý pravidlem Bypass; když se to pravidlo smaže, zase chrání celou adresu a hub jeho přihlášení uznává. Podpis, příjemce i e-mail ověřuje aplikace vždy sama a bez nastavení nepustí nikoho.
- Přihlášení platí 14 dní, v databázi je jen otisk. Vypnutí účtu ho zruší hned.
- Bez přihlášení odpovídá jen přihlašovací stránka, `/healthz` (běží / neběží a čas posledního běhu) a `/api/report` (vyžaduje token, v databázi je jen jeho otisk).
- Formuláře přijímají jen požadavky z vlastní domény, stránky mají přísnou CSP, která povolí jen vlastní skripty.
- Hesla aplikací a OAuth tokeny z WordPressu jsou šifrované (AES-GCM) a neposílají se na přesměrované adresy.
- Hub do sledovaných webů nic nezapisuje.
- IP adresy návštěvníků z Cloudflare hub použije jen při výpočtu k rozlišení lidí a robotů. Do databáze ani do logu se neukládají.

## Uživatelé a role

Uživatele zakládá správce na stránce Uživatelé podle e-mailu Google účtu. Pozvánka se neposílá. Při prvním přihlášení se účet spojí s tím Google účtem natrvalo.

| Role | Co může |
|---|---|
| Správce | všechno, vidí všechny weby |
| Editor webu | vidí ho a upravuje jeho sledování, nálezy a připojení WordPressu; adresu webu a číslo Google Analytics ne |
| Čtenář webu | jen si ho prohlíží |

Role editor a čtenář se nastavují u každého webu zvlášť. Zvlášť se volí i role pro ostatní weby včetně těch přidaných později, výchozí je bez přístupu.

Adresy v `ALLOWED_EMAILS` (`wrangler.jsonc`) jsou vždy aktivní správci, takže se hlavní správce nemůže zamknout. Když přijde o Google účet i passkey, přidá se sem jiná adresa.

## Nálezy auditu

Detail webu s připojeným WordPressem ukazuje nálezy po 25 na stránku: otevřené, opravené, ignorované nebo všechny, s filtrem podle závažnosti, typu (nástroj auditu) a dne nálezu. Opravený je nález, který další úplný audit už nenašel; u něj je vidět, kdy to audit zjistil. Když se vrátí, je znovu otevřený s novým dnem nálezu. Kód je v `src/findings.tsx`.

## Připojení WordPressu

Přes OAuth (doporučeno, plugin novější než 0.2.0):

1. Nástroje → PeekAudit (ve verzi 0.3 Audit Reader): zapni přístup, zapni přihlášení přes OAuth a mezi další povolené aplikace přidej `weby.petrvich.work`.
2. Uživatel s rolí `audit_reader`. Heslo aplikace nepotřebuje.
3. V hubu: detail webu → **Připojit přes WordPress** a ve WordPressu jako správce potvrdit.

Tokeny jsou v databázi zašifrované a obnovují se samy. Souhlas platí 90 dní, týden před koncem přijde e-mail a stačí krok 3 zopakovat. Odpojení v hubu souhlas ve WordPressu zruší.

Heslem aplikace: v pluginu zapni čtecí REST routy, vytvoř uživateli `audit_reader` heslo aplikace a vlož ho v detailu webu pod **Připojit heslem aplikace**.

## Hlášení z vlastní aplikace

Nastavení → Přidat vlastní aplikaci vytvoří token.

```bash
curl -X POST https://weby.petrvich.work/api/report \
  -H "Authorization: Bearer whb_…" \
  -d '{"status":"ok","message":"záloha hotová"}'
```

`status` je `ok`, `warn` nebo `fail` (otevře problém). Bez těla platí `ok`.

## Vývoj

```bash
npm ci
printf 'TOKEN_ENC_KEY=%s\nCF_ANALYTICS_TOKEN=x\n' "$(openssl rand -hex 32)" > .dev.vars
npx wrangler d1 migrations apply weby-hub --local
npm run dev        # http://localhost:8787, přihlášení se přeskočí
npm test && npm run typecheck
```

Cron ručně: `curl "localhost:8787/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"`. Práci vybírá minuta spuštění, viz `src/index.ts`.
