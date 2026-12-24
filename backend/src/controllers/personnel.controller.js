// backend/src/controllers/personnel.controller.js
// Personnel & Salaires : employés (administration, professeurs, vigiles et ménagères),
// calcul mensuel des salaires et versement (chaque versement crée une dépense « salaires »).
const pool = require('../config/db');
const { retenuesAuto, imputerRemboursement } = require('../services/personnel.rh');

const wrap = (nom, fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    console.error(`[personnel.${nom}]`, e);
    res.status(500).json({ success: false, message: 'Erreur serveur (personnel). Les tables du personnel existent-elles ?' });
  }
};
const nombre = (v) => Number(v) || 0;
const qui = (req) => String(req.user?.email || req.user?.nom || req.user?.id || '');
const CATEGORIES = ['administration', 'professeur', 'vigile_menagere'];
const MODES_PAIE = ['especes', 'virement', 'orange_money', 'moov_money', 'wave', 'cheque'];
const moisValide = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
const moisCourant = () => new Date().toISOString().slice(0, 7);
const jour = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

const employe = (r) => ({
  id: r.id, matricule: r.matricule, nom: r.nom, prenoms: r.prenoms || '', categorie: r.categorie, poste: r.poste || '',
  service: r.service || '', telephone: r.telephone || '', email: r.email || '', date_recrutement: jour(r.date_recrutement),
  mode_paiement: r.mode_paiement, salaire: nombre(r.salaire), statut: r.statut,
});
const ligne = (r) => ({
  id: r.id, personnel_id: r.personnel_id, mois: r.mois, heures: nombre(r.heures), jours_absence: Number(r.jours_absence) || 0,
  base: nombre(r.base), primes: nombre(r.primes), retenues: nombre(r.retenues), brut: nombre(r.brut), net: nombre(r.net),
  retenue_avances: nombre(r.retenue_avances), retenue_conges: nombre(r.retenue_conges),
  retenues_total: nombre(r.retenues) + nombre(r.retenue_avances) + nombre(r.retenue_conges),
  observation: r.observation || '', statut: r.statut, paye_le: r.paye_le || null, mode: r.mode || null,
});

function nettoyer(b) {
  const categorie = CATEGORIES.includes(b.categorie) ? b.categorie : 'administration';
  return {
    nom: String(b.nom || '').trim().slice(0, 80),
    prenoms: String(b.prenoms || '').trim().slice(0, 80),
    categorie,
    poste: String(b.poste || '').trim().slice(0, 80),
    service: String(b.service || '').trim().slice(0, 80),
    telephone: String(b.telephone || '').trim().slice(0, 30),
    email: String(b.email || '').trim().slice(0, 120),
    date_recrutement: /^\d{4}-\d{2}-\d{2}$/.test(String(b.date_recrutement || '')) ? b.date_recrutement : null,
    mode_paiement: categorie === 'professeur' ? 'horaire' : 'mensuel', // règle de l'établissement
    salaire: Math.max(0, nombre(b.salaire)),
    statut: b.statut === 'inactif' ? 'inactif' : 'actif',
  };
}


