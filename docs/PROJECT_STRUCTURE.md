# Structure et fonctionnement du projet

Ce document explique comment lire, démarrer et modifier le simulateur. Il décrit le code tel qu'il existe aujourd'hui. Les conventions plus strictes de construction sont dans [ARCHITECTURE.md](./ARCHITECTURE.md).

## Vue d'ensemble

Le projet est un simulateur navigateur de la ligne T1 du tram de Liège. Il utilise :

- TypeScript strict, avec des modules `.ts` importés explicitement ;
- Vite pour le serveur de développement et les builds statiques ;
- three.js/WebGL2 pour le rendu ;
- Web Audio pour les sons procéduraux ;
- Vitest pour les tests ;
- des données JSON/binaires pré-générées pour la ville.

Le scénario principal est une conduite entre **Général Leman** et **Place Saint-Lambert**, via la **Gare des Guillemins**, avec retour dans les deux sens. Les modules sont structurés pour gérer plusieurs voies, plusieurs tramways, des arrêts, des signaux, la météo, les piétons et la circulation.

Le principe directeur est une séparation nette :

```text
Données ouvertes
    |
    v
Pipeline hors ligne --> public/data/*.json/*.bin
                            |
                            v
src/world/* : chargement et modèles de données
                            |
                            v
src/core/* : simulation déterministe, sans navigateur ni three.js
                            |
              +-------------+-------------+
              v             v             v
src/render/* : 3D   src/audio/* : sons   src/ui/* : HUD/menu
              \             |             /
               \            v            /
              src/app/game.ts : boucle et composition
```

## Arborescence utile

```text
src/
  landing/       Page d'accueil et chargement à la demande du simulateur
  app/           Amorçage, boucle de jeu, caméra, qualité, captures, réglages
  core/          Moteur pur: tram, ligne, signaux, environnement, trafic, piétons
  world/         Contrats, chargement et échantillonnage du monde
  render/        Représentation three.js du tram, du ciel et des parties de ville
  input/         Clavier, manette, mélange des commandes
  audio/         Audio Web, synthèse, bus sonores et sons spatialisés
  ui/            HUD DOM, menus, aides et notifications
  brand/         Styles visuels de la marque

tools/
  pipeline/      Génération hors ligne des données OSM, LiDAR, voies et terrain
  bake-ground/   Préparation des géométries/tiles du sol
  bake-people/   Préparation des avatars animés des piétons
  audio-gen/     Génération et vérification des ressources audio

public/
  data/          Monde, ligne, relief, surfaces et façades pré-générés
  assets/        Sons, avatars, licences et textures nécessaires au runtime
  landing/       Images de la page d'accueil

dev/
  *.html/.ts     Pages bac à sable pour tester isolément les modules

docs/
  ARCHITECTURE.md        Règles d'architecture et contrats
  reference/             Fiches de véhicule, ligne et segment réel
  PROJECT_STRUCTURE.md   Ce guide

index.html
vite.config.ts
package.json
```

## Point d'entrée et démarrage

### 1. Page d'accueil

`index.html` charge [src/landing/main.ts](../src/landing/main.ts).

- Sans paramètre d'URL, une landing page est affichée.
- Le clic sur **Démarrer** importe dynamiquement [src/app/main.ts](../src/app/main.ts). Cette séparation permet de ne pas charger three.js ni les données du monde avant l'intention de démarrer.
- Toute URL contenant des paramètres (`?play=1`, `?cam=cab`, etc.) bypass la landing page et démarre directement.
- Quitter depuis le menu revient à `index.html` sans paramètres.

Les paramètres sont centralisés dans [src/app/settings.ts](../src/app/settings.ts) : qualité, mode, heure, jour, météo, horloge accélérée, caméra, arrêt de départ, effets, coupe-son.

### 2. Amorçage

[src/app/main.ts](../src/app/main.ts) appelle `boot()`, puis [src/app/game.ts](../src/app/game.ts) construit le jeu.

L'ordre d'initialisation est important :

