// backend/src/middleware/finance.access.js
// Contrôle d'accès du module Finances, selon le SOUS-RÔLE de l'administrateur.
//
// Pourquoi : tous les administrateurs ont users.role = 'admin' (c'est le jeton).
// Le sous-rôle (users.admin_sub_role) n'était jamais regardé par le serveur : un
// caissier aurait pu, en appelant l'API, annuler un versement ou supprimer une dépense.
// Ici on lit le sous-rôle en base à chaque appel (mis en cache 15 s), donc un
// changement de rôle fait par le Super Admin s'applique presque tout de suite.
const pool = require('../config/db');
const { authMiddleware } = require('./auth.middleware');

// Toutes les « capacités » du module Finances.
const TOUS = [
  'etudiants',      // voir la liste et la fiche financière des étudiants
  'encaisser',      // enregistrer un paiement
  'caisse',         // sa journée de caisse + clôture
  'clotures',       // voir les clôtures de tous les caissiers
  'journal',        // journal de tous les versements
  'recu',           // imprimer un reçu
  'grille',         // modifier la grille tarifaire
  'grille_lecture', // consulter la grille tarifaire
  'remises',        // accorder / retirer une remise
  'annuler',        // annuler un versement
  'blocage',        // bloquer / rétablir l'accès aux notes
  'relances',       // relancer les impayés
  'depenses',       // dépenses
  'rapport',        // tableau de bord / rapports
  'inscrire',       // inscrire un étudiant (étape suivante)
  'personnel',      // personnel & salaires (Responsable Finance uniquement)
];

const PAR_ROLE = {
  super_admin: TOUS,
  resp_finance: TOUS,
  caissier: ['etudiants', 'encaisser', 'caisse', 'journal', 'recu', 'inscrire'],
  comptable: ['etudiants', 'journal', 'recu', 'grille_lecture', 'depenses', 'rapport', 'relances'],
};

// Sous-rôles d'administration SANS accès aux finances.
const SANS_FINANCES = ['scolarite', 'examens', 'secretariat', 'communication', 'cycle', 'cantiniere'];

const ALIAS = {
  responsable_finance: 'resp_finance',
  finance: 'resp_finance',
  caisse: 'caissier',
  comptabilite: 'comptable',
  superadmin: 'super_admin',
};

const normaliser = (s) => {
  const v = String(s || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALIAS[v] || v;
};

// Capacités d'un utilisateur déjà identifié (req.user = jeton décodé).
const cache = new Map(); // userId -> { t, caps, sous }
const DUREE_CACHE_MS = 15000;

async function capacitesDe(user) {
  if (!user || !user.id) return [];
  const cle = String(user.id);
  const c = cache.get(cle);
  if (c && Date.now() - c.t < DUREE_CACHE_MS) return c.caps;

  const r = await pool.query('SELECT role, admin_sub_role FROM users WHERE id = $1', [user.id]);
  const row = r.rows[0];
  let caps = [];
  let sous = '';
  if (row) {
    const role = String(row.role || '').toLowerCase();
    if (role === 'direction') {
      sous = 'super_admin';
      caps = TOUS;
    } else if (role === 'admin') {
      sous = normaliser(row.admin_sub_role) || 'super_admin';
      if (PAR_ROLE[sous]) caps = PAR_ROLE[sous];
      else if (SANS_FINANCES.includes(sous)) caps = [];
      else caps = TOUS; // sous-rôle ancien / inconnu : même traitement que l'application (administrateur complet)
    }
  }
  cache.set(cle, { t: Date.now(), caps, sous });
  return caps;
}

async function sousRoleDe(user) {
  await capacitesDe(user);
  return cache.get(String(user?.id))?.sous || '';
}

// À utiliser dans les routes : router.get('/x', ...exiger('depenses'), c.fn)
// Une seule capacité suffit parmi celles listées.
const exiger = (...voulues) => [
  authMiddleware,
  async (req, res, next) => {
    try {
      const caps = await capacitesDe(req.user);
      if (!voulues.some((v) => caps.includes(v))) {
        return res.status(403).json({ success: false, message: "Accès refusé : votre rôle ne permet pas cette action." });
      }
      req.capacites = caps;
      next();
    } catch (e) {
      console.error('[finance.access]', e);
      res.status(500).json({ success: false, message: 'Erreur serveur (droits).' });
    }
  },
];

module.exports = { exiger, capacitesDe, sousRoleDe, TOUS, PAR_ROLE, normaliser };
