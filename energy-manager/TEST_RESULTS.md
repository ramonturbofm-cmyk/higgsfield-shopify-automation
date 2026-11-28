# Testresultaten — Energy Manager 0.7.0

Alles hieronder is echt uitgevoerd. **Niets is met echte hardware of met uw accounts getest.** Zaptec, Home Assistant,
HomeWizard, Shelly en de SunSpec-omvormer zijn getest tegen nabootsingen (zie COMPATIBILITY.md voor het niveau per
functie). De Windows-test draait op een schone Windows-runner in CI en bedient daar de geïnstalleerde app zelf.

## Nagebootste fouten uit 0.6.1 — eerst falend, daarna opgelost

| Fout | Test (meet bij de ontvangende testdriver) | 0.6.1 | 0.7.0 |
|---|---|---|---|
| Alleen totaalvermogen: laadpaal kreeg 16 A bij 21/1/1 A → L1 37 A | `test_f1_missing_phase_values_create_no_extra_charging_room`, `test_f1_one_phase_value_missing…` | faalt (commit `d32ebc6`, strict xfail) | slaagt (`f4b97c6`) |
| Laadpaal 16 A + warmtepomp 8 A op L1 tegelijk → L1 30 A | `test_f2_simultaneous…`, `test_f2_two_concurrent_requests…`, `test_f2_delayed_feedback…` | faalt | slaagt |
| Home Assistant-schrijftest slaagde na twee leesverzoeken zonder schrijfactie | `test_ha_write_test_only_passes_after_a_real_write_and_restore` | faalt | slaagt (`2322245`) |

## Samenvatting

| Suite | Waar | Resultaat |
|---|---|---|
| pytest EMS | ontwikkelomgeving (Linux, Python 3.13, met echte mosquitto 2.0.18) | **444 passed, 0 failed** |
| ruff | ontwikkelomgeving + CI | geen meldingen |
| pytest EMS + cloud, Linux; Docker amd64 + arm64 (Raspberry Pi 4/5, onder QEMU); systemd-installatie | CI run 46172195977 (commit `f20bcc1`) | **groen** |
| pytest EMS op Windows; installer bouwen; acceptatie van de geïnstalleerde app | CI run 46172195987 (commit `f20bcc1`) | **groen — 20/20 PASS** |
| Hardware | — | **NOT TESTED** |

Nieuwe testbestanden: `test_phase_safety.py` (17), `test_write_test.py` (6), `test_zaptec.py` (24), `test_same_device.py`
(3), `test_planning.py` (17 incl. parameters), `test_reconnect.py` (4), `test_secret_hygiene.py` (1), plus nieuwe tests
in `test_device_library.py` (PV-contact, omvormer die de limiet negeert).

Wat de planningstests aantonen: goedkoopste kwartieren gevolgd en vertrekdoel gehaald; onhaalbaar doel met tekort in
de uitleg; negatieve prijzen (auto en boiler in de negatieve kwartieren, geen teruglevering); ontbrekende prijzen →
zelfconsumptie met reden; zomer-/wintertijd (42 resp. 50 kwartieren tot 07:30); batterij 14 / 15 / 15,1 % bij 15 %
reserve in planning én eindcontrole; warmtepompboiler: opwarmmoment verschuift met de prijs, comfortgrens en minimale
looptijd, opdracht komt bij de juiste driver; apparaat met alleen relaisadvies via de apparaat-API; een volle dag met
PV, batterij, auto en warm water (energiebalans, fasestroom per stap ≤ 25 A, warmwater nooit uit het net in de
avondpiek, journaal met reden per apparaat).

## Opgelost onderweg in CI

* `test_mqtt_against_real_broker` faalde op de huidige Linux-runner: mosquitto kon zijn configuratiebestand in de
  tijdelijke map van pytest niet openen. Nu gestart met alleen `-p <poort>`.
* `test_full_day…` controleerde op Windows te strikt op uren; nu op wat ertoe doet (zie boven).
* Veiligheidsmatrix en keten controller→gateway verwachtten exact 6000 W; de demowoning draait op de echte klok en
  's avonds geeft de verbindingsbewaking terecht minder. Nu: hoogstens de apparaatlimiet, en wat er echt verzonden is.
