# Bekende beperkingen — Energy Manager 0.7.0

Eerlijk overzicht van wat (nog) niet kan of niet bewezen is. Zie ook [AUDIT_REMEDIATION.md](AUDIT_REMEDIATION.md).

## Hardware

* **Niets is met echte hardware getest.** HomeWizard P1, DSMR P1, SunSpec, Shelly Gen2+, SG Ready-relais,
  de Modbus-profieldriver en de Home Assistant-brug zijn gebouwd volgens officiële documentatie/standaarden en
  getest tegen de virtuele apparaten van de Testomgeving (echte protocollen op 127.0.0.1) en nagebootste
  API's — niet tegen een fysiek apparaat.
* **Volledige regeling** van een echt apparaat kan alleen per functie die in de schrijftest door het apparaat zelf is
  bevestigd (wijziging én herstel teruggemeld), na uw bewuste bevestiging dat Energy Manager de aansturing overneemt.
  Andere functies blijven beperkt.
* **Zaptec**: alleen via de Zaptec-cloud (internet en Zaptec-account met rol eigenaar of service). De ingestelde stroom
  geldt voor de hele Zaptec-installatie. Verhogen hoogstens eens per 15 minuten (Zaptec-richtlijn); verlagen direct.
  De terugmelding is de installatie-instelling in de Zaptec-cloud, niet een register in de laadpaal. Geen Service Bus:
  het EMS vraagt de status hoogstens elke 30 s op. Getest tegen een eigen simulator van de API, niet tegen Zaptec zelf.
* **Merken zonder eigen koppeling** in deze versie: Solis en GoodWe (alleen via SunSpec als het model dat aanbiedt),
  Sungrow, SolaX, Huawei, NIBE S-serie, Daikin Altherma, Weheat (cloud-API alleen lezen, niet geïmplementeerd),
  Dyness AquaVolt (geen openbare interface), OCPP-laadpalen, Shelly Gen1. Alternatief: SunSpec, SG Ready/PV-contact
  of Home Assistant — zie COMPATIBILITY.md.
* **Niet geïmplementeerd**: OCPP 1.6J (ook niet voor Zaptec), auto-API's (auto-SOC), generieke WebSocket-driver,
  zoeken op andere nodes (alleen lokaal), Modbus RTU niet getest met echte seriële hardware.
* **Hetzelfde apparaat via een route zonder identiteit** (Home Assistant-entiteiten, handmatige Modbus-kaart) wordt
  niet automatisch herkend als dubbel; daarvoor blijft de bevestiging "niet ook rechtstreeks bestuurd" nodig.
* **Victron GX**: registers uit een community-bron (evcc, MIT); alleen uitlezen, niet geverifieerd.
* **Home Assistant-brug**: getest met een nagebootste API en de virtuele Home Assistant van de Testomgeving,
  niet met een echte Home Assistant. Een warmtepompmodus via Home Assistant (keuzelijst-opties) is alleen in
  Expert in te stellen.
* **Schakelbare apparaten** (relais, stekker) zonder boilerfunctie hebben geen automatische regelaar; inbedrijfstelling
  voorbij de schaduwmodus vraagt eerst een handmatige opdracht of een automatisering. Boilers zitten wél in de planning.
* **Elektrische boiler op een relais**: valt Energy Manager uit terwijl het relais uit staat, dan blijft het uit tot
  Energy Manager terug is (bij teruggeven van de regeling gaat het aan). Stel in de Shelly zelf een terugvalstand in.
* **Testomgeving**: gebruikt vaste poorten 15502–15599 op 127.0.0.1 (verschuifbaar met
  `EMS_LAB_PORT_OFFSET`); bezette poorten = dat virtuele apparaat ontbreekt (staat in het logboek).
* Raspberry Pi: getest als Docker-image voor arm64 **onder QEMU-emulatie** in CI, niet op een fysieke Pi.

## Regeling en optimizer

* **"Verwacht voordeel" kan licht negatief zijn.** De vergelijking "zonder EMS" waardeert de lading die
  aan het eind van de planningshorizon in de batterij zit niet hetzelfde als de optimizer (die een
  eindwaarde gebruikt). Het getal komt wel uit de optimizer, maar is een indicatie, geen garantie.
* Geen automatische controller-failover (bewust: veiligheid boven snelle overname).
* **Warm water**: het tapprofiel is een schatting (ochtend/avond uit "warmwatergebruik per dag"); zonder
  temperatuursensor gaat de planning uit van het eigen setpoint van de boiler. Legionella- en vorstprogramma's doet de
  boiler zelf; Energy Manager blokkeert ze niet (geen SG-stand 1, nooit de voeding schakelen).
* **Verbindingsbewaking met alleen het netto totaal** rekent alles op één fase: veilig, maar de laadpaal krijgt dan
  veel minder stroom dan met fasewaarden (bijv. 7 A in plaats van 15 A). Een meter met fasewaarden geeft meer ruimte.
* Na een nieuwe planning of een configuratiewijziging valt de regeling tot het eerste geplande kwartier terug op
  zelfconsumptie (zo staat het ook in de uitleg).
* Warmtepomp (ruimteverwarming): geen ontdooimodel. De gevraagde modus volgt uit de planning (gepland
  t.o.v. eigen regeling) en is een **verzoek**; de uitleg toont planning en meting apart. SG Ready regelt geen
  vermogen.
