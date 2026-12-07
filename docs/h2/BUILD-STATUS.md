# H2 Buddy — Build Status

Aktuální snapshot. Historie (fakta beze změny, přesunuto celé 2026-09-29): [docs/h2/history/build/BUILD-STATUS-2026-09-29.md](./history/build/BUILD-STATUS-2026-09-29.md). Rozhodnutí + Authority map: [DECISIONS.md](./DECISIONS.md).

Nová session: přečti tenhle soubor + [DECISIONS.md](./DECISIONS.md). Historii otevírej jen na vyžádání nebo když ti tady chybí detail (evidence bloky, PR odkazy, plné znění Pravidel).

## STAV: PARK — Zmrazeno 12/2026, nahrazeno systémem TARS

- **2026-12-02:** H2 Buddy aplikace (BUILD-01–28), h2-ios a TARS META OS jsou ve stavu **PARK**. Žádný další vývoj. Nahrazuje je systém TARS: Todoist + Google Kalendář + H2 Plánovač (Claude Project) + plánované úlohy + Notion „🛰 TARS“ (TARS Brain).
- **H2 Inbox Watcher (`h2/inbox-watcher/`, server `hz`) zmrazen NENÍ** — je součástí TARS (zachycení diktátu). Poslední změna PR #139 (duplicity + Europe/Prague).
- Běžící služby H2 Buddy (Vercel API routy `app/api/h2/*`, Neon h2-runtime/h2-control, Telegram webhook, cron-job.org budík) se zastavují jen po GO vlastníka. Seznam: Notion „TARS — stav a architektura v1“.
- Text níže je historický snapshot ke dni zmrazení.

## TARS Health — Apple Health ingest (2026-12-05 → 07): GO 5–11 hotovo + D6 všechny metriky; další: 7denní pilot (GO 12)

