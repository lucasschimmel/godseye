# Console G.O.D.S.E.Y.E — passe d’ergonomie

Statut : proposition implémentée sur la branche `feat/console-ergonomics`, à valider. Elle prolonge la refonte v2 (`BRAINSTORM.md`) sans en changer la direction : même shell, mêmes tokens, même grammaire de vérité.

---

## 1. Diagnostic

« Aujourd’hui », le shell et l’en-tête de projet ont été construits avec le système v2 : cartes, valeurs d’instrument, frise. Ils fonctionnent.

Le reste de la console, soit 58 fichiers et environ 180 occurrences, date d’avant la refonte. Ces panneaux sont seulement repeints par `legacy-overrides.css`, qui change les couleurs et les rayons mais pas la mise en page. D’où quatre défauts, visibles sur Domaines, Cycle de vie, Notifications et Données :

| Défaut | Cause technique | Effet à l’écran |
|---|---|---|
| Champs collés à leur libellé, sur la même ligne | Le système v2 n’a **aucune primitive de formulaire**. Un `<label>` qui enveloppe son champ reste en ligne. | « Nom du canal [___] Adresse https du webhook [___] Secret… » sur une seule ligne |
| Texte collé aux bords de la carte | `.panel` n’a de marge intérieure que s’il contient un `.panel-heading` | Notifications, Données |
| Paragraphes de précautions | Chaque panneau explique la vérité en prose | 3 à 5 paragraphes avant la première action |
| Formulaires toujours ouverts, boutons grisés | Confirmation d’identité globale : « Confirmer mon identité » puis les boutons se déverrouillent | On ne sait pas pourquoi un bouton est gris. Le geste est inversé. |

Le quatrième point contredit le principe 4 du brainstorm (« la passkey confirme une action, pas une session ») alors que l’infrastructure existe déjà : toute mutation refusée pour `STEP_UP_REQUIRED` ouvre la feuille passkey du shell, puis rejoue la requête (`router.tsx`). Le serveur impose bien la fraîcheur sur les domaines, le cycle de vie et les canaux (`assertFresh` dans `packages/core`). Le garde-fou côté interface était donc redondant.

## 2. Principes appliqués

1. **Une carte = un en-tête, un corps.** Titre court, compteur facultatif, une phrase d’explication au plus, actions à droite.
2. **Libellé au-dessus du champ.** Indice en dessous, en petit. Grilles à deux colonnes qui passent à une seule sur mobile.
3. **Lire d’abord, agir ensuite.** Les formulaires de création sont repliés derrière un bouton et ouverts d’office quand la liste est vide (c’est alors la seule action utile).
4. **Pas de bouton grisé sans raison écrite.** La passkey est demandée au moment de l’action. Une seule ligne le rappelle à côté du bouton.
5. **Une liste, c’est des lignes.** Titre, état en pastille, métadonnées sur une ligne, actions à droite. Les détails (erreur, enregistrement DNS) se placent sous la ligne.
6. **La vérité reste un signal.** Les pastilles suivent la grammaire existante (plein = observé, pointillé = déclaré, pointillé ambre = inconnu). Les longues explications ne restent que pour les états qui en ont besoin : échec, inconnu.
7. **Une seule maison par objet.** Les canaux de notification s’administrent dans Réglages. Données et Journal en affichent l’état avec un lien, au lieu de dupliquer le formulaire.

## 3. Ce qui est livré

### Primitives (`components/ds/layout.tsx`, `styles/ds-layout.css`)

| Primitive | Rôle |
|---|---|
| `Section` | Carte titrée : titre, compteur, description, actions, ton `danger` |
| `Field`, `FieldGrid` (`pairs`, `dense`) | Champ empilé avec indice, grille responsive |
| `FormActions` | Note à gauche, bouton à droite |
| `Rows` / `Row` | Liste de lignes avec pastille et actions |
| `Disclosure` | Formulaire replié, ouvert par défaut si nécessaire |
| `Note` | Une ligne de contexte avec icône |
| `.ds-choices` / `.ds-choice` | Boutons radio en tuiles avec description |
| `.ds-record` | Enregistrement DNS copiable champ par champ |
| `.ds-phases` | Piste d’étapes ordonnées |

### Repli pour les panneaux non migrés (`styles/legacy-forms.css`)

Ces règles, toutes en `:where()` donc de spécificité nulle, corrigent d’un coup tous les panneaux pas encore migrés, sans toucher à leur code :

- marge intérieure des `.panel` sans en-tête ;
- libellés empilés au-dessus de leur champ, avec contrôles alignés dans les grilles ;
- rythme vertical entre blocs ;
- options radio et cases à cocher espacées.

N’importe quelle règle existante et toutes les primitives `.ds-*` l’emportent sur elles.

### Écrans réécrits

