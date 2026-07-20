# Révélateur — backend de paiement

Ce serveur est le seul endroit où ta clé API PayGate doit vivre. Le prototype
front-end (`revelateur.html`) ne doit jamais la contenir.

Intègre l'API PayGate Togo (paygateglobal.com), Méthode 1 (push direct par
téléphone, sans redirection) : L'invité entre son numéro → ton serveur
initie la transaction → l'invité confirme sur son téléphone (USSD) → PayGate
confirme le paiement → le téléchargement se débloque.

## Installation

```bash
npm install
cp .env.example .env
# édite .env avec ta vraie clé PAYGATE_API_KEY
npm start
```

Nécessite Node.js 18+ (pour `fetch` natif).

## Routes

- `POST /api/create-payment` — reçoit `{ eventCode, photoIds, amount, phone, network, description }`
  (`network` = `FLOOZ` ou `TMONEY`), déclenche le push USSD via PayGate.
- `POST /api/payment-callback` — à configurer comme URL de callback dans
  ton tableau de bord PayGate ("Recevoir la confirmation de paiement").
  Revérifie systématiquement le statut via `/api/v2/status` de PayGate
  avant de marquer une commande payée — le corps du callback n'étant pas
  signé, on ne lui fait jamais confiance tel quel.
- `GET /api/payment-status/:orderId` — le front-end poll cette route ; elle
  revérifie aussi activement auprès de PayGate si le callback n'est pas
  encore arrivé (filet de sécurité).

## Dernière étape avant mise en production

Va dans ton tableau de bord PayGate → guide d'intégration → configure
l'URL de callback vers `https://ton-backend.exemple.com/api/payment-callback`
une fois le serveur déployé. Sans ça, `/api/payment-status` fonctionnera
quand même (il revérifie activement), mais avec un délai au lieu d'une
confirmation immédiate.

## Stockage

`orders.json` — fichier simple pour ce prototype. À remplacer par une
vraie base de données (Postgres, SQLite...) avant un usage en production :
un fichier JSON ne gère pas bien les écritures concurrentes.

## Déploiement

N'importe quel hébergeur Node.js fonctionne (Render, Railway, Fly.io...).
Renseigne `PAYGATE_API_KEY` et `PORT` dans les variables d'environnement
de l'hébergeur — jamais dans le code.

## Sécurité — déjà géré dans ce code

- Le callback PayGate n'est jamais accepté tel quel : chaque confirmation
  est revérifiée via l'API `/api/v2/status` avec ta clé, avant de débloquer
  une photo.
- La clé API ne quitte jamais le serveur — le front-end ne la voit jamais.
