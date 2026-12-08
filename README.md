# FileSend

Application web progressive (PWA) de transfert de fichiers et de texte en pair-à-pair (**WebRTC**) entre PC et Android, avec interface en français.

## Fonctionnalités

- **Découverte automatique :** les appareils partageant la même IP publique (ou le même réseau local en mode Node) se voient automatiquement.
- **Couplage à distance :** code à 6 chiffres ou QR code pour relier deux appareils durablement, même sur des réseaux différents.
- **Transfert direct P2P :** envoi de gros fichiers par morceaux avec contrôle de flux, glisser-déposer et barre de progression.
- **Dossiers :**
  - Sur PC (navigateurs compatibles File System Access), les dossiers reçus conservent leur arborescence via `showDirectoryPicker`.
  - Sur Android, les fichiers sont téléchargés un par un avec le chemin aplati.
- **Texte et presse-papier :** envoi rapide de texte ou de liens, avec bouton d'envoi manuel du presse-papier et copie en un clic.
- **Partage Android (Share Target) :** une fois la PWA installée, FileSend apparaît dans le menu *Partager* d'Android.
- **Historique local :** suivi des transferts et messages échangés.

## Architecture

- `web/` — Frontend TypeScript / Vite (PWA, WebRTC, UI).
- `signal/` — Serveur de signalement WebSocket :
  - `src/index.ts` : Worker Cloudflare + Durable Object (`RoomDO`) servant aussi `web/dist`.
  - `src/node.ts` : Serveur Node local regroupant les adresses privées dans la salle `lan`.
- `shared/` — Logique partagée de gestion des salles (`room.ts`).

> **Note Windows :** le projet n'utilise pas les *workspaces* npm afin d'éviter les problèmes de liens symboliques sous Windows ; chaque sous-dossier possède son propre `package.json`.

## Installation

```bash
npm run setup
```

Cette commande installe les dépendances de `web/` puis de `signal/`.

## Lancement en local

1. Compiler l'interface et démarrer le serveur local (port `8787`) :

```bash
npm start
```

Ou séparément :

```bash
npm run build
npm run dev:signal
```

L'application est accessible sur `http://localhost:8787`.

Pour vérifier le typage TypeScript sur l'ensemble du projet :

```bash
npm run typecheck
```

## Déploiement sur Cloudflare Workers

Le Worker Cloudflare sert à la fois les fichiers statiques de `web/dist` et le signalement WebSocket `/ws` via un Durable Object (`RoomDO`).

1. Connectez-vous à votre compte Cloudflare :

```bash
npx --prefix signal wrangler login
```

2. Compilez et déployez :

```bash
npm run deploy
```

### Déploiement automatique via GitHub Actions

Le workflow [.github/workflows/deploy.yml](.github/workflows/deploy.yml) vérifie les types, compile `web/` et déploie sur Cloudflare Workers à chaque push sur `master`/`main` (ou manuellement via *Actions*).

Pour l'activer :
1. Créez un jeton API Cloudflare avec le modèle **Edit Cloudflare Workers** (inclut les droits Workers Scripts et Durable Objects).
2. Dans votre dépôt GitHub (**Settings → Secrets and variables → Actions**), ajoutez le secret `CLOUDFLARE_API_TOKEN`.

## Limites et prérequis techniques

- **STUN seul (pas de serveur TURN) :** les transferts passent directement d'un appareil à l'autre via WebRTC avec des serveurs STUN publics. Si les deux appareils sont derrière des NAT symétriques stricts ou un pare-feu bloquant l'UDP (réseaux d'entreprise, certains réseaux mobiles), la connexion directe peut échouer.
- **HTTPS obligatoire hors `localhost` :** les navigateurs exigent un contexte sécurisé (`https://` ou `http://localhost`) pour activer le **Service Worker**, l'installation de la **PWA**, le **Share Target** Android et l'accès à l'API **Presse-papier**. Un accès en HTTP sur une IP locale (`http://192.168.x.x:8787`) ne permettra pas ces fonctionnalités.
- **Presse-papier :** l'envoi du presse-papier est déclenché manuellement par l'utilisateur en raison des restrictions de sécurité des navigateurs.