| Écran | Avant | Après |
|---|---|---|
| Projet › Domaines | 2 paragraphes, formulaire en ligne illisible, bouton grisé | Liste en lignes (pastille d’état, TXT de défi, erreur sous la ligne), carte « Où pointer le nom » avec enregistrements CNAME et A, formulaire replié et preuve de propriété en tuiles |
| Projet › Cycle de vie | Liste « Service · Sans objet Project is active », boutons en vrac | Piste Actif → Suspendu → Quarantaine → Purgé, carte « prochaine étape » avec conditions manquantes et actions, services en lignes, zone de purge rouge |
| Réglages › Notifications | Formulaire en ligne, « Confirmer mon identité », tentatives en phrases | Canaux en lignes avec pastilles Test / Dernier message, détails seulement en cas d’échec ou d’inconnu, type de canal en tuiles, formulaire à deux colonnes |
| Projet › Réglages | Deux formulaires côte à côte, aperçu toujours ouvert | Informations du projet en pleine largeur, environnements, aperçu persistant replié |
| Journal › Observabilité | Formulaire complet des canaux dupliqué sous les incidents | Résumé de l’état des envois et lien « Gérer les canaux » |
| Plateforme › Données | Une page de ~5 000 px : profils, sauvegardes, restauration, rotation et incidents empilés, quatre paragraphes « Exécution indisponible », « Confirmer mon identité » global | Bande d’état (exécution PostgreSQL + Sauvegarde / Restauration / Rotation, chaque tuile mène à sa vue), puis 4 vues (`?vue=profils`, `sauvegardes`, `restauration`, `rotation`). Profils en cartes avec une seule action, formulaire replié dès qu’un profil existe. Restauration : limites de l’autorité en liste, formulaires sauvegarde et restauration côte à côte. Les incidents quittent Données pour le Journal (lien dans la note). Plus de bouton « Confirmer mon identité » : la feuille passkey s’ouvre à l’action, sauf l’activation d’une restauration qui garde sa propre vérification |

| Réglages › Secrets et services | Formulaires en ligne, « Confirmer mon identité », paragraphes sur l’import | État du coffre en pastille, liaisons, identités, imports et rotations en lignes, création d’identité repliée |
| Réglages › Accès propriétaire | Bouton global de confirmation, actions grisées | Clés et sessions en lignes, la passkey est demandée à l’action |
| Plateforme › Serveur | Une longue page, boutons grisés | Bande d’état et 3 vues (`?vue=etat`, `capacite`, `environnements`), préparations et allocations en lignes |
| Plateforme › Livraison, Jobs | Formulaires d’enregistrement toujours ouverts, confirmation globale | Exécutions, politiques et effets en lignes, formulaires repliés (ouverts si la liste est vide) |
| Coûts | Formulaires de budget, tarifs et factures ouverts, confirmation pour étendre | Sections, budgets en lignes, trois formulaires repliés |
| Hermes | Formulaires de profil et de tâche dans le flux de lecture | Profils en cartes, création repliée ; conversation, plans et code inchangés |
| Journal | Tableau des opérations, intégrité et observabilité en blocs | Sections et lignes, sources d’observation avec pastille de fraîcheur |
| Projet › Backend | Blocs de texte, bouton de confirmation | Deux lignes d’état (configuration, runtime), formulaire en champs empilés |

### Passkey : où elle est demandée

Plus aucun écran n’a de bouton « Confirmer mon identité ». Le serveur exige une passkey récente (`assertFresh`) sur chaque commande sensible : l’action part, et si elle est refusée (`STEP_UP_REQUIRED`) la feuille passkey s’ouvre puis l’action est rejouée une fois (`router.tsx` pour les mutations React Query, `withStepUp` pour les appels impératifs).

Cela couvre aussi les commandes Jobs (pause, reprise, déclenchement, annulation) et l’annulation ou la réconciliation d’une exécution de fondation depuis l’API (`cancelAsOwner`, `reconcileAsOwner`). Les réconciliateurs internes et l’arrêt d’une tâche Hermes passent par les fonctions sous-jacentes et ne demandent pas de passkey.

Seule l’activation d’une restauration garde sa propre vérification, avec ses cases à cocher.

Captures avant/après : `design/console-v2/ergonomie/`. Pour les régénérer (ajouter `GODSEYE_TOUR_WIDTH=375` pour la largeur téléphone) :

```
GODSEYE_TOUR_DIR=artifacts/design-tour/after bunx playwright test -c playwright.tour.config.ts
```

## 4. Suite proposée

Toutes les pages listées au §3 de la version précédente sont livrées. Restent :

1. **Retirer `legacy-overrides.css`, `legacy-forms.css` et `backend.css`** : plus aucun panneau ne devrait en dépendre, à confirmer écran par écran sur la tournée de captures.
2. **Côté serveur**, renvoyer des codes plutôt que des phrases en anglais : le détail des services du cycle de vie (« Project is active ») et la raison du moteur de jobs (« Durable job engine is unconfigured… ») s’affichent tels quels dans une interface française.