1. mesurer le GPU et choisir/charger un niveau de qualité ;
2. créer le rendu WebGL2 ;
3. charger `world.json`, le relief binaire et les cartes de surfaces ;
4. créer l'environnement, la simulation, les voies et la vie urbaine ;
5. créer le ciel, le tram du joueur et les modèles des autres tramways ;
6. construire toutes les parties du monde ;
7. créer l'audio, les entrées, le HUD et les menus ;
8. préparer les effets post-processing et la caméra ;
9. afficher le menu titre, puis démarrer la boucle d'animation.

En cas d'erreur au démarrage, une page d'erreur explique notamment les problèmes WebGL2. Chaque sous-système du monde peut échouer indépendamment sans empêcher le reste de tourner.

## Contrats et coordonnées

Les trois contrats centraux sont :

- [src/core/contracts.ts](../src/core/contracts.ts) : entrées conducteurs, état du tram, météo, événements et qualité ;
- [src/world/schema.ts](../src/world/schema.ts) : forme des données du monde ;
- [src/render/world/types.ts](../src/render/world/types.ts) : contexte et contrat des parties 3D.

Tous les espaces internes utilisent des unités SI et un repère commun :

- mètres ;
- `+X` vers l'est ;
- `+Y` vers le haut ;
- `+Z` vers le sud, donc le nord est `-Z` ;
- vitesse en m/s, affichée en km/h dans l'interface ;
- `yaw = 0` regarde vers `-Z`, positif tourne vers la gauche vu du dessus.

Les données de conduite sont donc indépendantes de three.js : elles peuvent être testées, rejouées ou consommées par un autre client.

## Données du monde

### Génération hors ligne

`tools/pipeline/build.ts`, lancé par `npm run data`, convertit les données ouvertes en fichiers runtime :

- `public/data/world.json` : voies, arrêts, bâtiments, routes, zones, arbres, mobilier, franchissements et points remarquables ;
- `public/data/terrain.bin` : grille flottante des hauteurs ;
- `public/data/line.json` : données liées à la ligne ;
- `public/data/ground.json`/`ground.bin` : découpage et géométrie prébake du sol ;
- `public/data/surface.bin` : hauteurs exactes des surfaces finies, trottoirs et pavages.

La vue courante de l'architecture tient compte de ces données déjà générées : elles sont suffisantes pour exécuter le projet. La régénération réseau est optionnelle.

### Chargement

Le runtime charge les fichiers dans [src/app/game.ts](../src/app/game.ts) et peut aussi passer par [src/world/load.ts](../src/world/load.ts).

Le flux est :

```text
world.json
  -> WorldData
  -> application des façades depuis facades.json
terrain.bin
  -> Float32Array des hauteurs
ground/surface
  -> GroundModel / SurfaceMap
WorldData + relief
  -> Simulation
  -> Simulation des voies et arrêt
  -> Construction des WorldPart
```

L'élévation est une source unique partagée : les routes, bâtiments, arbres, véhicules, piétons, plateformes et mobiliers doivent passer par `ground.heightAt(x, z)`. Cela évite que deux parties indépendantes reconstruisent des hauteurs incompatibles.

## Le moteur central

### `Simulation`

[src/core/sim/simulation.ts](../src/core/sim/simulation.ts) est la racine du moteur. Elle possède :

- toutes les voies converties en `TrackPath` ;
- le tram joueur ;
- les tramways IA ;
- le service de ligne ;
- les signaux ;
- l'environnement injecté ;
- le bus d'événements ;
- les systèmes facultatifs, parmi lesquels la vie urbaine.

Elle tourne à une cadence fixe de **120 Hz**. `realDt` n'est jamais directement transmis au moteur physique : il est accumulé puis découpé en pas de `1/120 s`. Cela rend la physique plus stable et indépendante du nombre d'images affichées.

L'ordre de chaque pas est :

```text
1. environnement (environ 30 Hz)
2. conduite du tram joueur ou des drivers IA
3. mise à jour physique du/des tram(s)
4. détection des collisions
5. surveillance des blocages
6. signaux
7. service de ligne / arrêts
8. retournement des tramways IA
9. systèmes supplémentaires: trafic, piétons, etc.
```

