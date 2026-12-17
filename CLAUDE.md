# nowaste

## Serveur

Le backend (`server.ts`) tourne sur le serveur algérien partagé, dans `/opt/nowaste`, derrière le Caddy commun
(`https://api.pme-assistant-ia.online`).

Le conteneur nowaste est sur le réseau dédié `nowaste_net`, jamais sur `dawri_default`. Si Caddy est recréé :
`docker network connect nowaste_net dawri-caddy-1`. Règles du serveur :
`C:\Users\LENOVO\Desktop\patient-medecin\docs\serveur\regles-serveur.md`.

## Serveur partagé (Hostarts, Algérie, 102.206.41.56) — à lire avant toute action sur le serveur

Ce projet (nowaste) partage son serveur avec quatre autres, dont **Cabinéo, qui garde des données de santé de patients**. Règles
complètes : `/root/LISEZ-MOI-SERVEUR.md` sur le serveur, et `docs/serveur/regles-serveur.md` dans le dépôt de Cabinéo (le propriétaire
peut te les transmettre). L'essentiel :
- **Accord écrit du propriétaire pour chaque action sur le serveur**, au moment de l'action. Un accord ancien ne compte pas.
- Tu ne touches qu'à `/opt/nowaste`, à tes conteneurs et à ton bloc dans le Caddyfile. **Jamais** : redémarrer ou recréer `dawri-caddy-1`
  (le Caddy commun), `docker compose` dans le dossier d'un autre projet, `prune`, redémarrer Docker, installer Nginx, Apache, certbot
  ou tout autre serveur web, publier un port, lire le `.env` d'un autre projet, entrer dans `/opt/dawri`.
- Ton conteneur reste sur `nowaste_net`, **jamais sur `dawri_default`** (réseau de la base des patients). Tout nouveau compte ou
  conteneur prend un uid fixe réservé dans le registre (jamais 1000, jamais le premier libre).
- Caddyfile commun (`/opt/dawri/Caddyfile.bascule`) : copie datée, modification **sur place** (jamais `sed -i` ni `mv`),
  `caddy validate` puis `caddy reload`, contrôle de **tous** les sites avant et après.
- Sauvegardes en 600, 14 jours, copiées hors du serveur, restauration essayée.
- **Après chaque changement sur le serveur**, écris dans ta note de passation les lignes à reporter dans le registre du serveur
  (conteneur, uid, réseau, dossiers, domaines, sauvegardes) et demande au propriétaire de les transmettre à l'agent de Cabinéo.
- Incident : remets la copie d'avant, préviens le propriétaire tout de suite, note ce qui s'est passé.
