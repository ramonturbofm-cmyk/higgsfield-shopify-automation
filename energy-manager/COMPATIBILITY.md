# Compatibiliteit — Energy Manager 0.7.0

Per model en functie, met vier niveaus. Een hoger niveau geldt alleen als het echt is uitgevoerd.

| Niveau | Betekenis |
|---|---|
| **G** — geïmplementeerd | code volgens de officiële documentatie of open standaard; geen test |
| **M** — getest met nagebootste respons | geautomatiseerde test tegen een door ons geschreven nabootsing van de API (volgt de documentatie, maar is niet de software van de fabrikant) |
| **P** — getest met onafhankelijke protocolsimulator | het protocol zelf komt uit een onafhankelijke implementatie (bijv. de pymodbus-server met de officiële SunSpec-modeldefinities); de registerinhoud is van ons |
| **H** — bevestigd op echte hardware | met firmware, de geteste opdracht en de terugmelding |

**Op echte hardware bevestigd: niets.** Er is in deze versie geen enkel apparaat of account van u gebruikt; praktijktests
gebeuren alleen na uw gerichte toestemming. Hieronder staat per apparaat een korte praktijktest.

## Per model en functie

| Apparaat / route | Functie | Niveau | Bron | Opmerking |
|---|---|---|---|---|
| **HomeWizard P1** (HWE-P1), lokale API v1/v2 | netvermogen, afname/teruglevering, meterstanden | M | HomeWizard API-documentatie | nagebootste meter (`tests/fake_homewizard.py`) en virtuele P1 in de Testomgeving |
| | stroom, spanning en vermogen per fase | M | idem | ontbrekende fasewaarde → verbindingsbewaking rekent met de veilige grens, in de app zichtbaar |
| | tijdstempel/datakwaliteit, automatisch opnieuw verbinden | M | idem | |
| **Slimme meter via P1-kabel** (DSMR 4/5) | als hierboven | M | DSMR P1 Companion Standard | getest met opgebouwde telegrammen; niet met een echte kabel |
| **Zaptec Go / Go 2**, officiële Zaptec-API (cloud) | inloggen, installatie en laadpaal kiezen | M | docs.zaptec.com (Authentication), Swagger v1 | eigen simulator volgens de Swagger (`ems/simulator/zaptec.py`) |
| | laadstatus, vermogen, sessie-energie lezen (obs. -2, 507–509, 513, 553, 708, 710, 911) | M | State Observation Reference, `api/constants` | |
| | begrensde laadstroom instellen (`availableCurrent`, hele installatie) + terugmelding | M | Dynamic load balancing; `InstallationExternalUpdateModel` | terugmelding = installatie-instelling in de Zaptec-cloud, effect = gemeten laadvermogen |
| | rechten- en modusfouten, 429, verlopen token, concurrerende regelaar, meerdere laadpalen | M | API Usage Guidelines, Rate Limiting, Roles and permissions | |
| **Zaptec Go / Go 2**, OCPP 1.6J Smart Charging | — | niet geïmplementeerd | Solar integration, OCPP 1.6J-pagina's | vraagt een OCPP-centrale server en OCPP-toestemming bij Zaptec; niet in 0.7.0 |
| **SunSpec-omvormers** (Fronius, SMA, SolarEdge, Kostal; Solis/GoodWe alleen als het model SunSpec aanbiedt) | identiteit (model 1), productie (101–103), typeplaatje (120) | P | SunSpec-modeldefinities | virtuele omvormer op een pymodbus-server |
| | één omvormer begrenzen (model 123 `WMaxLimPct`, terugvaltijd) | P | SunSpec model 123 | test "accepteert de limiet maar houdt zich er niet aan": instelling bevestigd, effect *niet gezien* |
| | netto-exportregeling van de hele woning | niet via SunSpec | — | exportbegrenzing van de fabrikant met eigen meter nodig |
| **Solis / GoodWe** fabrikantregisters | — | niet geïmplementeerd | — | geen openbare, door de fabrikant gepubliceerde registerkaart geverifieerd |
| **Shelly Gen2+** relais/stekker | aan/uit met minimale aan/uit-tijd, vermogen | M | Shelly Gen2 RPC-documentatie | virtuele Shelly in de Testomgeving |
| **SG Ready via 2 relais** (o.a. Itho Daalderop Amber, instelling M12.6) | bedrijfsverzoek stand 2/3 (1/4 alleen na vrijgave) | M | SG Ready-label (BWP); handleiding warmtepomp | relais valt zelf terug naar normaal (timer) |
| **PV-/SG-contact via 1 relais** (o.a. Haier HP150M8) | "zonne-overschot gebruiken" / normaal | M | handleiding boiler | geen temperatuur zonder aparte sensor |
| **Warmtepompboiler in de planning** (elk van de drie routes hierboven, of setpoint via Home Assistant) | opwarmmoment volgens prijs/zon, comfortgrens, minimale looptijd | M | — | gesimuleerde boiler met eigen thermostaat; zie tests/test_planning.py |
| **Elektrische boiler** via Shelly | planning + aan/uit; bij teruggeven van de regeling gaat het relais **aan** (eigen thermostaat) | M | — | |
| **Home Assistant-brug** | waarden lezen; schakelen, setpoint, laadstroom, keuzelijst | M | HA REST API | virtuele Home Assistant; schrijftest met wijziging, terugmelding en herstel |
| **Victron GX** | systeemwaarden lezen | M (community) | evcc-registers (MIT) | alleen uitlezen, niet geverifieerd |
| **Thuisbatterij** via Modbus-profiel | SOC lezen / vermogen instellen / automatisch | M | alleen het virtuele profiel van de Testomgeving | voor echte merken geen geverifieerd profiel; BMS blijft leidend |
| **Dyness AquaVolt** | — | niet geïmplementeerd | onderzocht | geen openbare lokale interface gevonden |
| **Weheat** | — | niet geïmplementeerd | Weheat-API (cloud, alleen lezen, client-ID voor derden) | uitlezen eventueel via Home Assistant |
| **Auto-API** (SOC) | — | niet geïmplementeerd | — | zonder auto-SOC plant het EMS met "gewenste energie per sessie"; de SOC staat als onbekend |