* Poortreeks van de Testomgeving in tests weer onder het bereik voor uitgaande verbindingen (Linux 32768+).

## Windows-acceptatie 0.7.0 (schone Windows-runner, CI run 46172195987, commit `f20bcc1`)

```
PASS  install: files, Start menu entries and autostart entry present
PASS  Windows app launches (WebView2) and stays open
PASS  background EMS (no window) runs; database created (sqlite, schema v2)
PASS  build identity: server 0.7.0+f20bcc1f3789, built 11/28/2026 17:53:26, web assets 5cc01035f95e5cd9
PASS  live dashboard data: grid 5785 W, EMS status AUTOMATIC
PASS  optimizer active: 121 planned slots, status optimal
PASS  installed app (WebView2): frontend = server build, new wizard (Soort -> Methode), 4 methods for all 15 categories, real brands with functions and alternatives (4 UI checks)
PASS  WebSocket delivers live updates
PASS  settings saved
PASS  app closed, EMS keeps running in the background
PASS  restart via autostart (as after a Windows reboot): settings, mode and history kept (4 -> 5 samples)
PASS  upgrade over existing install: EMS stopped by installer, data and settings kept
PASS  version 0.7.0 everywhere; downgrade over a newer version refused (exit code 1), EMS untouched
PASS  Testomgeving: 10 virtual devices; search recognises exact model; Modbus TCP probe, identity, add, test, shadow and write test OK; SunSpec found
PASS  Testomgeving: P1 meter measures per phase (connection guard: measured), heat pump under full control after its confirmed write test, control handed back (read only)
PASS  Testomgeving: Zaptec Go 2 via the virtual Zaptec cloud - login, installation and charger chosen, write test confirmed and restored
PASS  installed app, Testomgeving: brand/model with Modbus profile, automatic search, SunSpec, P1, Home Assistant via entity lists, edit form, fault injection (11 UI checks)
PASS  uninstall: program, autostart entry and background EMS removed; user data kept
PASS  0.6.1 installed and used: settings changed, device 'Upgrade-relais' added (7 devices), 5 history samples
PASS  upgrade 0.6.1 -> 0.7.0: one server process of version 0.7.0; settings, 7 devices (password still encrypted) and history kept (5 -> 6 samples) (4 UI checks)
WINDOWS ACCEPTANCE: PASS (20 checks)
```

Installer: `EnergyManagerSetup-0.7.0.exe` als CI-artefact `EnergyManager-Windows` (run 46172195987, artefact-ID 15274917094,
zip 71.983.668 bytes, SHA-256 van de zip `f1ea26cdbccf69cc2393236d6d16aefb81d8ea07882912f146cba55edc201d30`). De
SHA-256 van de .exe zelf wordt pas berekend bij publicatie als downloadlink; vanaf deze branch publiceert de workflow
niet. **UNSIGNED TEST BUILD.** Installer, versie (0.7.0+f20bcc1f3789) en deze testresultaten komen uit dezelfde build.

Onderweg in de acceptatie gevonden en opgelost (allemaal in het testscript, niet in Energy Manager): volledige regeling
vraagt terecht eerst een getoonde beslissing in schaduwmodus (nu via een korte handmatige opdracht); PowerShell 7 gaf
de apparatenlijst als één object terug, waardoor de upgradecontrole niets toetste (nu platgeslagen; het wachtwoord
bleek na de upgrade wél bewaard en afgeschermd).

## Niet getest

* Echte apparaten en uw accounts (alleen na uw gerichte toestemming); een echte Home Assistant; een echte Zaptec-cloud;
  Modbus RTU over een echte seriële poort; een fysieke Raspberry Pi (wel arm64 onder QEMU in CI).
* Handmatig doorklikken door een mens op uw eigen pc.

---

# Eerdere release: 0.6.1