La méthode `update(realDt, controls)` calcule plusieurs pas fixes si nécessaire et expose `alpha`, la fraction du pas restant. Le rendu peut donc interpoler les poses entre deux états physiques.

### Tramway

[src/core/tram/tram.ts](../src/core/tram/tram.ts) représente un CAF Urbos Liège. Ses données statiques sont dans [src/core/tram/spec.ts](../src/core/tram/spec.ts).

L'état dans [src/core/contracts.ts](../src/core/contracts.ts) contient notamment :

- position en longueur d'arc `s`, vitesse `v`, accélération `a`, à-coup `jerk` ;
- forces motrices et freinage ;
- courant, batterie, prise de ligne et pantographe ;
- portes, vigilance, éclairage, essuie-glaces, marche/arrêt des systèmes ;
- poses des modules et bogies ;
- nombre de passagers ;
- odomètre.

Les commandes sont centralisées dans `TramControlState` :

- traction/frein maître ;
- frein d'urgence ;
- veille d'homme ;
- inverseur ;
- pantographe ;
- sonnette, avertisseur, sable ;
- frein magnétique ;
- côtés des portes ;
- essuie-glaces ;
- projecteurs et feux.

Chaque pas découpe encore la durée en sous-pas de sécurité. La physique gère notamment :

- résistance au roulement, pente, courbes et aérodynamique ;
- adhérence liée à la météo ;
- traction électrique et batterie ;
- freinage de service, frein magnétique, frein de stationnement ;
- pantographe et détection des sections caténaires ;
- portes uniquement à l'arrêt ;
- vigilance conducteur ;
- articulation des modules ;
- forces latérales et balancement.

## Entrées utilisateur

[src/input/index.ts](../src/input/index.ts) crée un mélangeur unique à partir de plusieurs sources :

- clavier ;
- manette ;
- sources futures/externes, notamment pour XR ;
- mouvements de caméra et zoom de souris.

Chaque source remplit un `SourceFrame`. Le mélangeur produit une seule structure `TramControlState`, consommée par `Simulation`.

Les aides configurables sont dans [src/input/mixer.ts](../src/input/mixer.ts) : démarrage automatique, pantographe automatique, vigilance automatique, portes simplifiées. Elles n'interviennent pas directement dans le moteur physique : elles modifient simplement les commandes avant leur envoi.

En mode **conduite**, les commandes du joueur pilotent le tram. En mode **balade**, [src/core/autopilot/driver.ts](../src/core/autopilot/driver.ts) pilote automatiquement le tram joueur.

## Gestion du gameplay

### Service de ligne

[src/core/line/line-service.ts](../src/core/line/line-service.ts) suit un tram sur sa voie et transforme ses positions en une prestation de ligne.

Ses principaux états sont :

- `running` : roulement ;
- `approaching` : approche d'un arrêt ;
- `atStation` : au quai ;
- `finished` : parcours terminé.

À l'approche d'un arrêt, le service :

- annonce la prochaine station ;
- calcule la distance et la vitesse limite ;
- surveille le placement au marquage d'arrêt ;
- émet les annonces ;
- vérifie l'éventuel excès de vitesse.

À quai, le jeu exige :

- l'arrêt à proximité du point prévu ;
- le déverrouillage des portes du côté du quai ;
- l'ouverture des portes ;
- un échange des passagers ;
- un temps d'ouverture minimal ;
- l'heure de départ prévue ;
- des portes fermées et verrouillées avant le départ.

La simulation des voyageurs est dans [src/core/line/passengers.ts](../src/core/line/passengers.ts). Les montées et descentes varient selon l'heure, l'importance de l'arrêt, la charge du tram et une graine déterministe.

Le tableau de bord [src/ui/hud.ts](../src/ui/hud.ts) lit une vue préallocée de `LineService` : prochain arrêt, heures prévues, retard, distance, portes, échange restant, blocage au départ, limite de vitesse et aide d'arrêt.

### Horaires et score

Les horaires sont calculés dans [src/core/line/timetable.ts](../src/core/line/timetable.ts). La ligne conserve les écarts entre l'heure prévue et l'arrivée réelle.

Le score est publié sur le bus sous forme d'événements `score` et conserve des sous-totaux pour :

