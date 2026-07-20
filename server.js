/**
 * Révélateur — backend de paiement
 * ---------------------------------
 * Rôle de ce serveur : c'est le SEUL endroit où la clé API PayGate doit
 * exister. Le prototype front-end (revelateur.html) ne doit jamais la
 * contenir — il appelle uniquement les routes ci-dessous.
 *
 * Avant de lancer :
 *   1. cp .env.example .env
 *   2. Remplis .env avec tes vraies valeurs (jamais commit ce fichier)
 *   3. npm install
 *   4. npm start
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors()); // à restreindre à ton domaine front-end une fois en production, ex: cors({ origin: 'https://ton-app.exemple.com' })
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'orders.json');
const EVENTS_FILE = path.join(__dirname, 'events.json');

// --- Stockage très simple en fichier JSON pour ce prototype -------------
// Pour la production, remplace ceci par une vraie base de données
// (Postgres, SQLite, MongoDB...). L'important est que ces écritures
// se fassent côté serveur, jamais depuis le navigateur du client.
//
// ⚠️ Sur Render (plan gratuit), le disque est éphémère : ces fichiers
// peuvent être remis à zéro à chaque redéploiement ou redémarrage du
// service. Suffisant pour tester, pas pour un vrai événement — pense à
// migrer vers une vraie base avant un usage réel (voir README).
function readOrders() {
  if (!fs.existsSync(DB_FILE)) return {};
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8') || '{}');
}
function writeOrders(orders) {
  fs.writeFileSync(DB_FILE, JSON.stringify(orders, null, 2));
}
function readEvents() {
  if (!fs.existsSync(EVENTS_FILE)) return {};
  return JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8') || '{}');
}
function writeEvents(events) {
  fs.writeFileSync(EVENTS_FILE, JSON.stringify(events, null, 2));
}
function genEventCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = '';
  for (let i = 0; i < 4; i++) c += chars[Math.floor(Math.random() * chars.length)];
  return c;
}

// --------------------------------------------------------------------
// Événements et photos — c'est ce qui remplace le stockage côté
// navigateur : le photographe et l'invité, sur deux appareils
// différents, passent tous les deux par ce serveur.
// --------------------------------------------------------------------

// Créer un événement (utilisé par l'écran Photographe)
app.post('/api/events', (req, res) => {
  const { name, price } = req.body;
  if (!name || !price) return res.status(400).json({ error: 'name et price requis' });

  const events = readEvents();
  let code;
  do { code = genEventCode(); } while (events[code]); // évite les collisions

  events[code] = { name, price, photos: [], createdAt: new Date().toISOString() };
  writeEvents(events);
  res.json({ code, name, price, photos: [] });
});

// Récupérer un événement par son code (utilisé par Invité ET par
// Photographe pour reprendre un événement précédent)
app.get('/api/events/:code', (req, res) => {
  const events = readEvents();
  const event = events[req.params.code.toUpperCase()];
  if (!event) return res.status(404).json({ error: 'Événement introuvable' });
  res.json(event);
});

// Ajouter une photo à un événement (utilisé par l'écran Photographe,
// une fois par photo importée)
app.post('/api/events/:code/photos', (req, res) => {
  const { src } = req.body;
  if (!src) return res.status(400).json({ error: 'src requis (image en base64)' });

  const events = readEvents();
  const code = req.params.code.toUpperCase();
  const event = events[code];
  if (!event) return res.status(404).json({ error: 'Événement introuvable' });

  const photo = { id: crypto.randomUUID(), src };
  event.photos.push(photo);
  writeEvents(events);
  res.json({ id: photo.id, photoCount: event.photos.length });
});

// --------------------------------------------------------------------
// 1) Le front-end appelle cette route quand l'invité clique
//    "Envoyer la demande de paiement". Ça déclenche le push USSD sur
//    son téléphone (Méthode 1 de PayGate — pas de redirection).
// --------------------------------------------------------------------
app.post('/api/create-payment', async (req, res) => {
  const { eventCode, photoIds, amount, phone, network, description } = req.body;

  if (!eventCode || !photoIds?.length || !amount || !phone || !network) {
    return res.status(400).json({ error: 'Champs manquants' });
  }
  if (!['FLOOZ', 'TMONEY'].includes(network)) {
    return res.status(400).json({ error: 'network doit être FLOOZ ou TMONEY' });
  }

  const orderId = crypto.randomUUID(); // sert d'"identifier" unique envoyé à PayGate
  const orders = readOrders();
  orders[orderId] = {
    eventCode, photoIds, amount, phone, network,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  writeOrders(orders);

  try {
    const result = await initiatePaygateTransaction({
      orderId, amount, phone, network,
      description: description || `Revelateur - ${eventCode}`,
    });

    if (result.status !== 0) {
      orders[orderId].status = 'failed';
      writeOrders(orders);
      return res.status(502).json({ error: mapInitiateStatus(result.status) });
    }

    orders[orderId].txReference = result.tx_reference;
    writeOrders(orders);

    // Le front passe en écran d'attente ; le paiement se confirme via
    // le callback (route 2) ou en pollant /api/payment-status/:orderId
    res.json({ orderId, status: 'pending' });
  } catch (err) {
    console.error('Erreur création paiement PayGate:', err.message);
    res.status(502).json({ error: 'Le service de paiement est indisponible, réessaie.' });
  }
});

// --------------------------------------------------------------------
// 2) PayGate notifie CETTE route (webhook) quand un paiement est
//    confirmé. Configure cette URL une fois dans ton tableau de bord
//    PayGate ("Recevoir la confirmation de paiement" du guide
//    d'intégration) — elle n'est pas envoyée à chaque appel.
//
//    Le corps du callback n'est pas signé, donc on ne lui fait jamais
//    confiance directement : on revérifie via /api/v2/status avec
//    notre propre clé avant de débloquer quoi que ce soit.
// --------------------------------------------------------------------
app.post('/api/payment-callback', async (req, res) => {
  try {
    const { identifier } = req.body; // "identifier" = notre orderId

    const orders = readOrders();
    const order = orders[identifier];
    if (!order) {
      console.warn('Callback reçu pour une commande inconnue:', identifier);
      return res.status(404).send('Commande inconnue');
    }

    const verified = await checkPaymentStatus(identifier);

    if (verified.status === 0) {
      order.status = 'paid';
      order.paymentReference = verified.payment_reference;
      order.confirmedAt = verified.datetime || new Date().toISOString();
    } else {
      order.status = mapStatusCode(verified.status); // en_cours | expire | annule
    }
    writeOrders(orders);

    res.status(200).send('OK'); // PayGate attend un 200
  } catch (err) {
    console.error('Erreur callback PayGate:', err.message);
    res.status(500).send('Erreur serveur');
  }
});

// --------------------------------------------------------------------
// 3) Le front-end interroge cette route toutes les quelques secondes
//    pour savoir si le paiement est confirmé, et débloquer le téléchargement.
//    Elle revérifie aussi activement via l'API PayGate si le callback
//    n'est pas encore arrivé, en filet de sécurité.
// --------------------------------------------------------------------
app.get('/api/payment-status/:orderId', async (req, res) => {
  const orders = readOrders();
  const order = orders[req.params.orderId];
  if (!order) return res.status(404).json({ error: 'Commande inconnue' });

  if (order.status === 'pending') {
    try {
      const verified = await checkPaymentStatus(req.params.orderId);
      if (verified.status === 0) {
        order.status = 'paid';
        order.paymentReference = verified.payment_reference;
        writeOrders(orders);
      }
    } catch (err) {
      console.error('Erreur vérification statut:', err.message);
    }
  }

  res.json({ status: order.status, photoIds: order.photoIds });
});

// ======================================================================
// Appels réels à l'API PayGate Togo (confirmés par leur guide d'intégration)
// ======================================================================

async function initiatePaygateTransaction({ orderId, amount, phone, network, description }) {
  const response = await fetch('https://paygateglobal.com/api/v1/pay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      auth_token: process.env.PAYGATE_API_KEY,
      phone_number: phone,
      amount,
      description,
      identifier: orderId,
      network, // 'FLOOZ' ou 'TMONEY'
    }),
  });
  return response.json(); // { tx_reference, status }
}

async function checkPaymentStatus(orderId) {
  // v2/status : vérifie avec NOTRE identifiant (orderId), pas besoin de
  // stocker le tx_reference de PayGate séparément.
  const response = await fetch('https://paygateglobal.com/api/v2/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      auth_token: process.env.PAYGATE_API_KEY,
      identifier: orderId,
    }),
  });
  return response.json(); // { tx_reference, payment_reference, status, datetime, payment_method }
}

function mapInitiateStatus(code) {
  return {
    2: 'Jeton d\'authentification invalide — vérifie PAYGATE_API_KEY dans .env',
    4: 'Paramètres invalides envoyés à PayGate',
    6: 'Une transaction avec cet identifiant existe déjà',
  }[code] || `Échec PayGate (code ${code})`;
}

function mapStatusCode(code) {
  return { 0: 'paid', 2: 'en_cours', 4: 'expire', 6: 'annule' }[code] || 'inconnu';
}

app.listen(PORT, () => {
  console.log(`Révélateur backend démarré sur http://localhost:${PORT}`);
});