Alles hieronder is echt uitgevoerd. **Niets is met echte hardware getest.** De Windows-test is uitgevoerd op een
schone Windows-machine in CI (GitHub Actions `windows-latest`) en bedient daar de **geïnstalleerde app zelf**
(WebView2 via het DevTools-protocol), niet een losse browser. Hij is niet op uw eigen pc uitgevoerd.

## Aanleiding: oude wizard na de upgrade naar 0.6.0

* **Nagebootst** (vóór de reparatie): 0.5.0-server + browser met vast profiel → wizard openen → server vervangen
  door 0.6.0 → zelfde profiel toont nog steeds `Soort → Merk en model → Gegevens → Testen`. De JavaScript-modules
  werden zonder `Cache-Control` geleverd en heuristisch gecachet; ze werden niet eens opnieuw opgevraagd.
* **Na de reparatie**: zelfde scenario toont `Soort → Methode → Gegevens → Testen`; een geopende pagina laadt na
  een serverupdate vanzelf de nieuwe versie (getest: hash `b6502a93…` → `11bc469b…`).

## Samenvatting

| Suite | Waar | Resultaat |
|---|---|---|
| pytest EMS | ontwikkelomgeving (Linux, Python 3.13) | **370 passed, 0 failed** |
| pytest EMS | CI Linux + CI Windows (commit `0ec388b`) | groen |
| pytest Cloud | ontwikkelomgeving + CI (SQLite, PostgreSQL 16) | **26 passed** / groen |
| ruff | ontwikkelomgeving + CI | geen meldingen |
| Nieuw: `tests/test_build_cache.py` | idem | cache-headers, versie-URL's, build-ID, relatieve imports, hash-wijziging |
| Nieuw in `tests/test_device_library.py` | idem | catalogus (echte merken, functies, alternatieven, routes), Home Assistant tegen de virtuele HA tot en met volledige regeling |
| Wizard-acceptatie in Chromium (Testomgeving) | ontwikkelomgeving | **12/12 PASS** |
| Windows-acceptatie, geïnstalleerde app | CI run 38656575512 | **18/18 PASS** (hieronder) |
| Linux, Raspberry Pi (arm64 onder QEMU), systemd, cloud | CI run 38656575522 | **alles groen** |
| Hardware | — | **NOT TESTED** |

## Windows-acceptatie 0.6.1 (schone Windows-runner, CI run 38656575512, commit `0ec388b`)

```
PASS  install: files, Start menu entries and autostart entry present
PASS  Windows app launches (WebView2) and stays open
PASS  background EMS (no window) runs; database created (sqlite, schema v2)
PASS  build identity: server 0.6.1+0ec388bfc0a3, built 10/14/2026 23:56:44, web assets 2baed9fee086a906
PASS  live dashboard data: grid 5260 W, EMS status AUTOMATIC
PASS  optimizer active: 144 planned slots, status optimal
PASS  installed app (WebView2): frontend = server build, new wizard (Soort -> Methode), 4 methods for all 15 categories, real brands with functions and alternatives (4 UI checks)
PASS  WebSocket delivers live updates
PASS  settings saved
PASS  app closed, EMS keeps running in the background
PASS  restart via autostart (as after a Windows reboot): settings, mode and history kept (4 -> 6 samples)
PASS  upgrade over existing install: EMS stopped by installer, data and settings kept
PASS  version 0.6.1 everywhere; downgrade over a newer version refused (exit code 1), EMS untouched
PASS  Testomgeving: 9 virtual devices; search recognises exact model; Modbus TCP probe, identity, add, test, shadow and write test OK; SunSpec found
PASS  installed app, Testomgeving: brand/model with Modbus profile, automatic search, SunSpec, P1, Home Assistant via entity lists, edit form, fault injection (11 UI checks)
PASS  uninstall: program, autostart entry and background EMS removed; user data kept
PASS  0.5.0 installed and used: old wizard opened on the app's WebView2 profile (its files cached), settings changed, 4 history samples
PASS  upgrade 0.5.0 -> 0.6.1: one server process of version 0.6.1, settings and history kept (4 -> 8 samples); the app shows the NEW wizard (4 methods, all categories) despite the cached 0.5.0 files (4 UI checks)
```