- ponctualité ;
- arrêts ;
- confort ;
- règles ;
- nombre d'arrêts servis/manqués ;
- excès de vitesse ;
- violations.

Les pénalités peuvent venir de l'arrêt trop court ou trop loin, des portes du mauvais côté, d'une porte hors quai, d'un excès de vitesse, d'un freinage d'urgence ou d'un manque de vigilance.

### Autopilote

L'autopilote n'est pas une simulation distincte : il produit des `TramControlState` et remet ces commandes au même moteur de tram.

Il gère :

- démarrage et inverseur ;
- fermeture/levée du pantographe selon la caténaire ;
- courbes de freinage vers les limitations ;
- arrêt progressif sur les quais ;
- ouverture des portes au côté demandé ;
- signaux et obstacles ;
- passerelles piétonnes ;
- horaires et échange des passagers ;
- freinage d'urgence borné si nécessaire.

En mode balade, le tram joueur utilise cet autopilote. En conduite normale, le joueur conserve le contrôle. Les tramways IA utilisent toujours l'autopilote.

### Signaux

[src/core/signals/signal-system.ts](../src/core/signals/signal-system.ts) gère les croisements et les carrefours.

Il fournit pour chaque franchissement :

- l'aspect du feu vu par chaque voie ;
- l'occupation du carrefour ;
- l'heure estimée d'arrivée du tram ;
- les prochains signaux devant un tram ;
- les passages à danger.

Les feux routiers, piétons et tramways sont associés en jonctions lorsque des croisements sont proches. Un tram passant sans respecter un arrêt rouge produit un événement `signalPassedAtDanger`.

## L'environnement

[src/core/env/Environment.ts](../src/core/env/Environment.ts) calcule :

- heure civile ou solaire ;
- position du soleil et de la lune ;
- phase lunaire ;
- couverture nuageuse ;
- pluie, neige, brouillard ;
- éclairage naturel ;
- éclairage public ;
- fenêtres éclairées ;
- humidité du sol ;
- adhérence des rails ;
- vent et éclairs.

L'heure et la météo peuvent changer instantanément, transiter progressivement ou évoluer automatiquement. Les changements de pluie affectent l'humidité avec une montée/descente lente, pas seulement une texture immédiatement activée.

Ces valeurs sont lues par le tram, le ciel, les matériaux, l'audio, les feux de rue et la vie urbaine.

## La vie urbaine

[src/core/life/index.ts](../src/core/life/index.ts) est un système enregistré auprès de `Simulation`. Il compose :

- le réseau routier ;
- le réseau piéton ;
- les véhicules ;
- les voitures garées ;
- les piétons ;
- les interactions avec les tramways ;
- les incidents provoqués devant le tram ;
- les échanges aux quais.

Les agents sont mis à jour à 20 Hz environ autour d'un disque centré sur le tram joueur. Leur état est stocké dans des tableaux typés, puis rendu avec interpolation entre deux ticks.

Le rendu correspondant est [src/render/world/life/](../src/render/world/life/). Les véhicules, piétons et tramways IA sont instanciés ou regroupés afin d'éviter des objets Three.js individuels coûteux.

Les piétons peuvent attendre, marcher, courir, traverser, former des groupes et réagir à la présence du tram. La circulation considère les trams comme des obstacles, tandis que les signaux et les passagers peuvent modifier le comportement.

## Rendu 3D

### Tram

[src/render/tram/](../src/render/tram/) construit le modèle visible du tram. Il lit `TramState` et les commandes mais ne décide jamais de la trajectoire ou de la physique.

Le modèle met à jour :

- le mouvement des modules et bogies ;
- les portes ;
- pantographe ;
- essuie-glaces ;
- feux ;
- intérieur et cabine ;
- rétroviseurs ;
- pluie sur la caisse ;
- indicateurs de niveau de détail.

### Ciel, lumière et météo

[src/render/env/](../src/render/env/) transforme `EnvState` en ciel, exposition, ombres, brouillard, pluie/neige, éclairage humide et uniformes partagés.