* V2H/V2G niet geïmplementeerd.
* Uitvoeringsbevestiging ("bevestigd door apparaat") werkt alleen als het apparaat de relevante waarde
  terugmeldt; anders "verzonden (geen terugmelding)".

## Tarieven en financiën

* Energiebelasting NL 2026: eerste schijf € 0,09161 (Belastingdienst). De hogere schijven komen uit een
  gepubliceerd overzicht en zijn gemarkeerd als "nog controleren"; boven 10 miljoen kWh: handmatig invoeren.
* Schijven worden geteld vanaf het begin van de gekozen periode (verbruik eerder in het jaar is onbekend).
* De afrekening is een **schatting**, geen leveranciersfactuur; de saldeermethode hangt af van het contract
  en moet door de gebruiker worden gekozen als "auto" niet klopt.
* Salderen 2026 vs. 2027 is een ceteris-paribus-vergelijking (zelfde gedrag in beide scenario's).
* Financiële baselines nemen warmtepomp- en EV-verbruik zoals gemeten; besparing door verschuiven in de
  tijd wordt niet apart toegekend (voorzichtig).

## Platformen en nodes

* Windows: het EMS start bij aanmelden van de gebruiker (geen Windows-service vóór aanmelden); de pc moet
  aan blijven en mag niet slapen (de app waarschuwt).
* De Windows-installer is **niet ondertekend** (UNSIGNED TEST BUILD): SmartScreen waarschuwt.
* Nodes zijn getest in één proces (gateway en controller via HTTP), niet op meerdere fysieke machines;
  geen test op een verliesgevend netwerk (lossy LAN).
* Klokken van nodes moeten gelijk lopen (NTP): bij meer dan 10 s verschil worden geen opdrachten verstuurd.
* Eén site per installatie (geen multi-site).
* mDNS kan door gast-wifi/VLAN/firewall geblokkeerd worden; koppelen met adres + code werkt altijd.

## Beveiliging

* De server spreekt HTTP. Gebruik op het LAN, nooit open naar internet; voor toegang van buiten een VPN, en
  voor HTTPS een reverse proxy (zie INSTALL_LINUX.md). Cookies krijgen `Secure` zodra de server via HTTPS
  (of `X-Forwarded-Proto: https`) wordt benaderd.
* Ingetrokken sessies (uitloggen) worden in het geheugen bijgehouden; na een herstart van de server
  verlopen oude sessies alleen nog op hun vervaltijd (max. 8 uur).

## Prijzen en prognoses (0.5.0)

* De EnergyZero-documentatie en -API zijn niet bereikbaar vanuit de ontwikkelomgeving; het officiële
  endpoint en het antwoordformaat worden in CI tegen de live dienst gecontroleerd (schema + dekking van
  vandaag). EnergyZero publiceert geen dataversie; ENTSO-E wel (`revisionNumber`).
* Prijsprognoses zijn statistisch (zelfde kwartier/weekdag in het verleden) en houden geen rekening met
  weer, wind of feestdagen. De betrouwbaarheid is een heuristiek (spreiding en afstand), geen kalibratie.
  Standaard plant de optimizer niet op prognoses met betrouwbaarheid < 0,5 en laadt hij op prognoses nooit
  uit het net.
* Status STALE gaat uit van "bron faalt > 26 uur"; een herziening van al gepubliceerde prijzen door de bron
  wordt alleen opgepikt bij een volgende geslaagde synchronisatie.
* "Eigen API" ondersteunt alleen JSON met een lijst van {begintijd, prijs}; geen paginering of OAuth.

## Energy Manager Cloud (0.5.0)

* **Niet productierijp verklaard.** Code, tests (SQLite + PostgreSQL 16) en Docker-image zijn gecontroleerd;
  hosting, DNS, e-mail (SMTP), back-ups, monitoring, betalingen, juridische documenten en een
  end-to-endtest op een echte omgeving zijn nog niet gedaan (zie `cloud/DEPLOYMENT.md`).
* Geen betaalprovider gekoppeld: verlengen gaat handmatig door platformbeheer; geen online checkout.
* Rate limiting is per proces; voor meerdere API-instanties is een gedeelde opslag (bijv. Redis) nodig.
* MFA alleen via TOTP-app (geen WebAuthn/passkeys, geen herstelcodes); verlies van het toestel vereist
  herstel via support.
* Het QR-codebeeld voor MFA ontbreekt (sleutel en otpauth-URI worden als tekst getoond).
* E-mailadres wijzigen kan nog niet in de portal.
* Geen SSO/OIDC voor zakelijke klanten.
* Opdrachten op afstand zijn alleen getest met het gesimuleerde huis (Demo Mode), niet met echte hardware.
* Synchronisatie van historie is beperkt tot actuele kernwaarden (met toestemming); geen volledige historie.
* De centrale prijsdienst is alleen ontworpen, niet gebouwd.
* De cloud-Docker-compose (Caddy + PostgreSQL) is niet als geheel lokaal gestart (Docker Hub-limiet in de
  ontwikkelomgeving); het API-image is gebouwd en tegen PostgreSQL 16 gestart, en CI bouwt en start het.

## Interface

* Niveaus Eenvoudig/Uitgebreid/Expert werken app-breed (menu, wizard, apparaat-, node-pagina), maar niet
  iedere tekst op ieder scherm is per niveau herschreven.
* Geen volledige WCAG-contrastaudit uitgevoerd.
* Automatische apparaatdetectie alleen voor HomeWizard (mDNS); andere merken kiest u in de wizard.