## Gedrag bij verbindingsverlies (per apparaat)

| Apparaat | Wat het apparaat zelf doet als Energy Manager wegvalt | Wat Energy Manager doet |
|---|---|---|
| Zaptec Go / Go 2 (cloud) | De laatst ingestelde `availableCurrent` blijft in de Zaptec-cloud gelden; zonder internet laadt de laadpaal met zijn offline-stroom. Zaptec's eigen beveiliging (maximale stroom van de installatie) blijft. | Geen nieuwe opdrachten; bij terugkomst alleen wat dan besloten wordt. Teruggeven = maximum van de installatie of de ingestelde terugvalstroom. |
| SunSpec-omvormer (model 123) | Valt na `WMaxLimPct_RvrtTms` (standaard 15 min) zelf terug naar onbegrensd. | Ververst de limiet zolang hij actief is. |
| SG Ready-relais (Shelly) | Contacten openen na de relais-timer (standaard 15 min) → stand 2, normaal bedrijf. | — |
| PV-contactrelais (Shelly) | Contact opent na de timer (standaard 60 min) → normaal. | — |
| Elektrische boiler op Shelly | Relais blijft in zijn laatste stand; bij teruggeven zet Energy Manager het relais aan. **Valt Energy Manager uit terwijl het relais uit staat, dan blijft het uit** — zet de Shelly-instelling "bij stroomuitval/geen verbinding: aan" of een eigen timer als extra zekerheid. | |
| Home Assistant-route | Afhankelijk van de HA-integratie en het apparaat; HA zelf onthoudt niets namens Energy Manager. | |
| HomeWizard P1 / DSMR | — (alleen meten) | Ontbrekende of verouderde fasewaarden: geen extra ruimte; zonder bewijsbare grens geen verhoging en lopende verbruikers terug. |
| Virtuele Modbus-apparaten (Testomgeving) | Eigen watchdog: terug naar eigen regeling na de ingestelde tijd. | |

In alle gevallen blijven de eigen beveiligingen van laadpaal, omvormer, batterij en warmtepomp onaangetast: Energy Manager
schrijft alleen gedocumenteerde instellingen en schakelt nooit de netvoeding van een compressor.

## Praktijktest per apparaat (zonder dat Energy Manager iets onomkeerbaars doet)

Voer deze tests alleen uit als u dat zelf wilt; ze werken met uw eigen account en apparaat.

| Apparaat | Test | Verwachte uitkomst | Herstel |
|---|---|---|---|
| HomeWizard P1 | Toevoegen via zoeken of IP, koppelen met de knop op de meter; zet een waterkoker aan. | Netvermogen stijgt ±2 kW binnen 5 s op de fase van de waterkoker; per fase stroom zichtbaar. | Apparaat verwijderen; de meter zelf verandert niets. |
| Zaptec Go / Go 2 | Wizard: inloggen, installatie en laadpaal kiezen, verbindingstest; schaduwmodus; schrijftest (zet de beschikbare stroom 1 stap lager of op uw maximum en daarna terug). | Test meldt "bevestigd door het apparaat"; in de Zaptec-app ziet u de beschikbare stroom kort wijzigen en terugkomen. Noteer firmware (staat in de test). | In de Zaptec-app/portal de beschikbare stroom terugzetten (of leeg = maximum). |
| SunSpec-omvormer | Toevoegen via SunSpec; schrijftest bij zon; daarna een limiet van 50 % via een handmatige opdracht van 5 min. | Productie zakt naar ≤ 50 % van het nominale vermogen; na 5 min (of de terugvaltijd) weer normaal. | Limiet vervalt vanzelf door de terugvaltijd; anders de omvormer herstarten. |
| SG Ready (Itho Amber) | Instelling M12.6 aan, twee relaiscontacten op SGA/SGB/COM (installateur); schrijftest. | Warmtepomp meldt stand 3 ("inschakelen aanbevolen") en daarna 2. | Relaiscontacten openen (Shelly-app); stand 2 = normaal. |
| PV-contact (Haier HP150M8) | PV-ingang activeren volgens de handleiding; contact via de Shelly; handmatige opdracht "boost" 30 min. | Boiler gaat (indien onder zijn hoogste setpoint) opwarmen; na 30 min of de timer weer normaal. | Contact openen. |
| Elektrische boiler (Shelly) | Handmatige opdracht uit 5 min, dan teruggeven van de regeling. | Vermogen 0 W, daarna relais aan en de boiler volgt zijn thermostaat. | Relais aan in de Shelly-app. |

## Catalogus

`python tools/catalog_status.py` maakt de tabel per catalogusregel (direct / via tussenstap / ontbreekt) uit de catalogus zelf.
Stand 0.7.0: **76 echte apparaatregels: 11 direct (waarvan 7 alleen uitlezen), 65 via een tussenstap, 0 zonder route**
(0.6.1: 63 van 73 zonder directe ondersteuning).