[src/render/post/](../src/render/post/) contient la chaîne facultative MSAA/HDR, bloom et traitement selon le niveau de qualité. Sur les tiers économes, elle peut être désactivée.

### Parties du monde

[src/render/world/index.ts](../src/render/world/index.ts) découvre les dossiers `src/render/world/*` avec `import.meta.glob` et construit chacun de façon isolée.

Chaque partie doit fournir un dossier avec un `index.ts` exportant une fabrique `WorldPartFactory`.

| Partie | Responsabilité |
|---|---|
| `track` | rails, ballast/pavage, aiguillages, caténaires, signaux |
| `ground` | relief, routes, trottoirs, places, pavages, ponts, eau |
| `buildings` | bâtiments ordinaires, façades, toits |
| `vegetation` | arbres, végétation, feuillages |
| `furniture` | mobilier hors stations, lampadaires |
| `stations` | quais, abris, bornes, signalétique |
| `landmarks` | monuments et bâtiments regroupés |
| `life` | tramways IA, véhicules et piétons |
| `massing` | blocs gris uniquement pour les sandboxes |

Une partie échouée est désactivée indépendamment des autres. Une exception dans `update()` désactive la partie concernée; le reste du jeu continue.

Les parties sont construites une fois puis leur méthode `update(frame)` est appelée à chaque image. Elle doit éviter les allocations et les travaux lourds.

## Boucle principale

Dans [src/app/game.ts](../src/app/game.ts), une frame suit grosso modo ce chemin :

```text
lecture clavier/manette
  -> TramControlState
  -> mise à jour du service Simulation
  -> état physique du tram
  -> interpolation des positions
  -> caméra
  -> mise à jour du ciel/ombres
  -> mise à jour des parties du monde
  -> rendu des tramways/ville
  -> mise à jour audio
  -> mise à jour du HUD
  -> affichage Three.js
```

Le cœur logique est concentré dans `stepGame(dt)`. Une future interface XR pourrait réutiliser cette fonction tandis qu'un présentateur séparé prendrait la caméra, les rétroviseurs et le rendu de présentation.

À chaque image réelle :

1. les entrées sont lues ;
2. `Simulation.update()` exécute autant de pas fixes que nécessaire ;
3. la pose du tram est obtenue par interpolation avec `sim.alpha` ;
4. la caméra est mise à jour ;
5. le ciel, les ombres et les nuages sont calculés ;
6. les parties du monde mettent à jour leurs détails visibles ;
7. l'audio reçoit l'état courant ;
8. le HUD reçoit les horaires, vitesse, portes et score ;
9. l'image est rendue directement ou par la chaîne post.

La simulation s'arrête en pause/titre, mais les transitions météo peuvent continuer selon l'implémentation du mode courant.

## Audio

[src/audio/index.ts](../src/audio/index.ts) crée le moteur audio. Le reste du dossier contient :

- des graphes Web Audio ;
- des buses ;
- des sons en synthèse ;
- des modules pour moteur, roulement, freins, caténaire, portes, cabine ;
- des événements sonores ;
- la spatialisation ;
- des sons environnementaux.

L'audio reçoit une structure `AudioFrame` contenant :

- état du tram ;
- commandes actuelles ;
- environnement ;
- position/orientation du spectateur ;
- surface sous le tram ;
- courbure ;
- opacité/verdure du paysage.

Les événements de type `bell`, `horn`, `doorChime`, `overspeed`, `thunder`, etc. sont emités par le cœur et convertis en actions audio. [src/app/soundscape.ts](../src/app/soundscape.ts) relie les sons continus de la ville à l'état du jeu.

## Interface

[src/ui/](../src/ui/) est une interface DOM, indépendante de la simulation.

Ses responsabilités sont :

- HUD conducteur ;
- compteur de vitesse ;
- prochain arrêt ;
- horaires ;
- portes ;
- score/toasts ;
- menu titre ;
- pause ;
- aide aux commandes ;
- résumé de fin de course ;
- qualité et météo.

Le HUD reçoit une vue réduite : il ne doit pas recalculer la physique ni modifier directement le tram.

## Qualité et performance