De UI-controles in de geïnstalleerde app: frontend en server zelfde build; stappen `Soort → Methode`; alle 4
methoden bij alle 15 soorten; echte merken (Fronius, SMA, SolarEdge, Kostal, Growatt, Enphase …) met functies;
niet-ondersteunde modellen met alternatieve route; Home Assistant/SunSpec als route i.p.v. merk; SunSpec: apparaat
en verbinding apart, TCP zonder RS485-velden. In de Testomgeving daarnaast: merk/model met Modbus-profiel,
automatisch zoeken, SunSpec, P1, Home Assistant via keuzelijsten, bewerkformulier, storing.

De 0.5.0-interface is vóór de upgrade geopend met Edge op het WebView2-profiel van de app (de 0.5.0-app heeft geen
testaansluiting); daarna toont de geïnstalleerde 0.6.1-app de nieuwe wizard.

Installer `EnergyManagerSetup-0.6.1.exe`, 71.890.767 bytes (68,6 MB), SHA-256
`5c27587d64fd05dbab46c3c3f2bd0d395fa688389a34f045116e925314ff5b93` — na publicatie opnieuw gedownload en
nagerekend: gelijk aan SHA256SUMS.txt. **UNSIGNED TEST BUILD.**

## Niet getest

* Echte apparaten — BLOCKED BY HARDWARE; een echte Home Assistant; Modbus RTU over een echte seriële poort.
* Handmatig doorklikken door een mens op een eigen pc (de CI-test bedient wel de echte geïnstalleerde app).

---

# Eerdere release: 0.6.0

Alles hieronder is echt uitgevoerd. **Niets is met echte hardware getest.** De Windows-installatietest is
uitgevoerd op een schone Windows-runner in CI (GitHub Actions `windows-latest`), **niet** op uw eigen pc.

## Samenvatting

| Suite | Waar | Resultaat |
|---|---|---|
| pytest EMS (Python 3.13) | ontwikkelomgeving (Linux) | **363 passed, 0 failed** |
| pytest EMS | CI Linux (Python 3.12) en CI Windows | groen (commit `314806b`; de Home Assistant-brugtest is daarna toegevoegd en alleen lokaal gedraaid) |
| pytest Cloud (SQLite / PostgreSQL 16) | ontwikkelomgeving / CI | **26 passed** / groen — cloud ongewijzigd |
| ruff (backend, tests, tools, cloud, windows) | ontwikkelomgeving + CI | geen meldingen |
| Nieuwe end-to-end tests `tests/test_device_library.py` | ontwikkelomgeving (23) + CI (22, zonder de later toegevoegde HA-test) | **23 passed** |
| Wizard-acceptatie `tests/ui/wizard_acceptance.py` (Chromium, tegen `ems serve --lab`) | ontwikkelomgeving | **9/9 PASS**, geen console- of paginafouten |
| Browser-acceptatie `tests/ui/ui_acceptance.py` (Demo, 22 schermen × 2 niveaus × 2 resoluties, touch, toetsenbord, offline) | ontwikkelomgeving | **5/5 PASS** |
| Windows-installer: bouw + acceptatie op schone Windows-runner | CI run 38639047927 | **13/13 PASS** (zie hieronder) |
| Linux (Docker amd64), Raspberry Pi (arm64 onder QEMU), systemd, cloud-PostgreSQL | CI run 38639048054 | **alles groen** |
| Hardware | — | **NOT TESTED** |

## End-to-end tests tegen virtuele apparaten (opdracht §24)

Echte protocollen op 127.0.0.1 (pymodbus Modbus TCP met officiële SunSpec-modellen, HomeWizard API v1,
Shelly Gen2 RPC), productiedrivers, niets gemockt in de drivers.

