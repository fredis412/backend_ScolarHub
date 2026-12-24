// backend/src/services/finance.planificateur.js
// Planificateur quotidien des finances : chaque matin, pour chaque établissement dont le
// « Blocage automatique » est activé, applique le blocage des notes, les rappels avant blocage
// et les relances hebdomadaires. Le serveur reste éveillé grâce au moniteur UptimeRobot (/health) ;
// si le serveur redémarre, la tâche du jour est rattrapée au plus tard 10 minutes après (une seule
// exécution par jour et par établissement, grâce à une marque dans l'historique des paramètres).
//
// Réglages (facultatifs, variables d'environnement) :
//   FINANCE_AUTO=off        → désactive complètement le planificateur
//   FINANCE_AUTO_HEURE=8    → heure d'exécution, en UTC (= heure de Ouagadougou)

const pool = require('../config/db');

const HEURE = Number.isFinite(Number(process.env.FINANCE_AUTO_HEURE)) && process.env.FINANCE_AUTO_HEURE !== undefined
  ? Number(process.env.FINANCE_AUTO_HEURE) : 8;
let enCours = false;

async function tick() {
  if (enCours || new Date().getUTCHours() < HEURE) return;
  enCours = true;
  try {
    const { executerAutomatisation } = require('../controllers/finances.controller');
    const r = await pool.query('SELECT DISTINCT etablissement_id FROM etudiants WHERE etablissement_id IS NOT NULL');
    for (const row of r.rows) {
      try {
        const bilan = await executerAutomatisation(row.etablissement_id);
        if (bilan && bilan.actif && !bilan.deja) console.log('[Finance auto] établissement', row.etablissement_id, JSON.stringify(bilan));
      } catch (e) { console.error('[Finance auto] erreur établissement', row.etablissement_id, e.message); }
    }
  } catch (e) {
    console.error('[Finance auto]', e.message);
  } finally {
    enCours = false;
  }
}

function demarrer() {
  if (process.env.FINANCE_AUTO === 'off') return;
  setTimeout(tick, 90 * 1000);
  setInterval(tick, 10 * 60 * 1000);
  console.log(`[Finance auto] planificateur actif (exécution quotidienne à ${HEURE} h UTC)`);
}

module.exports = { demarrer, tick };
