# Ondersteunde apparaten — Energy Manager 0.7.0

Eerlijk overzicht. **Geen enkel apparaat is door ons op echte hardware getest.** Per model en functie staat het
testniveau in [COMPATIBILITY.md](COMPATIBILITY.md). Volledige regeling kan per functie die in de schrijftest door het
apparaat zelf is bevestigd, na uw bewuste bevestiging; andere functies blijven beperkt.

## Kan uitlezen en (na inbedrijfstelling) bedienen

| Apparaat | Wat | Nodig |
|---|---|---|
| **Zaptec Go / Go 2** via de officiële Zaptec-API | laadstatus, vermogen, sessie-energie; begrensde laadstroom voor de hele Zaptec-installatie met terugmelding | internet; Zaptec-account met rol eigenaar of service; installatie in "Default Charging". Geen Home Assistant, gateway of abonnement |
| Warmtepomp met **SG Ready**-ingang (bijv. Itho Daalderop Amber, instelling M12.6) + Shelly Gen2+ met 2 relais | bedrijfsverzoek normaal / aanbevolen aan (optioneel blokkeren / geforceerd) | installateur voor de bedrading; geen vermogensregeling |
| **Warmtepompboiler met PV-/SG-ingang** (bijv. Haier HP150M8) + Shelly Gen2+ met 1 relais | "zonne-overschot gebruiken" / normaal, in de prijs-/zonplanning | ingang activeren volgens de handleiding; geen temperatuur zonder aparte sensor |
| **Elektrische boiler** op een Shelly Gen2+ | aan/uit in de prijs-/zonplanning | relais dat de belasting aankan |
| **Shelly Gen2+** relais / stekker | aan/uit + vermogen | minimale aan-/uittijd instelbaar |
| **SunSpec-omvormer** met model 123 (bijv. Fronius, SMA, Kostal; Solis/GoodWe alleen als het model SunSpec aanbiedt) | PV-vermogen; begrenzing van deze ene omvormer met terugvaltijd | netto-exportregeling van de woning loopt via de fabrikant |
| **Home Assistant**-entiteiten | wat uw Home Assistant aanbiedt (schakelen, setpoint, laadstroom, keuzelijst) | bevestiging dat het apparaat niet ook rechtstreeks wordt bestuurd |

## Alleen uitlezen

| Apparaat | Wat |
|---|---|
| HomeWizard P1 Meter | netvermogen, fasen, meterstanden (API v1 en v2) — primaire netmeter |
| Slimme meter via P1-kabel (DSMR 4/5) | idem |
| SunSpec-omvormers en -meters | vermogen, energie, fasen |
| Victron GX | net, PV, batterij, SOC (community-registers, niet geverifieerd) |
| Willekeurig Modbus/HTTP/MQTT-apparaat (Expert) | wat u zelf uit de handleiding opgeeft |

## Nog niet ondersteund (met alternatief)

| Merk | Alternatief |
|---|---|
| Solis, GoodWe (fabrikantregisters), Sungrow, SolaX, Huawei | SunSpec als het model dat aanbiedt, anders Home Assistant |
| NIBE S-serie, Daikin Altherma | SG Ready via relais of Home Assistant |
| Weheat | uitlezen via Home Assistant (officiële API is cloud en alleen lezen) |
| Dyness AquaVolt | geen openbare interface gevonden |
| OCPP-laadpalen, Zaptec via OCPP | Home Assistant; Zaptec via de Zaptec-API |
| Auto-API's (SOC van de auto) | planning met "gewenste energie per sessie" |
| Shelly Gen1 | — |

## Alleen in de Testomgeving (virtueel)

SunSpec-omvormer, thuisbatterij, warmtepomp, laadpaal, P1-meter, SG Ready-relais, boilerrelais en een virtuele
Zaptec-cloud — volledig bedienbaar, maar **alleen** als virtueel apparaat op deze computer.

## Extra hardware nodig

* SG Ready: Shelly Gen2+ met twee potentiaalvrije contacten (bijv. Plus 2PM / Pro 2), aansluiting door een installateur.
* PV-contact van een boiler: Shelly Gen2+ met één potentiaalvrij contact.
* Fasebewaking met volle laadstroom: een meter met fasewaarden (HomeWizard P1 of P1-kabel); met alleen een totaal
  rekent het EMS veilig met alles op één fase.
* DSMR: een P1-kabel (USB) of HomeWizard P1 Meter.
* Modbus RTU-apparaten: een USB-RS485-adapter of een Modbus-gateway (RS485 → netwerk).
* Watertemperatuur van een boiler zonder eigen koppeling: een aparte temperatuursensor.