| Groep | Tests |
|---|---|
| A — detectie | discovery herkent virtuele warmtepomp/batterij/laadpaal/SunSpec/P1/Shelly als EXACT_MODEL; onbekend Modbus-apparaat blijft PROTOCOL zonder merk; ontdubbelen op serienummer; adreswijziging herkend; adres bijwerken via API |
| B — capabilities | rapport per functie (laadpaal zonder SOC; bediening "na inbedrijfstelling"); SG Ready: "geen vermogensregeling" (NOT_SUPPORTED); generieke/bibliotheekdrivers zonder profiel claimen niets |
| C — alleen lezen / schaduw / volledige keten (API) | Testomgeving start leeg en gemarkeerd; batterij toevoegen via merk/model met profielstandaarden; handmatige opdracht in alleen-lezen bereikt het apparaat niet; schaduwmodus schrijft niets; schrijftest; beperkt → volledig (alleen virtueel); opdracht wordt echt uitgevoerd en losgelaten; zelfde profiel op een echt adres: volledige regeling geblokkeerd; geheime velden via metadata versleuteld; storingsinjectie-API |
| D — Modbus-opdrachten | schrijven + terugleescontrole; buiten bereik geweigerd; onbekende stand geweigerd; Modbus-foutcode; time-out: schrijfopdracht **niet herhaald**; offline; apparaatwatchdog zet opdracht terug |
| E — warmtepomp | SG Ready: standaard alleen stand 2/3; boost uitgevoerd en teruggemeld; eco geweigerd tenzij toegestaan; relais-watchdog; veilige standaard bij loslaten; controller vraagt nooit een geweigerde stand |
| F — batterij en PV | batterij ontladen 3 kW gemeten, boven maximum geweigerd, loslaten = automatisch; SunSpec-identiteit, begrenzing 2 kW werkt, loslaten zet `WMaxLim_Ena` uit; P1 uitlezen; Shelly-schakelaar |
| Profielen | codec (alle datatypes, woord-/bytevolgorde, NaN); ingebouwde catalogus valide en eerlijk (geen HARDWARE_TESTED, community niet schrijfbaar); validatie weigert profielen zonder bron, met onbekende velden, verkeerde status of capability; eigen/community-profielen kunnen schrijven nooit aanzetten (ook niet met een HARDWARE_TESTED-claim); versies + rollback; merkenlijst eerlijk |
| Home Assistant | brug tegen een nagebootste HA-API: kW→W, bediening alleen na bevestiging, juiste service-call, ongeldig token |
| G — UI | wizard-acceptatie (15 soorten, merk/model, automatisch zoeken, test + rapport, opslaan, bewerkformulier blijft staan tijdens live-updates, wachtwoordveld, storing → offline, mobiel 390 px) |
| H — Windows | acceptatiestap 9c in CI (hieronder) |

## Windows-acceptatie 0.6.0 (schone Windows-runner, CI run 38639047927, commit `314806b`)

```
PASS  install: files, Start menu entries and autostart entry present
PASS  Windows app launches (WebView2) and stays open
PASS  background EMS (no window) runs; database created (sqlite, schema v2)
PASS  live dashboard data: grid 5310 W, EMS status AUTOMATIC
PASS  optimizer active: 107 planned slots, status optimal
PASS  WebSocket delivers live updates
PASS  settings saved
PASS  app closed, EMS keeps running in the background
PASS  restart via autostart (as after a Windows reboot): settings, mode and history kept (4 -> 5 samples)
PASS  upgrade over existing install: EMS stopped by installer, data and settings kept
PASS  version 0.6.0 everywhere; downgrade over a newer version refused (exit code 1), EMS untouched
PASS  Testomgeving: 8 virtual devices; search recognises exact model; Modbus TCP probe, identity, add, test, shadow and write test OK; SunSpec found
PASS  uninstall: program, autostart entry and background EMS removed; user data kept
```

Installer `EnergyManagerSetup-0.6.0.exe`, 71.861.715 bytes (68,5 MB), SHA-256
`f88dd88625a1d80a19ee33b30b8265635e5d86cfbdb014ee86b4027248de3d21` — na publicatie opnieuw gedownload en
nagerekend: gelijk aan SHA256SUMS.txt. **UNSIGNED TEST BUILD** (geen handtekening).

