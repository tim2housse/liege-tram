# Driving the Liège CAF Urbos (T1) — operating practice

Legend: **[V]** verified for Liège (URL), **[R]** reported/quoted from press (single source), **[G]** generic modern-tram practice (CAF Urbos 3 / European street tram), not confirmed for Liège. Liège's own *Règlement général d'exploitation* (RGE) is not public; TEC training material is not public. Treat every [G] item as a sensible default to implement, not a fact.

## 1. Who drives and how they are trained

- "Conducteurs mixtes bus/tram": ≈ 86 drivers at launch, ~ 75 % of their time on the tram, 25 % on buses; 160 drivers recruited for the network [V https://www.rtbf.be/article/le-tec-recrute-160-chauffeurs-de-tram-et-de-bus-a-liege-11179416 ; https://mobilithib.substack.com/p/le-nouveau-tram-de-liege-inaugure].
- Training: TEC trains its own staff; tram-specific module = operating principles of a tram, safety rules, **railway-type signalling**, driving techniques, behaviour in unexpected situations; **21 days of practice in pairs** with an instructor; formateurs from Nantes, Luxembourg and Brussels helped; first licences (habilitations) passed 26 Feb 2025; 120 candidates, 8 per exam day on two trams [V https://coulisses.letec.be/les-premieres-formations-des-futurs-conducteurs-de-tram/ via search summary; https://www.qu4tre.be/infos/mobilite/tram-les-premiers-conducteurs-ont-reussi-leur-examen-les-voila-habilites/2007935 ].
- Quote from a trainee: tram **braking distance is "beaucoup plus longue" than a bus**; tram signalling "n'est pas dans le code de la route" [V RTBF https://www.rtbf.be/article/tram-de-liege-la-formation-des-futurs-conducteurs-a-debute-11390401].
- Trainer rule: **always give a gong stroke at stations so waiting passengers look up**, since many wear earphones/phones [V same article].

## 2. Start-up sequence (cab activation) — [G]

1. Walk-around from the depot (CDMR, Bressoux): glance at wheels, couplings of articulations, lights, pantograph, sanders.
2. Enter cab, insert and turn the **driver's key** (cab activation); the other cab becomes inactive/locked.
3. Switch on battery/low-voltage (control supply); main screen boots (≈ 20–40 s) and runs self-test; check the displays: no fault, brakes released-ready, doors closed, air-conditioning.
4. **Raise pantograph** (button) — on the depot yard under wire. Line contactor closes, high voltage OK (750 V DC shown on the TFT).
5. **Log in** on the on-board system: line/destination/duty number (T1 + terminus; the LED windscreen display then reads `T1 Standard` / `T1 Coronmeuse` / `T1 Liège Expo`). Radio check with the control centre (the CDMR has a central command post for both tram and bus [V https://en.wikipedia.org/wiki/Trams_in_Li%C3%A8ge]).
6. Brake test: apply service brake, release parking brake; sander/track-brake function test; test bell/gong and horn; headlight/indicator test; dead-man test (release the controller → emergency brake) [G].
7. Select direction (forward) on the console, **raise service brake**, doors closed lamp = green, then **traction request** with the master controller.
8. Departure from the depot into the line at ≤ 15 km/h on points and curves.

Shutdown at the terminus (or depot): set parking brake, lower pantograph (or leave up at terminus), take key; on battery sections the vehicle must keep the pantograph down and the traction from battery (state of charge shown on TFT) [G; battery detail V: https://railwaygazette.com/light-rail-and-tram/early-morning-launch-for-liege-tram-services/68717.article ].

## 3. Master controller and vigilance

- **Controller**: single combined traction/brake lever in the right-hand armrest console (generic Urbos 3; see vehicle.md §5). Centre = coast; forward = traction (stepless 0–100 %); back = service brake (stepless), end position = emergency brake + sanders. Controls requested as **acceleration demand** with jerk limit ≈ 1.2 m/s3 [G; spec.ts value]. Also parking brake switch (spring brake) and a **red mushroom emergency stop** button on the right console [P Luxtram cab photo].
- **Dead-man (homme mort / veille automatique)**: a hand-pressure or push-button vigilance function: in Liège reported "le chauffeur doit actionner le bouton « homme mort » toutes les 30 secondes" [R https://www.dhnet.be/regions/liege/liege-un-tram-100-accessible-aux-pmr-5d9a1c5fd8ad5841fc5176c3 ]. Implement: if no driver action (controller move or vigilance button) for 30 s → visual+audible alarm for ~ 3–5 s → then automatic emergency brake [G for the alarm delays].
- **Speed supervision**: on-board speed limiter by vehicle (max 70 km/h design) and a configurable speed limit per line section; overspeed alarm [G]. No ATP/ATC is documented for Liège; signals are lineside tram signals ("signalisation tramway") [V RTBF].
- **Emergency stop**: any serious hazard → full emergency brake (≈ 2.8 m/s² [G]) + horn/gong + sanders; stopping distance at 2.8 m/s² plus 0.5 s reaction: 30 km/h ≈ 12 + 4 = 17 m; 50 km/h ≈ 35 + 7 = 41 m; service braking at 1.2 m/s² from 50 km/h ≈ 80 m [computed, G].

## 4. Speed rules

Official table not published. Use:
| Zone | Speed | Evidence |
|---|---|---|
| Shared urban zone, pedestrian-priority squares and streets (Place de l'Opéra, Place Saint-Lambert, Place du Marché, Féronstrée) | ≤ 15 km/h (walking-pace margin) | OSM `maxspeed=15` [OSM]; DH 2019 "30 km/h en zone urbaine partagée" is the upper bound [R] |
| Boulevards in own reserve with signalised crossings (Rue Paradis, Avenue Blonden: 25–30; Avroy/Sauvenière 30–50) | 25–50 km/h | OSM tags 25/30 (battery section) and 40–50 on Quai Saint-Léonard & Bressoux branch [OSM] |
| Platforms (passing a stop without stopping) | ≤ 15–20 km/h [G] | |
| Points, crossovers, depot | 10–15 km/h [G] | |
| Pantograph raise/lower | stop or ≤ 10 km/h [G] | |
| Commercial average | 19–20 km/h | [V https://en.wikipedia.org/wiki/Trams_in_Li%C3%A8ge] |
- Early operation: "some trams cannot yet reach 50 km/h"; service run in degraded mode first weeks because of traffic, vehicles on tracks, pedestrians and signals [V https://mobilithib.substack.com/p/le-nouveau-tram-de-liege-inaugure ; l'Avenir 2025-04-23].

## 5. Using the gong (bell) and horn

TEC/Tram en Commun video (S7 E23) and Qu4tre: the gong is mandated by the RGE. Use it **[V]**:
- entering and leaving stations (every stop: to alert waiting passengers);
- on curves (especially sensitive curves, hidden zones such as Féronstrée and rue Léopold);
- when two trams cross or one can hide another;
- at street and pedestrian crossings;
- when anyone or any vehicle is on the track, until clear; if the track is not clear **stop first, then gong before moving off**;
- every time the tram starts moving again;
- approaching pedestrians walking in the same direction (to confirm they heard).
Counts: ≈ **80–90 gong strokes on one round trip**, ~ 20 % because people stand too close to the rails [R https://tramtravels.com/video/tram-en-commun-the-tram-gong-s7-e23]. Residents complained and a petition started in 2025. The **horn** (louder, long) is for imminent danger; also **headlights/flashing lights** [V same video]. Implementation hint: gong on a pedal/button, ≈ 1 stroke = 0.4 s ring; double stroke for danger [G].

## 6. Behaviour at signals, junctions and priority

- 79 signalised junctions on the line; the tram has **priority** in principle and signals are tram-actuated (priority requests) [V TEC fact sheet / l'Avenir]; but "priorité ne veut pas dire champ libre" — the **18 March 2026 collision** between the tram and bus line 31 at the Esplanade Simone Veil crossing next to Guillemins (prosecutors: tram had green) injured 28 people and derailed the tram [V https://www.lalibre.be/regions/liege/2026/03/19/collision-entre-un-tram-et-un-bus-a-liege-qui-etait-en-tort-les-premiers-elements-de-lenquete-M32OU7HZJJHW3C3KY4QW5RVPXI/ ].
- **Signal aspects** (see line.md §6): tram signal head with three LED symbol lenses plus a small white LED unit; amber diagonal bar seen. Belgian special-signal convention [I, verify]: horizontal bar = stop; steady amber circle = stop unless unsafe; flashing amber = proceed with caution; vertical bar/up-triangle = straight on; 45° bar = go in that direction. **Obey the tram signal, not the car light**; if the tram signal shows stop, hold at the stop line (≈ 3 m before the crossing) [G].
- At unsignalised zebras on the Sauvenière median etc. approach at ≤ 20 km/h, gong, be ready to stop [G].
- At points, check the **switch position indicator** and the signal; trailing through a switch ≤ 15 km/h [G].
- On battery sections (Général Leman → Blonden; Opéra → Place des Déportés; Pont Atlas) the pantograph is down; watch battery state; do not stop in a dead-spot if avoidable [V sections].

## 7. Stopping at a stop and door procedure

1. Approach at ≈ 15–20 km/h in the last 60 m, gong strokes at the platform start; target the stop mark **centred on the shelter; platform is 44–45 m long so the whole train stands alongside** (train 45.4 m).
2. Brake smoothly (service rate 0.8–1.0 m/s², jerk-limited) and stop with the front door row ≈ at the platform start; doors-enable lamp on the console turns on when speed < ~ 2 km/h.
3. Press door release (open) for the side of the platform. Belgium drives on the right and every stop has two side platforms (one per direction, OSM), so the northbound tram opens its **right-hand doors**, the southbound also right; at terminus turn-backs the other side is used for alighting only if the layout requires [G]. Passengers open the doors by touch button or the driver releases all [G].
4. Door open indicators on the cab TFT; chime sounds; level boarding (floor ≈ 0.35 m, gap ≤ 3 cm [V DH]).
5. Dwell time: **20–40 s** at normal stops, **45–60 s** at hubs (Guillemins, Saint-Lambert), up to **90 s** at match-day Standard; terminus layover 3–6 min (change cab, check train, passengers off, cab key switch) [G; no Liège data].
6. Closing: warning tone, close command, check the **side camera/monitors** (Liège Urbos have no conventional mirrors visible [P]), doors-closed lamp green, gong, then traction. Never close on a person/pram; the door sensors reopen automatically on obstruction (anti-trap) [G].
7. Accessibility: wheelchair and pram areas near doors; driver help may occasionally be needed; with a gap ≤ 3 cm no ramp is needed in principle [V DH 2019].

## 8. Typical run from Standard to Place Saint-Lambert (what the driver does)

The chainages below remain referenced to the Guillemins stop, as in the detailed segment reference. Standard is about 3 694 m south of Guillemins; the route passes Place Ferrer, Petit Bourgogne, Val Benoît and Général Leman before reaching the station.

| Chainage | Action |
|---|---|
| −3694 (Standard) | terminus with turn-back crossovers; stop, doors, layover, then depart under wire |
| −2976 Place Ferrer | stop; match-day diversions may make it a temporary terminus |
| −2467 Petit Bourgogne | stop; continue north toward Val Benoît |
| −1373 Val Benoît | stop; wired approach to Général Leman |
| −710 (Général Leman) | stop, doors, dwell ~ 40 s; depart on battery with pantograph down |
| 0 (Guillemins) | stop, doors, dwell ~ 40 s; gong, continue on battery; 25–30 km/h on Rue Paradis |
| 346 Petit Paradis | brake before ~ 394 curve; gong at stop |
| 394–520 | tight left bend → ≤ 20 km/h, gong before, watch for squeal (grease points start at 5 km/h) [V l'Avenir] |
| 650 | raise pantograph (wire starts) — do it **before** Blonden, on the straight |
| 718 Blonden | stop, doors |
| 790–1035 | open grass track, 40–50 km/h; crossing signals at 1035, 1290–1370 |
| 1358 Charlemagne | stop |
| 1368–1693 | long grass straight, up to 50 km/h; brake for Pont d'Avroy junction |
| 1807 Pont d'Avroy | big signalised crossroads; stop |
| 2161 Sauvenière | stop; then long left-hand curve ≤ 30 km/h (guidance) |
| 2298–2652 | zebras on the median: gong, 20 km/h |
| 2643 Opéra | stop; **wire ends** → lower pantograph just before platform end (or auto), battery mode |
| 2652–2926 | pedestrian zone 15 km/h, gong; Place Saint-Lambert stop |

## 9. Common incidents (real and likely) — use as simulation events

- **Pedestrians/cyclists on or too close to the track**; headphone distraction; people crossing the tracks at the stops (TEC 2026 campaign "gaufre écrasée") [V todayinliege.be]. ≈ 20 % of gong strokes are for people too near the rails [R].
- **Cars parked on rails / blocking the track** — frequent; tram stops, gong, call control; Liège banned parking on rails with towing [V https://www.rtbf.be/article/a-liege-fini-de-se-garer-sur-les-rails-du-tram-11413814].
- **Red-light running by buses/cars** — e.g. 18 Mar 2026 collision at Guillemins [V La Libre].
- **Curve squeal / flange noise**; lubrication system regression (spring 2026) [V l'Avenir 2026-04-04].
- **Degraded timetable**: traffic jams, signals, unstable priority, low-speed zones.
- **Rain/leaves/frost**: low adhesion; sanders; longer braking; slippery setts at Place de l'Opéra [G].
- **Pantograph/catenary fault**, battery depletion on the wire-free sections (3 km total) [G].
- **Door faults, passenger alarm, medical emergency**, vandalism (seats are vandal-resistant fabric [V DH 2019]).
- **Strikes** (e.g. 29 Apr 2025 national strike) and **match days**: terminus shortened to Place Ferrer [V mobilithib].
- **Tram–tram follow distance**: peak headway ≈ 4'30"–5' → at 20 km/h ≈ 1.5–1.7 km spacing; keep ≥ 100 m at 30 km/h [G].

## 10. Simulator parameters (suggested defaults)

| Parameter | Value | Basis |
|---|---|---|
| Dead-man interval | 30 s (alarm 3 s then emergency brake) | [R]/[G] |
| Door-release speed | < 2 km/h | [G] |
| Max speed in pedestrian zone | 15 km/h; zebra 20 km/h | [OSM]/[G] |
| Platform entry | ≤ 20 km/h | [G] |
| Normal service decel | 1.0–1.3 m/s²; emergency 2.8 m/s² | spec.ts [G] |
| Gong | on stop approach, start, curves, crossings, pedestrians; ~ 85 per round trip | [R] |
| Dwell | 25 s base + 1 s per ~ 3 boardings, capped | [G] |
| Pantograph switch points | down at ≈ 2650 m (Opéra), up at ≈ 650 m (before Blonden) | [OSM] |

## 11. Gaps
Official speed limits; the RGE text; Liège cab layout and button functions; door-chime and announcement audio; signal aspect colours; time of pantograph transitions; actual dwell-time data.