// ── Comptes existants (administrateurs et professeurs) → personnel ──────────
const LIBELLES_ROLES = {
  super_admin: ['Super administrateur', 'Direction'], resp_finance: ['Responsable Finance', 'Finance'], responsable_finance: ['Responsable Finance', 'Finance'],
  finance: ['Responsable Finance', 'Finance'], caissier: ['Caissier', 'Finance'], caisse: ['Caissier', 'Finance'], comptable: ['Comptable', 'Finance'],
  comptabilite: ['Comptable', 'Finance'], scolarite: ['Responsable scolarité', 'Scolarité'], examens: ['Responsable examens', 'Examens'],
  secretariat: ['Secrétariat', 'Administration'], communication: ['Responsable communication', 'Communication'], cycle: ['Responsable de cycle', 'Pédagogie'],
  cantiniere: ['Cantinière', 'Cantine'], pedagogique: ['Responsable pédagogique', 'Pédagogie'], responsable_pedagogique: ['Responsable pédagogique', 'Pédagogie'],
};
function libelleRole(sub) {
  const k = String(sub || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (LIBELLES_ROLES[k]) return LIBELLES_ROLES[k];
  if (!k) return ['Administrateur', 'Administration'];
  const t = k.replace(/_/g, ' ');
  return [t.charAt(0).toUpperCase() + t.slice(1), 'Administration'];
}
async function comptesAImporter(etab) {
  const r = await pool.query(
    `SELECT u.id::text AS uid, u.nom, u.prenoms, u.email, u.tel, u.role, u.admin_sub_role, u.domaine
     FROM users u
     WHERE u.etablissement_id = $1 AND u.role IN ('admin', 'professeur') AND COALESCE(u.statut, 'actif') = 'actif'
       AND NOT EXISTS (SELECT 1 FROM finance_personnel p WHERE p.etablissement_id = $1 AND p.user_id = u.id::text)
     ORDER BY u.role, u.nom`, [etab]);
  return r.rows;
}
const importerComptes = wrap('importerComptes', async (req, res) => {
  const etab = req.etablissementId;
  let comptes;
  try { comptes = await comptesAImporter(etab); }
  catch (e) { return res.status(500).json({ success: false, message: "Impossible de lire les comptes (la colonne user_id existe-t-elle ? SQL à exécuter dans Supabase)." }); }
  const m = await pool.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(matricule, '\\D', '', 'g'), '')::int), 0) AS n FROM finance_personnel WHERE etablissement_id = $1`, [etab]);
  let n = Number(m.rows[0].n) || 0;
  let crees = 0;
  for (const u of comptes) {
    n += 1;
    const prof = u.role === 'professeur';
    const [poste, service] = prof ? ['Professeur', u.domaine || 'Pédagogie'] : libelleRole(u.admin_sub_role);
    await pool.query(
      `INSERT INTO finance_personnel (etablissement_id, matricule, nom, prenoms, categorie, poste, service, telephone, email, mode_paiement, salaire, statut, created_by, user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,'actif',$11,$12)`,
      [etab, `EMP-${String(n).padStart(3, '0')}`, String(u.nom || '').trim() || '—', String(u.prenoms || '').trim(),
        prof ? 'professeur' : 'administration', poste, service, String(u.tel || ''), String(u.email || ''), prof ? 'horaire' : 'mensuel', qui(req), u.uid]);
    crees += 1;
  }
  res.json({ success: true, importes: crees });
});

const getPersonnel = wrap('getPersonnel', async (req, res) => {
  const etab = req.etablissementId;
  const mois = moisValide(req.query.mois) ? req.query.mois : moisCourant();
  const [emp, sal] = await Promise.all([
    pool.query('SELECT * FROM finance_personnel WHERE etablissement_id = $1 ORDER BY nom, prenoms', [etab]),
    pool.query(`SELECT s.*, p.salaire AS taux FROM finance_salaires s JOIN finance_personnel p ON p.id = s.personnel_id
                WHERE s.etablissement_id = $1 AND s.mois = $2`, [etab, mois])]);
  const aImporter = await comptesAImporter(etab).then((l) => l.length).catch(() => 0);
  const employes = emp.rows.map(employe);
  const actifs = employes.filter((e) => e.statut === 'actif');
  const lignes = sal.rows.map(ligne);
  const estimee = lignes.length === 0;
  const masse = estimee
    ? actifs.filter((e) => e.mode_paiement === 'mensuel').reduce((s, e) => s + e.salaire, 0)
    : lignes.reduce((s, l) => s + l.net, 0);
  res.json({
    success: true, mois, employes,
    kpis: {
      total: employes.length, actifs: actifs.length, masse_mois: masse, masse_estimee: estimee,
      absences_mois: lignes.reduce((s, l) => s + l.jours_absence, 0),
      primes_mois: lignes.reduce((s, l) => s + l.primes, 0),
      nb_calcules: lignes.filter((l) => l.statut === 'calcule').length,
      nb_payes: lignes.filter((l) => l.statut === 'paye').length,
      a_importer: aImporter,
    },
  });
});

const creerEmploye = wrap('creerEmploye', async (req, res) => {
  const e = nettoyer(req.body || {});
  if (!e.nom) return res.status(400).json({ success: false, message: 'Le nom est obligatoire.' });
  if (!e.poste) return res.status(400).json({ success: false, message: 'Le poste est obligatoire.' });
  const etab = req.etablissementId;
  const m = await pool.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(matricule, '\\D', '', 'g'), '')::int), 0) AS n FROM finance_personnel WHERE etablissement_id = $1`, [etab]);
  const matricule = `EMP-${String((Number(m.rows[0].n) || 0) + 1).padStart(3, '0')}`;
  const r = await pool.query(
    `INSERT INTO finance_personnel (etablissement_id, matricule, nom, prenoms, categorie, poste, service, telephone, email, date_recrutement, mode_paiement, salaire, statut, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [etab, matricule, e.nom, e.prenoms, e.categorie, e.poste, e.service, e.telephone, e.email, e.date_recrutement, e.mode_paiement, e.salaire, e.statut, qui(req)]);
  res.status(201).json({ success: true, employe: employe(r.rows[0]) });
});

const modifierEmploye = wrap('modifierEmploye', async (req, res) => {
  const e = nettoyer(req.body || {});
  if (!e.nom || !e.poste) return res.status(400).json({ success: false, message: 'Nom et poste obligatoires.' });
  const r = await pool.query(
    `UPDATE finance_personnel SET nom=$3, prenoms=$4, categorie=$5, poste=$6, service=$7, telephone=$8, email=$9, date_recrutement=$10,
            mode_paiement=$11, salaire=$12, statut=$13
     WHERE id = $1 AND etablissement_id = $2 RETURNING *`,
    [req.params.id, req.etablissementId, e.nom, e.prenoms, e.categorie, e.poste, e.service, e.telephone, e.email, e.date_recrutement, e.mode_paiement, e.salaire, e.statut]);
  if (!r.rows.length) return res.status(404).json({ success: false, message: 'Employé introuvable.' });
  res.json({ success: true, employe: employe(r.rows[0]) });
});

const supprimerEmploye = wrap('supprimerEmploye', async (req, res) => {
  const etab = req.etablissementId;
  const s = await pool.query('SELECT 1 FROM finance_salaires WHERE personnel_id = $1 AND etablissement_id = $2 LIMIT 1', [req.params.id, etab]);
  if (s.rows.length) {
    await pool.query(`UPDATE finance_personnel SET statut = 'inactif' WHERE id = $1 AND etablissement_id = $2`, [req.params.id, etab]);
    return res.json({ success: true, desactive: true });
  }
  await pool.query('DELETE FROM finance_personnel WHERE id = $1 AND etablissement_id = $2', [req.params.id, etab]);
  res.json({ success: true, desactive: false });
});

const getSalairesEmploye = wrap('getSalairesEmploye', async (req, res) => {
  const r = await pool.query(
    'SELECT * FROM finance_salaires WHERE personnel_id = $1 AND etablissement_id = $2 ORDER BY mois DESC LIMIT 36', [req.params.id, req.etablissementId]);
  res.json({ success: true, data: r.rows.map(ligne) });
});

// Toutes les lignes d'un mois : une par employé actif (ligne vide si le salaire n'est pas encore calculé).
const getSalairesMois = wrap('getSalairesMois', async (req, res) => {
  const mois = moisValide(req.params.mois) ? req.params.mois : moisCourant();
  const etab = req.etablissementId;
  const [emp, sal] = await Promise.all([
    pool.query(`SELECT * FROM finance_personnel WHERE etablissement_id = $1 AND (statut = 'actif' OR id IN (SELECT personnel_id FROM finance_salaires WHERE mois = $2 AND etablissement_id = $1)) ORDER BY categorie, nom`, [etab, mois]),
    pool.query('SELECT * FROM finance_salaires WHERE etablissement_id = $1 AND mois = $2', [etab, mois])]);
  const parEmp = new Map(sal.rows.map((r) => [String(r.personnel_id), ligne(r)]));
  const auto = await retenuesAuto(etab, mois, emp.rows);
  const lignes = emp.rows.map((r) => {
    const l = parEmp.get(String(r.id)) || { id: null, personnel_id: r.id, mois, heures: 0, jours_absence: 0, base: 0, primes: 0, retenues: 0, retenue_avances: 0, retenue_conges: 0, retenues_total: 0, brut: 0, net: 0, observation: '', statut: null };
    if (l.statut !== 'paye') {
      // Avances à rembourser et congés sans solde : calculés automatiquement pour les salaires non versés.
      const a = auto.get(String(r.id)) || { avances: 0, conges: 0 };
      l.retenue_avances = a.avances; l.retenue_conges = a.conges;
      l.retenues_total = l.retenues + a.avances + a.conges;
    }
    return { employe: employe(r), ligne: l };
  });
  res.json({ success: true, mois, lignes });
});

const enregistrerSalaires = wrap('enregistrerSalaires', async (req, res) => {
  const mois = req.params.mois;
  if (!moisValide(mois)) return res.status(400).json({ success: false, message: 'Mois invalide.' });
  const lignes = Array.isArray(req.body?.lignes) ? req.body.lignes : [];
  const etab = req.etablissementId;
  let n = 0; let ignorees = 0;
  const tous = await pool.query('SELECT * FROM finance_personnel WHERE etablissement_id = $1', [etab]);
  const auto = await retenuesAuto(etab, mois, tous.rows);
  for (const l of lignes) {
    const p = await pool.query('SELECT * FROM finance_personnel WHERE id = $1 AND etablissement_id = $2', [l.personnel_id, etab]);
    const emp = p.rows[0];
    if (!emp) continue;
    const ex = await pool.query('SELECT statut FROM finance_salaires WHERE personnel_id = $1 AND mois = $2', [emp.id, mois]);
    if (ex.rows[0]?.statut === 'paye') { ignorees += 1; continue; }
    const heures = Math.max(0, nombre(l.heures));
    const base = emp.mode_paiement === 'horaire' ? Math.round(heures * nombre(emp.salaire)) : nombre(emp.salaire);
    const primes = Math.max(0, nombre(l.primes));
    const retenues = Math.max(0, nombre(l.retenues));
    const a = auto.get(String(emp.id)) || { avances: 0, conges: 0 };
    const brut = base + primes;
    const net = Math.max(0, brut - retenues - a.avances - a.conges);
    await pool.query(
      `INSERT INTO finance_salaires (etablissement_id, personnel_id, mois, heures, jours_absence, base, primes, retenues, retenue_avances, retenue_conges, brut, net, observation, statut, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'calcule',$14)
       ON CONFLICT (personnel_id, mois) DO UPDATE SET heures = EXCLUDED.heures, jours_absence = EXCLUDED.jours_absence, base = EXCLUDED.base,
         primes = EXCLUDED.primes, retenues = EXCLUDED.retenues, retenue_avances = EXCLUDED.retenue_avances, retenue_conges = EXCLUDED.retenue_conges,
         brut = EXCLUDED.brut, net = EXCLUDED.net, observation = EXCLUDED.observation`,
      [etab, emp.id, mois, heures, Math.max(0, Math.round(nombre(l.jours_absence))), base, primes, retenues, a.avances, a.conges, brut, net, String(l.observation || '').slice(0, 200), qui(req)]);
    n += 1;
  }
  res.json({ success: true, enregistres: n, ignores: ignorees });
});

// Verse les salaires « calculés » du mois : une dépense « salaires » par employé.
const verserSalaires = wrap('verserSalaires', async (req, res) => {
  const mois = req.params.mois;
  if (!moisValide(mois)) return res.status(400).json({ success: false, message: 'Mois invalide.' });
  const mode = MODES_PAIE.includes(req.body?.mode) ? req.body.mode : 'especes';
  const etab = req.etablissementId;
  const r = await pool.query(
    `SELECT s.*, p.nom, p.prenoms, p.matricule FROM finance_salaires s JOIN finance_personnel p ON p.id = s.personnel_id
     WHERE s.etablissement_id = $1 AND s.mois = $2 AND s.statut = 'calcule' AND s.net > 0`, [etab, mois]);
  if (!r.rows.length) return res.status(400).json({ success: false, message: "Aucun salaire à verser pour ce mois (calcule-les d'abord)." });
  let total = 0;
  for (const s of r.rows) {
    const nom = `${s.prenoms || ''} ${s.nom}`.trim();
    const d = await pool.query(
      `INSERT INTO finance_depenses (etablissement_id, libelle, categorie, montant, date_depense, beneficiaire, created_by, mode, observation, reference)
       VALUES ($1,$2,'salaires',$3,CURRENT_DATE,$4,$5,$6,$7,$8) RETURNING id`,
      [etab, `Salaire ${mois} - ${nom}`, nombre(s.net), nom, qui(req), mode, 'Versement de salaire', `SAL-${mois}-${s.matricule}`]);
    await pool.query(`UPDATE finance_salaires SET statut = 'paye', paye_le = NOW(), mode = $2, depense_id = $3 WHERE id = $1`, [s.id, mode, d.rows[0].id]);
    // Avance remboursée par ce salaire (jamais plus que ce que le salaire a réellement couvert).
    const rembourse = Math.min(nombre(s.retenue_avances), Math.max(0, nombre(s.brut) - nombre(s.retenues) - nombre(s.retenue_conges)));
    if (rembourse > 0) await imputerRemboursement(etab, s.personnel_id, rembourse);
    total += nombre(s.net);
  }
  res.json({ success: true, verses: r.rows.length, total });
});

module.exports = { importerComptes, getPersonnel, creerEmploye, modifierEmploye, supprimerEmploye, getSalairesEmploye, getSalairesMois, enregistrerSalaires, verserSalaires };