## Niet getest

* Echte apparaten (geen enkel merk) — BLOCKED BY HARDWARE; Modbus RTU over een echte seriële poort;
  een echte Home Assistant; mDNS-discovery op een echt netwerk (geen multicast in CI).
* De Windows-app is niet handmatig door een mens doorgeklikt; de CI-acceptatie test installatie, app-start,
  achtergrond-EMS en de Testomgeving via de API. De wizard is in Chromium getest (zelfde webinterface).
* Fysieke Raspberry Pi; nodes op meerdere fysieke machines; Energy Manager Cloud op echte hosting.

---

# Eerdere release: 0.5.0

Alles hieronder is echt uitgevoerd. Niets is met echte hardware getest. De cloud is **niet** op een echte
hostingomgeving getest (zie `cloud/DEPLOYMENT.md`).

## Samenvatting

| Suite | Waar | Resultaat |
|---|---|---|
| pytest EMS (Linux, Python 3.13) | ontwikkelomgeving | **340 passed, 0 failed, 0 skipped** |
| pytest Cloud (SQLite) | ontwikkelomgeving | **26 passed** |
| pytest Cloud (PostgreSQL 16) | ontwikkelomgeving (lokale PostgreSQL 16) | **26 passed** |
| ruff (backend, tests, tools, cloud) | ontwikkelomgeving | geen meldingen |
| Browser-acceptatie EMS (`tests/ui/ui_acceptance.py`, Chromium) | lokaal tegen Demo-server | **5/5 PASS**, geen console- of paginafouten |
| Browser-test cloudportal (Chromium) | lokaal tegen `emcloud serve` | registratie → verificatie → login → locatie → koppelcode → organisatie → account → beheerportaal met verplichte MFA → klant toevoegen → prijs instellen; mobiel 390 px zonder horizontale scroll; alleen verwachte 401's (niet ingelogd) |
| Cloud productiemodus | lokaal | start geweigerd zonder sleutel/https/SMTP/PostgreSQL; met volledige instellingen: health `ok`, geen API-docs, HSTS aan |
| Cloud Docker-image | lokaal (basisimage vervangen door lokaal image i.v.m. Docker Hub-limiet) | gebouwd, start als niet-root, healthcheck `healthy` tegen PostgreSQL 16 |
| EnergyZero live (officieel endpoint, schema) | CI run 37974579113 | HTTP 200; sleutels `base`, `start/end/price.value`; kwartier: 96/96 vandaag, morgen beschikbaar, 0 verworpen; uur idem |
| CI 0.5.0 (Linux, Pi/QEMU, cloud/PostgreSQL, Windows-installer) | CI runs 37978409322 en 37978409302 | **alles groen** — zie hieronder |
| Hardware | — | **NOT TESTED** |

## Nieuwe tests in 0.5.0

