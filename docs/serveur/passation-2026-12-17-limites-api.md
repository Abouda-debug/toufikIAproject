# Passation nowaste : limites anti-abus de l'API (16 et 17/12/2026)

Changement fait avec l'accord écrit du propriétaire à chaque phase (« ok » le 16/12 pour la phase A, « ok » le 17/12 pour la phase B).

## Ce qui a changé

- `/opt/nowaste/app/server.cjs` : nouveau serveur, construit depuis `server.ts` du dépôt nowaste.
  - Taille max des requêtes : 8 Mo pour `/api/scan-product` (25 Mo avant), 50 Ko pour `/api/suggest-recipe`. Réponse 413 en JSON.
  - Limites par IP (compteurs en mémoire, remis à zéro au redémarrage) : scan 40 par 15 min et 200 par 24 h, recettes 15 par 15 min et 60 par 24 h. Réponse 429 en JSON avec `Retry-After`.
  - Plafond global par jour (UTC) : 500 scans, 200 recettes.
  - `trust proxy = loopback, uniquelocal` : la vraie IP est lue dans `X-Forwarded-For`, posé par Caddy.
  - Journaux : refus notés avec l'IP masquée (dernier octet remplacé par x).
- `/opt/nowaste/docker-compose.yml` : commentaire daté. Le mode observation (`LIMITS_MODE=observe`) a été actif du 16/12 au 17/12, puis retiré : le blocage est actif.
- Image Docker reconstruite : `nowaste-nowaste:latest`. Ancienne image gardée : `nowaste-nowaste:avant-limites-2026-12-16`.

## Vérifications

- La vraie IP est bien lue : le PC (154.246.x.x) et le téléphone en données mobiles (41.200.x.x) ont des IP différentes.
- Taille réelle d'une photo envoyée par l'appli Android publiée : 2,17 Mo (Pixel 9 Pro XL). C'est pour ça que la limite est à 8 Mo et non à 2 Mo.
- Phase B : requête normale 200, requête de 9,5 Mo refusée en 413, 16e demande de recette en 15 min refusée en 429.
- Tous les sites contrôlés avant et après chaque phase : mêmes codes qu'avant (200, avec 404 à la racine de cabinet-api et 301 sur www.adawatsahla.com).

## Copies et retour en arrière (dans /opt/nowaste)

- `app/server.cjs.avant-limites-2026-12-16`
- `docker-compose.yml.avant-limites-2026-12-16`
- `docker-compose.yml.observe-2026-12-17`
- Image `nowaste-nowaste:avant-limites-2026-12-16`

Retour complet : remettre les deux fichiers `avant-limites`, puis `docker compose up -d --build` dans `/opt/nowaste`.
Pour seulement journaliser sans bloquer : remettre `docker-compose.yml.observe-2026-12-17`, puis `docker compose up -d`.

## Lignes à reporter dans le registre du serveur (à transmettre à l'agent de Cabinéo)

| Élément | Valeur |
|---|---|
| Conteneur | `nowaste-nowaste-1` (inchangé), utilisateur `node`, aucun port publié |
| Réseau | `nowaste_net` uniquement (inchangé) |
| Dossier | `/opt/nowaste` : nouvelles copies datées (voir plus haut) |
| Image en plus | `nowaste-nowaste:avant-limites-2026-12-16` (à supprimer après le 31/12/2026 si tout va bien) |
| Domaine | `api.pme-assistant-ia.online` (inchangé). Le bloc Caddy n'a pas été modifié. |
| Données | Aucune donnée stockée sur disque. Compteurs par IP en mémoire uniquement. |
| Sauvegardes | Aucune nouvelle donnée à sauvegarder. |
| À corriger | Le commentaire du bloc nowaste dans `/opt/dawri/Caddyfile.bascule` dit encore « réseau dawri_default ». Il faut écrire `nowaste_net` (commentaire seulement, à faire par la personne qui gère le Caddyfile). |