- Zadání: Apple Health (Health Auto Export, REST, JSON) jako zdroj pro oblast 🏋️ Tělo / Zdraví v TARS.
- **Stav: ROZDĚLANÉ.** GPT brána [DEC-012](./DECISIONS.md#dec-012) = ADJUST: D1 samostatná služba na `hz` + DB `tars_health`, D2 jedna Notion stránka se syncem z `hz`, D3 jen ❓ návrh přes Plánovač, D4 allowlist bez raw JSON, D5 token jen přes Klíčenku. Produkce neschválena.
- Hotovo lokálně, **necommitnuto**, větev `feat/tars-health-ingest` (worktree `muj-web-tars-health`): `tars/health/` (parser s allowlistem, migrace, upsert, souhrn po–ne Europe/Prague, čerstvost, Notion sync, služba, CLI), deploy kit `tars/health/deploy/`, runbook `tars/health/README.md`, PATCH pravidel `tars/health/RULES-v0.34-PATCH.md`. Vercel route odebraná. Testy 52/52 proti lokálnímu Postgresu 17, lokální dry run setup SQL, důkaz že Postgres pod rolemi služby neloguje hodnoty, smoke test bundlu, nezávislé review (1 blocker + 6 important + 7 nitů, vše opraveno).
- Vlastník 2026-12-05 chce i kcal a tep tréninku. Re-gate D4a (GPT 2026-12-06) = **GO, volba A**: ukládat do DB ano, na Notion stránku a do LLM ne (`TARS_HEALTH_PAGE_WORKOUT_DETAILS=0`), varianta B až po 7denním pilotu. Podmínky D4a lokálně splněné (validace avg ≤ max, DB constrainty, explicitní 0 v `install.sh`, testy izolace a purge), testy 52/52. Další krok: GO ke kroku 2 (ADR), commit + PR + Codex review, potom GO kroky 5–12 podle runbooku.
- 2026-12-07: GO krok 2 → commit + [PR honzabindr-max/muj-web#141](https://github.com/honzabindr-max/muj-web/pull/141), CI h2-tests zelené. Codex review 10 kol, každé kolo 1–5 nálezů P1/P2, vše opraveno s testy (63/63). 11. kolo zablokoval usage limit Codexu, Codex ALLOW zatím **není** — merge až po ALLOW. Neprovedeno: merge, cokoli na `hz`, DNS, Notion stránka a integrace, token, pravidla v0.34, nastavení HAE.
- 2026-12-07 ~00:45: **hromadné GO vlastníka pro GO 5–10** (po Codex ALLOW a merge PR #141, bez dalšího čekání; stop jen při neopravitelné chybě, nevratné akci nebo ARCHITECTURE DECISION REQUIRED). Přístupy ověřeny: `ssh hz` (root), Notion a Cloudflare přihlášené v prohlížeči aplikace. Omezení: hodnota hlavičky Authorization nepůjde do chatu (D5, Secret Handling); `security` neumí zapsat do iCloud Klíčenky, takže token bude v lokální Klíčence Macu a do aplikace Hesla ho vlastník vloží sám jedním příkazem (`new-token.sh --copy`) při GO 11.
- 2026-12-07 01:05: Codex vynechán na pokyn vlastníka (11. kolo nedoběhlo kvůli limitu). PR #141 mergnut (`163f7ab`) po zeleném CI. **GO 5 hotovo:** na hz DB `tars_health` (4 tabulky, 4 check constrainty), role bez hesel, log nastavení 0/none/panic na DB i rolích, granty podle návrhu, služba `tars-health-ingest` aktivní na 127.0.0.1:8787, bez hashe tokenu vrací 503. pg_hba: přidány 2 peer řádky pro role služby (záloha `pg_hba.conf.bak-tars-health-*`). PG log sonda: ingest=0, control=2 → OK. Zálohy DB na hz neexistují (jen dpkg-db-backup), tars_health tedy v žádné záloze není. Opravy deploy kitu (větev `fix/tars-health-deploy`): preflight pg_hba per role, psql pro servisní uživatele mimo pg_wrapper, smoke test čeká na start služby.
- 2026-12-07 01:07–01:20: **GO 6 ČÁSTEČNĚ.** Notion stránka „🩺 Zdraví — Apple Health“ (`42f0ae49-f507-81cd-b164-eaa3fc0be4ac`) pod 🛰 TARS. Interní integrace „TARS Health“ (čtení + úprava + vkládání obsahu, bez komentářů a bez uživatelských údajů, bez expirace) má přístup jen k této stránce. `TARS_HEALTH_NOTION_PAGE_ID` na hz nastaveno. **Incident (bez dopadu):** tlačítko Copy v panelu prohlížeče aplikace neumí zapsat do systémové schránky a Notion místo toho zobrazil API token jako text, který se dostal do výstupu nástroje (chat s modelem). Token jsem hned rotoval („Refresh API token“ → Revoke immediately); starý token je neplatný, integrace do té doby nic nečetla ani nezapsala. Nový token se v chatu neobjevil, ale z panelu ho na hz přenést nejde (schránka panelu je izolovaná a přenos přes soubor zamítl bezpečnostní klasifikátor). **Zbývá:** vlastník zkopíruje token v Notionu na Macu a pošle ho na hz jedním příkazem (`pbpaste | ssh hz sudo /opt/tars-health/deploy/set-secret.sh TARS_HEALTH_NOTION_TOKEN`), set-secret pak sám zapne sync timer; potom první sync a kontrola stránky.
- 2026-12-07 01:12: **GO 7 hotovo.** `new-token.sh`: token v lokální Klíčence Macu (služba `tars-health-ingest`, účet `hae`), na hz jen SHA-256 (`TARS_HEALTH_INGEST_TOKEN_SHA256`), ingest restartován, bez tokenu vrací 401. Schránka vyčištěna, token nikde nevypsán.
- 2026-12-07 01:14: **GO 8 hotovo.** Cloudflare A `tars-health` → 167.233.120.16, DNS only. `ship.sh --site`: první pokus selhal na `caddy validate` (Caddyfile používá `{$SUGGEST_PROXY_DOMAIN}` z `/etc/caddy/caddy.env`, validate běžel bez něj), `install.sh` teď validate i reload spouští s EnvironmentFile služby caddy, předchozí stav se vrátil automaticky. Druhý běh OK: certifikát Let's Encrypt (YE1, platí do 6. 3. 2027), `POST /ingest` bez tokenu 401, `GET /` 404, HSTS + X-Robots-Tag. Stávající web suggest běží dál (caddy active).
- 2026-12-07 01:14: **GO 9 hotovo bez Notion části.** Syntetický `sample-v2.json` přes HTTPS: 200, metrics inserted 6, workouts inserted 3, ignored 3; opakované odeslání: unchanged 6 + 3 (idempotence); špatný token 401. PG log sonda: ingest=0, control=2 → OK. Log služby jen počty. Testovací data smazána (TRUNCATE, všechny 4 tabulky = 0 řádků). Kontrola Notion stránky po syncu čeká na Notion token (GO 6).
- 2026-12-07 01:20: **GO 10 hotovo.** Živá pravidla „H2 Planning OS — pravidla“ jsou dál v0.33 (router v0.34 má od GPT brány STOP), proto PATCH zapsán jako doplněk **v0.33.1**: §19 bod 8 „Apple Health jako důkaz (DEC-012)“ (body 1–9 podle `RULES-v0.34-PATCH.md` oddíly 1–5, „modul Plánovač“ → „Plánovač“), řádek v §16, verze v hlavičce. Zpětně ověřeno fetch + diff: jinak se nic nezměnilo. Výjimka z architektury (PATCH oddíl 6) zapsána na stránku „TARS — stav a architektura v1“, do návrhu v0.34 přidán oddíl D „převzít z v0.33.1“.
- 2026-12-07: **D6 — všechny metriky z hodinek (rozhodnutí vlastníka, GPT brána vynechána výslovně vlastníkem).** Allowlist rozšířen na Health Metrics z Apple Watch (48 názvů v `ALLOWED_METRICS` + spánek v nové tabulce `health_sleep`), tep jako denní min/ø/max, jen denní agregáty. Na stránce nový oddíl „Tělo a spánek (týdenní průměry)“: týden vs. minulý týden, dny s daty, jen popis bez diagnózy. Migrace `0002_watch_metrics.sql` (idempotentní, `install.sh` pouští všechny migrace v jedné transakci). Testy 69/69. [PR honzabindr-max/muj-web#143](https://github.com/honzabindr-max/muj-web/pull/143) CI zelené, mergnut (`f1be67c`). Pravidla v Notionu: v0.33.2 (§19 bod 8.9 upřesněn, nový bod 8.10 „jen popis, žádná diagnóza“).
- 2026-12-07 10:01–10:03: **D6 nasazeno na hz** (`ship.sh`): migrace 0002 v jedné transakci, `health_sleep` + granty (ingest select/insert/update, sync select), 3 nové check constrainty, PG log sonda OK (ingest=0), veřejný endpoint bez tokenu 401. E2E se syntetickým `sample-v2.json` přes HTTPS: metrics 8, sleep 1, workouts 3 vloženo, ignored 0. **GO 6 dokončeno:** Notion token na hz (vložil vlastník), sync timer zapnutý (další běh 8. 12. 7:05), první sync `sync_ok` (18 bloků), stránka ukazuje oddíl „Tělo a spánek“ a tréninky bez kcal a tepu. Syntetická data smazána (TRUNCATE 5 tabulek, 0 řádků), druhý sync: stránka „❌ ŽÁDNÁ DATA“. **Zjištění:** iPhone v 9:51 a 9:52 poslal 2 požadavky s neplatnou hlavičkou (401); token v Klíčence Macu se shoduje s hashem na hz, chyba je v hodnotě hlavičky v HAE. **Další krok:** GO 11 — vlastník opraví hlavičku v HAE; potom ověřit první reálný import (počty + `ignored_names`).
- 2026-12-07 10:20–10:41: **GO 11 hotovo.** Diagnostika 401 (PR #145, `307ba3d`): log `ingest_unauthorized` teď nese důvod a délku, nikdy hodnotu; důvod byl `missing` = HAE hlavičku vůbec neposílal (chyba v klíči hlavičky v HAE, opraveno vlastníkem). Po 10 neúspěšných pokusech zablokoval limiter IP telefonu na 15 min (HAE hlásí „připojení ztraceno“); zrušeno restartem `tars-health-ingest`. Reálná data 1.–7. 12.: 7 dávek metrik (144 denních hodnot, 28 názvů, `ignored` 0 = názvy HAE sedí s allowlistem), 2 noci spánku, 5 tréninků (všechny s kcal a ø/max tepem, Workout Metrics netřeba). Sync `sync_ok`, callout ✅ obě čerstvá. **Oprava:** HAE posílá názvy tréninků v jazyce aplikace („Funkční posilování“), počítadlo posilovny znalo jen anglické → `isStrengthWorkout` (EN + CZ), testy 71/71.
- 2026-12-07: **Sync stránky každou hodinu** (pokyn vlastníka): `tars-health-sync.timer` místo denně 7:05 + ne 18:30 teď `*:05` Europe/Prague (běh 7:05 dál před Ranním briefem, 18:05 před Nedělním debriefem). `install.sh` po `daemon-reload` restartuje zapnutý timer, aby nový rozvrh platil hned. Platnost stránky (26 h) beze změny. Po nasazení (PR #147, `7096a38`) zablokoval systemd start syncu (`start-limit-hit`): služba měla `StartLimitBurst=6` za 6 h, na hodinový rozvrh málo. Oprava: limit 8 startů za 1 h (běh + opakování po 10 min + ruční start), `install.sh` před restartem timeru volá `reset-failed`.

## Aktuální stav (2026-09-29)

- **Vývoj H2 Buddy (BUILD-12+) POZASTAVEN** od 2026-09-23 kvůli nákladové architektuře (historie ř. 3 — "STAV 2026-09-23" odstavec; **ne** DEC-009 — DEC-009 je samostatné rozhodnutí o H2-IW pilotu, ne o pozastavení BUILD-12+).
- **BUILD-10 (Buddy runtime): DEPLOYED. BUILD-11 (Telegram + web delivery): KOMPLETNÍ** — MERGED, NASAZENO, [PR #47](https://github.com/honzabindr-max/muj-web/pull/47) (historie ř. 4).
- **M1 (Buddy Live): DOSAŽENO 2026-09-05** — ověřeno přímým dotazem do produkční DB, ne jen tvrzením (historie ř. 5–7: první reálná Buddy odpověď přes Telegram, end-to-end příchozí zpráva → job → Sonnet → delivery).
- **H2-IW — H2 Inbox Watcher: V PROVOZU** od 2026-09-23 15:08 UTC (timer na Hetzner VPS `hz`, minutely), pilot *H2 Planning OS*. Rozhodnutí + doplňky 1–10: [DECISIONS.md#dec-009](./DECISIONS.md#dec-009). Nasazení po posledním zápisu do historie/DECISIONS.md, jeden řádek na PR podle `git log`:
  - 2026-09-24 [PR #65](https://github.com/honzabindr-max/muj-web/pull/65) — celodenní kalendářní událost se nikdy nevytváří místo timed EVENTu (Planning OS v0.11 §3).
  - 2026-09-24 [PR #66](https://github.com/honzabindr-max/muj-web/pull/66) — all-day popup jen pro jednodenní povinnost, zrušen výchozí `povinnost` (v0.11.1).
  - 2026-09-25 [PR #68](https://github.com/honzabindr-max/muj-web/pull/68) — `deadline_date` se nikdy neposílá do Todoistu, opakovaná apply chyba jde do karantény.
  - 2026-09-26 [PR #69](https://github.com/honzabindr-max/muj-web/pull/69) — chyba apply u jedné položky už nekrmí run-failure streak.
  - 2026-09-26 [PR #67](https://github.com/honzabindr-max/muj-web/pull/67) — kontrola konzistence dne v týdnu vs. datum pro EVENT/BLOCK/TASK.
- **DEC-010 (2026-09-29):** GPT Architecture Delta Review v2 stanovila rozsah dalšího H2 vývoje (cost modes, deterministický Janitor, bootstrap cleanup, owner-scoped profil, sensitivity defaults, certifikovaný router, skill metadata, Planning Validator v1) a authority mapu. [DECISIONS.md#dec-010](./DECISIONS.md#dec-010).

## Bloky BUILD-01 — BUILD-28

Stavy: `TODO` | `IN PROGRESS` | `AT GREEN` | `DEPLOYED` | `BLOCKED`. Plná evidence (PR odkazy, commity, AT ownership) je v historii výše.

| Blok | Název | Stav |
|---|---|---|
| BUILD-01 | Foundation & configuration | AT GREEN |
| BUILD-02 | Neon data layer | AT GREEN — DOKONČENO |
| BUILD-03 | Crypto & privacy foundation | AT GREEN — MERGED |
| BUILD-03A | Identity, sessions & recent re-auth | AT GREEN — MERGED, DEPLOYED |
| BUILD-04 | Unified ingestion | AT GREEN — MERGED, DEPLOYED |
| BUILD-05 | Queue, lease, fencing, quarantine | AT GREEN — MERGED, DEPLOYED |
| BUILD-06 | Voice transcription | AT GREEN — MERGED, DEPLOYED |
| BUILD-07 | Prompt Registry & model adapter | AT GREEN — MERGED, DEPLOYED |
| BUILD-08 | Operational extraction | AT GREEN — MERGED, DEPLOYED |
| BUILD-09 | Context Engine | AT GREEN — MERGED, DEPLOYED (4 kroky/PR) |
| BUILD-10 | Buddy runtime | **DEPLOYED** |
| BUILD-11 | Telegram + web delivery | **KOMPLETNÍ — MERGED, DEPLOYED** ([PR #47](https://github.com/honzabindr-max/muj-web/pull/47)); Pravidlo 10 (delivery testuje `owner_control_epoch`) splněno — 6 testů v `h2/delivery/__tests__/deliver-response.test.ts` |
| — | **MILESTONE M1 — Buddy Live** | **DOSAŽENO 2026-09-05** |
| BUILD-12 | Executive objects | TODO — pozastaveno (viz "Aktuální stav") |
| BUILD-13 | Google Calendar | TODO — pozastaveno |
| BUILD-14 | Blind learning pipeline | TODO — pozastaveno |
| BUILD-15 | Influence linking / I8 | TODO — pozastaveno |
| BUILD-16 | Evidence / claims / deterministic metrics | TODO — pozastaveno |
| BUILD-17 | Experiments & Living OS | TODO — pozastaveno |
| BUILD-18 | 24-domain My Map + Discoveries | TODO — pozastaveno |
| BUILD-19 | Timeline & Memory Inspector | TODO — pozastaveno |
| BUILD-20 | Deletion Ledger + selective hard delete | TODO — pozastaveno |
| BUILD-21 | Backups & restore | TODO — pozastaveno |
| BUILD-22 | Full H2 Destruction | TODO — pozastaveno |
| BUILD-23 | Scheduler, jobs, health | TODO — pozastaveno |
| BUILD-24 | Proactivity & cycles | TODO — pozastaveno |
| BUILD-25 | Reviews & Wrapped | TODO — pozastaveno |
| BUILD-26 | Full web product surfaces | TODO — pozastaveno |
| BUILD-27 | Usage & budget guardrails | TODO — pozastaveno |
| BUILD-28 | Exit Package | TODO — pozastaveno |

**Tabulka v historii (ř. 1479–1481) je zastaralá, platí záhlaví historie ř. 3–7.** Historický soubor se nemění — tenhle řádek je jen upozornění, kam se dívat.

## M1 deploy gate (Buddy Live) — stav podle dostupného důkazu

- [x] Všechny acceptance testy vlastněné BUILD-01 až BUILD-11 / BUILD-03A jsou zelené. — historie ř. 4–7 (BUILD-11 KOMPLETNÍ, M1 DOSAŽENO) + AT-10/Pravidlo 10 testy explicitně zmíněné (historie ř. 386–388).
- [x] Produkční secrets/config jsou ověřené. — `check-required-env.ts` opakovaně OK proti production i preview napříč evidence bloky historie, žádný chybějící nález ke dni M1.
- Smoke test proběhne na produkci: Telegram text + voice + web. — **ČÁSTEČNĚ.** Telegram text ověřen (M1 odstavec: 3 reálné zprávy 2026-09-05). Voice a web smoke test nemá v historii vlastní evidence blok — **neověřeno**.
- Minimální metering: `usage_ledger` zápisy živé + tvrdý strop 35 USD/měsíc vynucený. — `usage_ledger`/`llm_runs` zápisy živé (BUILD-07/BUILD-10 evidence). Tvrdý měsíční strop 35 USD **NENÍ vynucený** — checklist v historii zůstal nezaškrtnutý a žádný enforcement kód není v historii zmíněný. Řeší COST-MODES plán (DEC-011, samostatná dávka).
- `docs/h2/EXPERIMENT-0.md` založen. — soubor v repu neexistuje. **Neověřeno/nesplněno.**
- Neon h2-runtime a h2-control upgradovány z Free na **Launch** plán, History Retention na **7 dní**. — žádný důkaz upgradu v historii, DEC-003 poslední zmínka je stále Free/6h. **Neověřeno.**
- Roli `h2_migrator` nastaveno heslo, migrace přes ni místo `neondb_owner`. — DEC-006 poslední zmínka je stále vědomá odchylka na `neondb_owner`. **Neověřeno.**

M1 DOSAŽENO (produkční provoz funguje) a M1 deploy gate (formální checklist) nejsou totéž — gate má 3 nesplněné/neověřené položky přesto, že Buddy živě odpovídal na produkci. Tenhle soubor to jen přesně reportuje, neřeší.

## Otevřené položky

- BUILD-12+ čekají na rozhodnutí ownera pokračovat po pozastavení z 2026-09-23 (nákladová architektura) — **ne** z DEC-009.
- M1 deploy gate: metering strop, `EXPERIMENT-0.md`, Neon Launch upgrade, `h2_migrator` heslo — viz checklist výše.
- Retry taxonomie, Haiku Structured Outputs (`OPERATIONAL_EXTRACTION`) a refuz/ořez metering mezera — forward-pointery zapsané v historii, neimplementováno.
- TARS: Chrome TARS-agent (`tars/orch/guard/tars-browser.sh`) při startu bere fokus okna — vyřešit bez kradení fokusu (okno mimo obrazovku / samostatný Space / druhý displej; plný headless nejde kvůli `display.ts`). Otevřeno 2026-11-15, nezačato. Zdroj: report „TARS prohlížeč 9333“ ze session 2026-11-15.
- TARS: payload ~150k znaků (4 inline Notion stránky) přesahuje limit `browser_type` — dávkování nebo jiný způsob vložení (např. `browser_run_code_unsafe`). Zakázka `wo-20261104-212430` zaparkovaná jako FAILED (manual abort 2026-11-15), `work.good-inventions.tars-orch` vypnutý (`launchctl bootout`); návrat: `tars/orch/launchd/install.sh wake-gate` jen s GO. Zdroj: tentýž report.
- Plné znění otevřených bodů (číslované 1–7, stav 2026-09-04) je v historii výše — nekopíruje se sem, ať se nerozchází se zdrojem.

## Pravidla — přehled (plné znění v historii)

1. Jeden BUILD blok = jedna větev = jeden PR = jeden evidence block.
2. Slice je hotový, až jsou jeho AT (nebo schema/unit/integration testy) zelené.
3. Nejasnost měnící Product Spec/I1–I8/Locked Architecture → `ARCHITECTURE DECISION REQUIRED` do DECISIONS.md, zastavit jen dotčený slice.
4. GO od Honzíka je potřeba na: merge do `main`, env/secrets ve Vercelu, produkční migrace, utrácení/limity, mazání dat, rozšíření oprávnění.
5. Migrace se na Neon neaplikují automaticky — ověřovat vždy přímým dotazem na `_h2_migrations`, ne předpokladem.
6. Kanonická externí doména je `https://www.good-inventions.work/...`, nikdy apex (redirect webhooky nenásledují).
7. Standardní ad hoc ověřovací nástroj: `h2/db/scripts/verify-ingestion.ts` (role `h2_runtime`, jen counts/states/timestamps).
8. Preflight kontrola produkčních env proměnných je povinný ruční krok deploy gate: `h2/build-governance/required-env.ts` + `h2/db/scripts/check-required-env.ts`. Pořadí: env proměnná → deploy → ověření.
9. Ověřovací skript nad RLS-chráněnými daty musí po `set_config` ověřit readbackem, že scope skutečně platí — tichá nula je horší než chyba.
10. BUILD-11 se nesmí uzavřít AT GREEN bez testu, že delivery neodešle odpověď při stale `owner_control_epoch`. — **splněno**, viz tabulka výše.
11. Žádné no-code automation platformy (Zapier/Make/n8n) v core message-processing (data plane) cestě H2 Buddy. Autentizovaný ping bez payloadu (control plane, např. queue wakeup) je přípustný za podmínek v historii.
12. Migrační env workflow: `.env.migrate.preview` + `.env.migrate.production`, hesla se vkládají jednou za session přes `write-migrate-env.sh`.

## Zdroje pravdy

Viz [Authority map v DECISIONS.md](./DECISIONS.md#authority-map). Notion mirror (*H2 Buddy — Build Status (mirror)*) je odvozený výstup, ne autoritativní — zdroj pravdy zůstává tento repozitář.
