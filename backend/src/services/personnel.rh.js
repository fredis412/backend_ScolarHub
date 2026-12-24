// backend/src/services/personnel.rh.js
// Calculs partagés « Personnel » : retenues automatiques du mois (avances à rembourser,
// congés sans solde) et imputation des remboursements d'avances au versement du salaire.
// Si les tables des avances / congés n'existent pas encore, tout renvoie 0 sans erreur.
const pool = require('../config/db');

const nombre = (v) => Number(v) || 0;
const JOURS_MOIS_PAIE = 30;
const JOURS_CONGES_ANNUELS = 30;

const jour = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
const msJour = (iso) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));
const joursEntre = (debutIso, finIso) => Math.round((msJour(finIso) - msJour(debutIso)) / 86400000) + 1;
function bornesMois(mois) {
  const [y, m] = mois.split('-').map(Number);
  const dernier = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { debut: `${mois}-01`, fin: `${mois}-${String(dernier).padStart(2, '0')}` };
}
// Nombre de jours d'un congé qui tombent dans le mois.
function joursDansMois(debut, fin, mois) {
  const b = bornesMois(mois);
  const d = debut > b.debut ? debut : b.debut;
  const f = fin < b.fin ? fin : b.fin;
  return d > f ? 0 : joursEntre(d, f);
}
const mensualite = (a) => Math.ceil(nombre(a.montant) / Math.max(1, Number(a.mensualites) || 1));

// → Map personnel_id(texte) → { avances, conges }
async function retenuesAuto(etab, mois, employes) {
  const res = new Map();
  for (const e of employes) res.set(String(e.id), { avances: 0, conges: 0 });
  try {
    const av = await pool.query(
      `SELECT * FROM finance_avances WHERE etablissement_id::text = $1::text AND statut = 'en_cours' AND premier_mois <= $2 ORDER BY date_avance, id`,
      [String(etab), mois]);
    for (const a of av.rows) {
      const r = res.get(String(a.personnel_id));
      if (!r) continue;
      r.avances += Math.max(0, Math.min(mensualite(a), nombre(a.montant) - nombre(a.rembourse)));
    }
  } catch (e) { /* table absente : pas de retenue d'avance */ }
  try {
    const b = bornesMois(mois);
    const cg = await pool.query(
      `SELECT * FROM finance_conges WHERE etablissement_id::text = $1::text AND statut = 'valide' AND type = 'sans_solde'
         AND date_debut <= $3 AND date_fin >= $2`, [String(etab), b.debut, b.fin]);
    const parId = new Map(employes.map((e) => [String(e.id), e]));
    for (const c of cg.rows) {
      const emp = parId.get(String(c.personnel_id));
      const r = res.get(String(c.personnel_id));
      if (!emp || !r || emp.mode_paiement === 'horaire') continue; // les professeurs sont payés à l'heure
      r.conges += Math.round(joursDansMois(jour(c.date_debut), jour(c.date_fin), mois) * nombre(emp.salaire) / JOURS_MOIS_PAIE);
    }
  } catch (e) { /* table absente : pas de retenue de congé */ }
  return res;
}

// Impute un remboursement sur les avances en cours d'un employé (les plus anciennes d'abord).
async function imputerRemboursement(etab, personnelId, montant) {
  let reste = nombre(montant);
  if (!(reste > 0)) return;
  try {
    const av = await pool.query(
      `SELECT * FROM finance_avances WHERE etablissement_id::text = $1::text AND personnel_id::text = $2::text AND statut = 'en_cours' ORDER BY date_avance, id`,
      [String(etab), String(personnelId)]);
    for (const a of av.rows) {
      if (reste <= 0) break;
      const du = nombre(a.montant) - nombre(a.rembourse);
      const pris = Math.min(reste, du);
      const total = nombre(a.rembourse) + pris;
      await pool.query(`UPDATE finance_avances SET rembourse = $2, statut = $3 WHERE id = $1`,
        [a.id, total, total >= nombre(a.montant) ? 'solde' : 'en_cours']);
      reste -= pris;
    }
  } catch (e) { console.error('[personnel.rh] imputation avance', e.message); }
}

module.exports = { retenuesAuto, imputerRemboursement, joursEntre, joursDansMois, bornesMois, jour, mensualite, JOURS_CONGES_ANNUELS };
