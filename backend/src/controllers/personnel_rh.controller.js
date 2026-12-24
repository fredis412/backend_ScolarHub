// backend/src/controllers/personnel_rh.controller.js
// Personnel : avances sur salaire, congés et évaluations.
//  - Avance : sortie d'argent enregistrée en dépense « salaires » ; remboursée par retenue automatique
//    sur les salaires suivants (voir services/personnel.rh.js).
//  - Congé : payé / maladie (aucun effet sur le salaire) ou sans solde (retenue = salaire ÷ 30 × jours).
//  - Évaluation : cinq critères notés sur 20, moyenne et appréciation automatiques.
const pool = require('../config/db');
const { joursEntre, jour, mensualite, JOURS_CONGES_ANNUELS } = require('../services/personnel.rh');

const wrap = (nom, fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    console.error(`[personnel_rh.${nom}]`, e);
    res.status(500).json({ success: false, message: 'Erreur serveur (personnel). Les tables avances / congés / évaluations existent-elles ?' });
  }
};
const nombre = (v) => Number(v) || 0;
const qui = (req) => String(req.user?.email || req.user?.nom || req.user?.id || '');
const dateValide = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const moisValide = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
const MODES_PAIE = ['especes', 'virement', 'orange_money', 'moov_money', 'wave', 'cheque'];

async function nomUtilisateur(req) {
  try {
    const r = await pool.query('SELECT nom, prenoms, email FROM users WHERE id::text = $1::text', [String(req.user?.id || '')]);
    const u = r.rows[0];
    const n = u ? `${u.prenoms || ''} ${u.nom || ''}`.trim() : '';
    return n || (u && u.email) || qui(req);
  } catch (e) { return qui(req); }
}
async function trouverEmploye(req, id) {
  const r = await pool.query('SELECT * FROM finance_personnel WHERE id::text = $1::text AND etablissement_id::text = $2::text', [String(id), String(req.etablissementId)]);
  return r.rows[0] || null;
}
const nomEmploye = (e) => `${e.prenoms || ''} ${e.nom || ''}`.trim();

