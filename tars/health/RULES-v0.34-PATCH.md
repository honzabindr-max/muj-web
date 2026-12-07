# PATCH pro Opus: Planning OS v0.33 → v0.34 (TARS Health, DEC-012)

Stav: ZAPSÁNO 2026-12-07 jako doplněk v0.33.1 (§19 bod 8 živých pravidel; v0.34 router dosud neaplikovaný). Zapsal Claude Code na výslovné GO 10 vlastníka. Oddíl 6 je na stránce „TARS — stav a architektura v1“.
Znění sekcí v0.33 jsem tady necitoval; vkládá se jako doplněk k uvedeným místům, nic stávajícího se nemaže.

## 1. §19 (Mapa života, rytmy) — nový bod „Zdroj důkazu: Apple Health“

> **19.x Apple Health jako důkaz.** Stránka „🩺 Zdraví — Apple Health“ (generuje služba TARS Health, jen čtení) je
> **důkaz**, ne zápis. Platí §19 bod 5 a §11: dokončení se nikdy neodvozuje.
> 1. Z této stránky smí TARS vytvořit jen ❓ návrh ve tvaru: „Posilovna podle Apple Health: 2/3 (1. 12., 4. 12.). Započíst
>    úterý 1. 12.?“ — **jeden návrh = jeden konkrétní den a jeden rytmus.**
> 2. Čítač `Tento týden` v Mapě života zapisuje dál jen modul Plánovač, a to jen po výslovném potvrzení **toho
>    konkrétního návrhu** („ano“, „hotovo“, ✅ u něj). „Ano“ ke spuštění Debriefu ani obecné „ok“ není potvrzení splnění.
> 3. Bez dvojího započtení: pokud už Plánovač pro daný den a rytmus zapsal splnění (ruční „hotovo“), návrh se pro ten den
>    nevytváří. Jeden den = nejvýš jeden slot rytmu, i když stránka uvádí víc tréninků.
> 4. Když stránka u **tréninků** neříká „čerstvá“ (ZASTARALÁ / ŽÁDNÁ DATA), TARS z ní nevytváří návrhy ani nehodnotí
>    zanedbání. Totéž pro kroky a vzdálenost. Když už uplynulo „Stránka platí do …“, ber celou stránku jako ZASTARALOU,
>    i když callout říká ✅. Den uvedený jako „bez dat“ není nula a není zanedbání.
> 5. Do Mapy života se nikdy nepřepisují čísla ze stránky (kroky, km) — jen potvrzené splnění rytmu přes Plánovač.
> 6. (DEC-012 D6, 2026-12-07) Oddíl „Tělo a spánek (týdenní průměry)“ (spánek, klidový tep, HRV, kyslík, dech, cvičení,
>    stání, energie, světlo, hluk) TARS jen popisuje: hodnota, trend proti minulému týdnu, dny s daty. Žádné zdravotní
>    hodnocení, diagnóza ani rada k léčbě; při dotazu na zdravotní význam odkáže na lékaře. Metrika, která na stránce
>    chybí, nemá data — není nula. Platí stav dat z calloutu (metriky z hodinek) a „Stránka platí do“.

## 2. Nedělní debrief — krok „Detektor zanedbávání“

> Před vyhodnocením rytmu 🏋️ Tělo přečti stránku „🩺 Zdraví — Apple Health“ (synchronizuje se každou hodinu v :05, naposledy před debriefem v 18:05).
> - Tréninky čerstvé a stránka v platnosti („Stránka platí do …“ je v budoucnu): pro každý den z „Posilovna podle Apple Health … dny“, který ještě není v Mapě života započtený,
>   polož samostatný ❓ návrh (viz §19.x bod 1). Počítej s ním až po potvrzení.
> - Jinak: napiš jednu větu „Apple Health data nejsou čerstvá (poslední import …), rytmus Tělo hodnotím
>   jen podle ručních záznamů.“ a pokračuj bez nich.
> - Detektor zanedbávání hlásí zanedbání jen podle potvrzených zápisů v Mapě života, nikdy podle samotné stránky.

## 3. Ranní brief (volitelné, doporučeno)

> Jeden řádek z části „Tento týden“: „Tělo: chůze 19,1 km, posilovna podle Apple Health 2/3 (návrh čeká na potvrzení
> v debriefu).“ Jen když jsou oba stavy čerstvé a stránka je v platnosti; jinak řádek vynech. Brief návrhy nepotvrzuje.

## 4. Modul Plánovač

> Zápis splnění rytmu z návrhu „podle Apple Health“ je stejný zápis jako ruční „hotovo“ (stejné pole, stejný čítač),
> v poznámce zdroj „Apple Health, potvrzeno <datum>“. Plánovač nikdy nečte Postgres ani HAE, jen potvrzení v konverzaci.

## 5. Odpovědi na dotazy (modul Život / volný dotaz)

> „Kolik jsem tento týden nachodil?“ → číslo z „Chůze a běh“ + „dny s daty x/y“ + dny bez dat + stav dat. „Poslední tréninky?“ →
> seznam „Posledních 5 tréninků“. Když stav dat není čerstvá, řekni to v první větě.

## 6. Architektura v1 (E4 §4b) — formální výjimka

> **Výjimka TARS Health (DEC-012, GPT gate ADJUST 2026-12-05):** povolený nový vlastní kód = služba TARS Health na `hz`
> (ingest + jednosměrný sync do jedné Notion stránky) a DB `tars_health`. Sada konektorů projektu 🛰 TARS se
> **nemění** (Notion + Todoist + Kalendář); TARS čte jen Notion stránku. Výjimka z F-064 platí jen pro vlastníka a jen
> pro allowlist (kroky, vzdálenost chůze a běhu, typ/čas/délka/vzdálenost tréninku, technická ID; po re-gate D4a 2026-12-06 i kcal a
> průměrný/max tep tréninku, jen v DB, ne na stránce a ne v kontextu TARS). Konec výjimky =
> `decommission.sh`.