| Bestand | Tests | Dekt (opdracht §7 en §21) |
|---|---|---|
| `tests/test_price_sources.py` | 29 | EnergyZero zonder token; ENTSO-E met token; reservebron aan/uit en alleen gaten vullen; SSRF (privé, loopback, 169.254.169.254, CGNAT, ULA, http, inloggegevens, .local, localhost); geen redirects; officiële parameters + retry; ontbrekend kwartier (geschat) en groot gat (ontbreekt); vertraagde publicatie en herhaalschema; 92/96/100 kwartieren via EnergyZero; beursprijs vs. prognose (band, betrouwbaarheid, horizon); verlopen en verouderde prijzen; leveranciersopslagen; negatieve terugleverwaarde; API offline; cache + synchronisatiestatus na herstart; optimizer gebruikt alleen toegestane statussen; geen netladen op prognoses |
| `tests/test_api.py` (+1) | 1 | `/prices/fields`, `/prices/test` (SSRF, uitgeschakelde eigen adressen, demo), gemaskeerde Authorization-header, `/prices/status`, statussen in `/prices` |
| `cloud/tests/test_auth.py` | 11 | registratie + verificatie, wachtwoordbeleid, zelfregistratie uit, cookie + CSRF, uitloggen, brute force (blokkade + IP-limiet), reset (beëindigt sessies, verloopt), wachtwoordloos, MFA (replay, verplicht voor platformbeheer, per organisatie), sessies intrekken, inactiviteit en maximale duur, export en verwijderen |
| `cloud/tests/test_isolation.py` | 5 | geen cross-tenant toegang (404), rollen en privilege-escalatie, toegang per locatie, platformbeheer zonder klantdata, tijdelijke supporttoegang (verloopt, intrekbaar, gelogd) |
| `cloud/tests/test_nodes_billing.py` | 10 | koppelcode (eenmalig, verloopt), brute force op codes, heartbeat/online, geen waarden zonder toestemming, tokenrotatie + intrekken, opdracht zonder recht/locatieschakelaar/licentie, afgeleverd één keer, andere node kan niet bevestigen, verlopen opdrachten, prijzen niet in code, abonnementscyclus, klant toevoegen + prijs + verlengen + opschorten, limieten, productie-instellingen |
| `tests/test_cloud_link.py` | 4 | echt lokaal EMS ↔ cloud: koppelen via lokale API, token niet in YAML, opdracht geweigerd zonder lokale toestemming, geaccepteerd via override-pad + engine, geweigerd door `can_execute` (meter, onbekend apparaat/actie), cloud offline / licentie verlopen / koppeling ingetrokken → lokaal blijft regelen; kijker kan niet koppelen |

## CI 0.5.0

Commit `468046f`, 2026-10-09.

| Job | Resultaat |
|---|---|
| test (Ubuntu, Python 3.12) | ruff schoon; pytest EMS groen; cloudtests (SQLite) groen; `ems selftest` OK; EnergyZero live OK |
| cloud-postgres | cloudtests op PostgreSQL 16 groen; image gebouwd; start in productiemodus zonder instellingen **geweigerd**; met database: health `ok` |
| docker | amd64 + arm64 gebouwd; Linux-acceptatie (Docker amd64) PASS; Raspberry Pi-acceptatie (arm64 onder QEMU, geen fysieke Pi) PASS |
| linux-native | systemd-installatie, herstart, crashherstel, herinstallatie PASS |
| windows | tests (Windows) groen; PyInstaller, Tauri, Inno Setup; acceptatie **12/12 PASS** |

Windows-acceptatie (schone Windows-runner):

```
PASS  install: files, Start menu entries and autostart entry present
PASS  Windows app launches (WebView2) and stays open
PASS  background EMS (no window) runs; database created (sqlite, schema v2)
PASS  live dashboard data: grid 5524 W, EMS status AUTOMATIC
PASS  optimizer active: 115 planned slots, status optimal
PASS  WebSocket delivers live updates
PASS  settings saved
PASS  app closed, EMS keeps running in the background
PASS  restart via autostart (as after a Windows reboot): settings, mode and history kept (4 -> 5 samples)
PASS  upgrade over existing install: EMS stopped by installer, data and settings kept
PASS  version 0.5.0 everywhere; downgrade over a newer version refused (exit code 1), EMS untouched
PASS  uninstall: program, autostart entry and background EMS removed; user data kept
```

Installer `EnergyManagerSetup-0.5.0.exe`, 70.957.052 bytes (67,7 MB), SHA-256
`97575a14129c89a62723c27d782aa9ccee1aa6ce42255327139681aa65643541` — na publicatie opnieuw gedownload en
nagerekend: gelijk aan SHA256SUMS.txt. **UNSIGNED TEST BUILD.**

## Niet getest

* Echte apparaten — BLOCKED BY HARDWARE; fysieke Raspberry Pi; nodes op meerdere fysieke machines.
* Energy Manager Cloud op een echte hostingomgeving (domein, TLS-certificaat, SMTP, back-up/herstel,
  betaalprovider) en de volledige compose-stack (Caddy + PostgreSQL) als geheel.
* Opdrachten op afstand naar echte hardware.