// ═══ AVANCES ════════════════════════════════════════════════════════════════
const avance = (r) => ({
  id: r.id, personnel_id: r.personnel_id, nom: r.nom ? `${r.prenoms || ''} ${r.nom}`.trim() : '', matricule: r.matricule || '',
  montant: nombre(r.montant), date_avance: jour(r.date_avance), motif: r.motif || '', mensualites: Number(r.mensualites) || 1,
  mensualite: mensualite(r), premier_mois: r.premier_mois, rembourse: nombre(r.rembourse),
  reste: Math.max(0, nombre(r.montant) - nombre(r.rembourse)), statut: r.statut,
});
const getAvances = wrap('getAvances', async (req, res) => {
  const p = [String(req.etablissementId)];
  let filtre = '';
  if (req.query.personnel_id) { p.push(String(req.query.personnel_id)); filtre = ` AND a.personnel_id::text = $${p.length}::text`; }
  const r = await pool.query(
    `SELECT a.*, e.nom, e.prenoms, e.matricule FROM finance_avances a LEFT JOIN finance_personnel e ON e.id::text = a.personnel_id::text
     WHERE a.etablissement_id::text = $1::text${filtre} ORDER BY a.created_at DESC, a.id DESC LIMIT 300`, p);
  const data = r.rows.map(avance);
  const enCours = data.filter((a) => a.statut === 'en_cours');
  res.json({ success: true, data,
    resume: { en_cours: enCours.length, reste_total: enCours.reduce((t, a) => t + a.reste, 0), accorde_total: data.filter((a) => a.statut !== 'annule').reduce((t, a) => t + a.montant, 0) } });
});
const creerAvance = wrap('creerAvance', async (req, res) => {
  const b = req.body || {};
  const emp = await trouverEmploye(req, b.personnel_id);
  if (!emp) return res.status(404).json({ success: false, message: 'Employé introuvable.' });
  const montant = Math.round(nombre(b.montant));
  if (!(montant > 0)) return res.status(400).json({ success: false, message: 'Montant invalide.' });
  const mens = Math.min(12, Math.max(1, Math.round(nombre(b.mensualites) || 1)));
  const d = new Date();
  const suivant = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
  const premier = moisValide(b.premier_mois) ? b.premier_mois : suivant;
  const date = dateValide(b.date_avance) ? b.date_avance : d.toISOString().slice(0, 10);
  const mode = MODES_PAIE.includes(b.mode) ? b.mode : 'especes';
  const motif = String(b.motif || '').trim().slice(0, 200);
  // Le total des avances en cours ne doit pas dépasser trois fois le salaire mensuel (garde-fou ; professeurs exclus).
  if (emp.mode_paiement !== 'horaire' && nombre(emp.salaire) > 0) {
    const ex = await pool.query(
      `SELECT COALESCE(SUM(montant - rembourse), 0) AS s FROM finance_avances WHERE personnel_id::text = $1::text AND statut = 'en_cours'`, [String(emp.id)]);
    if (nombre(ex.rows[0].s) + montant > 3 * nombre(emp.salaire)) {
      return res.status(400).json({ success: false, message: `Avances trop élevées : le total des avances en cours ne peut pas dépasser 3 mois de salaire (${3 * nombre(emp.salaire)} FCFA).` });
    }
  }
  const nom = nomEmploye(emp);
  const dep = await pool.query(
    `INSERT INTO finance_depenses (etablissement_id, libelle, categorie, montant, date_depense, beneficiaire, created_by, mode, observation, reference)
     VALUES ($1,$2,'salaires',$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [req.etablissementId, `Avance sur salaire - ${nom}`, montant, date, nom, qui(req), mode, motif || 'Avance sur salaire', `AVANCE-${emp.matricule || emp.id}-${date}`]);
  const r = await pool.query(
    `INSERT INTO finance_avances (etablissement_id, personnel_id, montant, date_avance, motif, mensualites, premier_mois, statut, depense_id, created_by)
     VALUES ($1::text,$2::text,$3,$4,$5,$6,$7,'en_cours',$8::text,$9) RETURNING id`,
    [String(req.etablissementId), String(emp.id), montant, date, motif, mens, premier, String(dep.rows[0].id), await nomUtilisateur(req)]);
  res.status(201).json({ success: true, id: r.rows[0].id, mensualite: Math.ceil(montant / mens), premier_mois: premier });
});
const annulerAvance = wrap('annulerAvance', async (req, res) => {
  const r = await pool.query(`SELECT * FROM finance_avances WHERE id::text = $1::text AND etablissement_id::text = $2::text`, [req.params.id, String(req.etablissementId)]);
  const a = r.rows[0];
  if (!a) return res.status(404).json({ success: false, message: 'Avance introuvable.' });
  if (a.statut !== 'en_cours' || nombre(a.rembourse) > 0) {
    return res.status(400).json({ success: false, message: 'Seule une avance sans aucun remboursement peut être annulée.' });
  }
  await pool.query(`UPDATE finance_avances SET statut = 'annule' WHERE id = $1`, [a.id]);
  if (a.depense_id) await pool.query(`DELETE FROM finance_depenses WHERE id::text = $1::text AND etablissement_id::text = $2::text`, [String(a.depense_id), String(req.etablissementId)]).catch(() => {});
  res.json({ success: true });
});

// ═══ CONGÉS ═════════════════════════════════════════════════════════════════
const TYPES_CONGE = ['paye', 'maladie', 'sans_solde'];
const conge = (r) => ({
  id: r.id, personnel_id: r.personnel_id, nom: r.nom ? `${r.prenoms || ''} ${r.nom}`.trim() : '', matricule: r.matricule || '',
  type: r.type, date_debut: jour(r.date_debut), date_fin: jour(r.date_fin), jours: Number(r.jours) || 0, motif: r.motif || '', statut: r.statut,
});
const getConges = wrap('getConges', async (req, res) => {
  const etab = String(req.etablissementId);
  const p = [etab];
  let filtre = '';
  if (req.query.personnel_id) { p.push(String(req.query.personnel_id)); filtre = ` AND c.personnel_id::text = $${p.length}::text`; }
  const r = await pool.query(
    `SELECT c.*, e.nom, e.prenoms, e.matricule FROM finance_conges c LEFT JOIN finance_personnel e ON e.id::text = c.personnel_id::text
     WHERE c.etablissement_id::text = $1::text${filtre} ORDER BY c.date_debut DESC, c.id DESC LIMIT 300`, p);
  const data = r.rows.map(conge);
  // Solde de congés payés de l'année en cours, par employé.
  const annee = String(new Date().getUTCFullYear());
  const pris = {};
  for (const c of data) if (c.statut === 'valide' && c.type === 'paye' && c.date_debut && c.date_debut.startsWith(annee)) pris[String(c.personnel_id)] = (pris[String(c.personnel_id)] || 0) + c.jours;
  const emp = await pool.query(`SELECT id FROM finance_personnel WHERE etablissement_id::text = $1::text AND statut = 'actif'`, [etab]);
  const soldes = {};
  for (const e of emp.rows) soldes[String(e.id)] = { droit: JOURS_CONGES_ANNUELS, pris: pris[String(e.id)] || 0, reste: JOURS_CONGES_ANNUELS - (pris[String(e.id)] || 0) };
  const auj = new Date().toISOString().slice(0, 10);
  res.json({ success: true, data, soldes, annee,
    resume: { en_cours: data.filter((c) => c.statut === 'valide' && c.date_debut <= auj && c.date_fin >= auj).length, a_venir: data.filter((c) => c.statut === 'valide' && c.date_debut > auj).length } });
});
const creerConge = wrap('creerConge', async (req, res) => {
  const b = req.body || {};
  const emp = await trouverEmploye(req, b.personnel_id);
  if (!emp) return res.status(404).json({ success: false, message: 'Employé introuvable.' });
  if (!TYPES_CONGE.includes(b.type)) return res.status(400).json({ success: false, message: 'Type de congé invalide.' });
  if (!dateValide(b.date_debut) || !dateValide(b.date_fin) || b.date_fin < b.date_debut) {
    return res.status(400).json({ success: false, message: 'Dates invalides : la fin doit être après le début.' });
  }
  const jours = joursEntre(b.date_debut, b.date_fin);
  if (jours > 366) return res.status(400).json({ success: false, message: 'Durée trop longue.' });
  const chevauche = await pool.query(
    `SELECT 1 FROM finance_conges WHERE personnel_id::text = $1::text AND statut = 'valide' AND date_debut <= $3 AND date_fin >= $2 LIMIT 1`,
    [String(emp.id), b.date_debut, b.date_fin]);
  if (chevauche.rows.length) return res.status(400).json({ success: false, message: 'Cet employé a déjà un congé sur une partie de ces dates.' });
  const r = await pool.query(
    `INSERT INTO finance_conges (etablissement_id, personnel_id, type, date_debut, date_fin, jours, motif, statut, created_by)
     VALUES ($1::text,$2::text,$3,$4,$5,$6,$7,'valide',$8) RETURNING id`,
    [String(req.etablissementId), String(emp.id), b.type, b.date_debut, b.date_fin, jours, String(b.motif || '').trim().slice(0, 200), await nomUtilisateur(req)]);
  let avertissement = null;
  if (b.type === 'paye') {
    const annee = b.date_debut.slice(0, 4);
    const pris = await pool.query(
      `SELECT COALESCE(SUM(jours), 0) AS s FROM finance_conges WHERE personnel_id::text = $1::text AND statut = 'valide' AND type = 'paye' AND date_debut::text LIKE $2`,
      [String(emp.id), `${annee}%`]);
    const reste = JOURS_CONGES_ANNUELS - nombre(pris.rows[0].s);
    if (reste < 0) avertissement = `Attention : ${nomEmploye(emp)} dépasse son droit de ${JOURS_CONGES_ANNUELS} jours de congé payé pour ${annee} (${-reste} jour(s) en trop).`;
  }
  const retenueEstimee = b.type === 'sans_solde' && emp.mode_paiement !== 'horaire' ? Math.round(jours * nombre(emp.salaire) / 30) : 0;
  res.status(201).json({ success: true, id: r.rows[0].id, jours, avertissement, retenue_estimee: retenueEstimee });
});
const annulerConge = wrap('annulerConge', async (req, res) => {
  const r = await pool.query(`UPDATE finance_conges SET statut = 'annule' WHERE id::text = $1::text AND etablissement_id::text = $2::text AND statut = 'valide' RETURNING id`,
    [req.params.id, String(req.etablissementId)]);
  if (!r.rows.length) return res.status(404).json({ success: false, message: 'Congé introuvable.' });
  res.json({ success: true });
});

// ═══ ÉVALUATIONS ════════════════════════════════════════════════════════════
const CRITERES = ['ponctualite', 'assiduite', 'qualite', 'relations', 'initiative'];
function appreciation(m) {
  if (m >= 16) return 'Excellent';
  if (m >= 14) return 'Très bien';
  if (m >= 12) return 'Bien';
  if (m >= 10) return 'Passable';
  return 'Insuffisant';
}
const evaluation = (r) => {
  let criteres = r.criteres;
  if (typeof criteres === 'string') { try { criteres = JSON.parse(criteres); } catch (e) { criteres = {}; } }
  return {
    id: r.id, personnel_id: r.personnel_id, nom: r.nom ? `${r.prenoms || ''} ${r.nom}`.trim() : '', matricule: r.matricule || '',
    periode: r.periode, date_eval: jour(r.date_eval), criteres: criteres || {}, moyenne: nombre(r.moyenne),
    appreciation: r.appreciation, commentaire: r.commentaire || '', evaluateur: r.evaluateur || '',
  };
};
const getEvaluations = wrap('getEvaluations', async (req, res) => {
  const p = [String(req.etablissementId)];
  let filtre = '';
  if (req.query.personnel_id) { p.push(String(req.query.personnel_id)); filtre = ` AND v.personnel_id::text = $${p.length}::text`; }
  const r = await pool.query(
    `SELECT v.*, e.nom, e.prenoms, e.matricule FROM finance_evaluations v LEFT JOIN finance_personnel e ON e.id::text = v.personnel_id::text
     WHERE v.etablissement_id::text = $1::text${filtre} ORDER BY v.date_eval DESC, v.id DESC LIMIT 300`, p);
  const data = r.rows.map(evaluation);
  const moy = data.length ? Math.round(data.reduce((t, x) => t + x.moyenne, 0) / data.length * 100) / 100 : 0;
  res.json({ success: true, data, resume: { total: data.length, moyenne: moy, excellents: data.filter((x) => x.moyenne >= 16).length, insuffisants: data.filter((x) => x.moyenne < 10).length } });
});
const creerEvaluation = wrap('creerEvaluation', async (req, res) => {
  const b = req.body || {};
  const emp = await trouverEmploye(req, b.personnel_id);
  if (!emp) return res.status(404).json({ success: false, message: 'Employé introuvable.' });
  const criteres = {};
  for (const k of CRITERES) {
    const v = Number(String(b.criteres?.[k] ?? '').replace(',', '.'));
    if (!Number.isFinite(v) || v < 0 || v > 20) return res.status(400).json({ success: false, message: 'Chaque critère doit être noté entre 0 et 20.' });
    criteres[k] = Math.round(v * 100) / 100;
  }
  const moyenne = Math.round(CRITERES.reduce((t, k) => t + criteres[k], 0) / CRITERES.length * 100) / 100;
  const date = dateValide(b.date_eval) ? b.date_eval : new Date().toISOString().slice(0, 10);
  const periode = `${date.slice(0, 4)}-T${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
  const r = await pool.query(
    `INSERT INTO finance_evaluations (etablissement_id, personnel_id, periode, date_eval, criteres, moyenne, appreciation, commentaire, evaluateur)
     VALUES ($1::text,$2::text,$3,$4,$5::jsonb,$6,$7,$8,$9) RETURNING id`,
    [String(req.etablissementId), String(emp.id), periode, date, JSON.stringify(criteres), moyenne, appreciation(moyenne), String(b.commentaire || '').trim().slice(0, 500), await nomUtilisateur(req)]);
  res.status(201).json({ success: true, id: r.rows[0].id, moyenne, appreciation: appreciation(moyenne), periode });
});
const supprimerEvaluation = wrap('supprimerEvaluation', async (req, res) => {
  const r = await pool.query(`DELETE FROM finance_evaluations WHERE id::text = $1::text AND etablissement_id::text = $2::text RETURNING id`, [req.params.id, String(req.etablissementId)]);
  if (!r.rows.length) return res.status(404).json({ success: false, message: 'Évaluation introuvable.' });
  res.json({ success: true });
});

module.exports = { getAvances, creerAvance, annulerAvance, getConges, creerConge, annulerConge, getEvaluations, creerEvaluation, supprimerEvaluation };