[src/app/quality.ts](../src/app/quality.ts) choisit un niveau selon le GPU. Les niveaux sont définis dans [src/core/contracts.ts](../src/core/contracts.ts) :

- `quest` ;
- `low` ;
- `medium` ;
- `high` ;
- `ultra`.

Le niveau contrôle notamment :

- ombres ;
- post-processing ;
- distance d'affichage ;
- densité des piétons/voitures ;
- nombre de lumières dynamiques ;
- taille des textures ;
- résolution maximale.

Le jeu adapte aussi dynamiquement la résolution du canvas après l'analyse du temps de frame.

## Événements

Le bus central [src/core/events.ts](../src/core/events.ts) transporte les événements produits par le cœur.

Exemples :

- `bell`, `horn` ;
- `doorChime`, `doorMotion` ;
- `stationApproach`, `stationArrived`, `stationDeparted` ;
- `overspeed`, `score` ;
- `signalPassedAtDanger` ;
- `collision` ;
- `thunder` ;
- `powerSource`.

La règle est : le cœur décide qu'un événement est arrivé ; l'audio, l'UI et le rendu réagissent. Les couches de présentation ne produisent pas d'état de simulation.

## Développement et tests

### Démarrer

```sh
npm run dev
```

La page principale tourne sur `http://localhost:5173`.

### Tests

```sh
npm test
npm run typecheck
npm run build
```

Les tests Vitest se trouvent à côté des modules sous `src/**/*.test.ts` et `tools/**/*.test.ts`. Ils couvrent notamment les voies, tramways, signaux, horaires, environnement, vie urbaine, audio et parties du monde.

### Sandboxes

`dev/*.html` contient des pages isolées pour tester une fonctionnalité : tram, ciel, vie, UI, monde, voies, stations, végétation, bâtiments, etc.

`vite.config.ts` les inclut toutes dans un serveur DEV. La plupart utilisent [src/render/sandbox.ts](../src/render/sandbox.ts) ou [src/render/world/harness.ts](../src/render/world/harness.ts).

Exemples :

```text
dev/tram.html
dev/env.html
dev/world-track.html
dev/world-life.html
dev/ui.html
```

Ces pages permettent d'expérimenter un module sans initialiser tout le jeu.

## Règle pour ajouter une fonctionnalité

### Nouvelle physique ou règle de conduite

Commencer dans `src/core/<module>/`, ajouter des tests associés puis exposer l'état nécessaire dans les contrats existants.

### Nouvel affichage du tram

Modifier `src/render/tram/` ou une partie concernée. Lire l'état `TramState` sans modifier cet état.

### Nouvelle donnée du monde

Mettre à jour :

1. le pipeline dans `tools/pipeline/` ;
2. `src/world/schema.ts` ;
3. les lecteurs dans `src/world/` ;
4. les parties de rendu concernées.

### Nouveau système vivant

Implémenter un objet respectant `SimSystem` avec `step(dt, sim)` et éventuellement `reset(sim)`, puis l'enregistrer avec `sim.addSystem(...)`. Il reçoit des mises à jour fixes à 120 Hz.

### Nouvelle partie 3D

Créer `src/render/world/<nom>/index.ts`, exportant une fabrique par défaut. Construire dans `WorldBuildContext` et, si nécessaire, mettre à jour une structure préallouée dans `update(frame)`.

### Nouveau son

Ajouter le son au bus moteur ou au module audio, puis réagir à un `SimEvent` lorsqu'il s'agit d'un événement discret.

## Relations principales à retenir

- `src/app/game.ts` compose tout.
- `src/core/sim/simulation.ts` orchestre le moteur.
- `src/core/tram/tram.ts` calcule l'état physique du tram.
- `src/core/line/line-service.ts` calcule les arrêts, horaires et score.
- `src/core/autopilot/driver.ts` transforme les objectifs en commandes.
- `src/core/contracts.ts` est le langage commun des modules.
- `src/world/schema.ts` est le contrat des données JSON.
- `src/render/world/*` affiche une partie indépendante de la ville.
- `src/render/tram/` affiche l'état du tram.
- `src/ui/` présente l'information sans influencer la physique.
- `src/audio/` transforme l'état et les événements en sons.
