// backend/src/controllers/finances.controller.js
// Module FINANCES : grille tarifaire, encaissement, impayés, relances,
// blocage des notes, dépenses, rapport.
//
// PAIEMENT EN LIGNE : tout passe par getProvider() (services/paiement.service).
// Le jour où tu obtiens l'API Orange Money, tu ne modifies QUE ce service
// (méthodes initier / confirmer, et éventuellement traiterWebhook) : rien ici.

const pool = require('../config/db');
const { getProvider, OPERATEURS } = require('../services/paiement.service');
const { envoyerNotificationAuto } = require('./notifications.controller');
const { envoyerSMS } = require('../services/sms.service');
const { grilleApplicable, calculerSituation, numeroRecu, dateISO, enLettres } = require('../services/finances.calcul');
const { capacitesDe, sousRoleDe, TOUS } = require('../middleware/finance.access');

const LABELS_MODE = {
  especes: 'Espèces', virement: 'Virement bancaire', cheque: 'Chèque',
  orange_money: 'Orange Money', moov_money: 'Moov Money', wave: 'Wave', mtn_momo: 'MTN MoMo',
};
const MOBILES = ['orange_money', 'moov_money', 'wave', 'mtn_momo'];
const MODES_MANUELS = ['especes', 'virement', 'cheque', 'orange_money', 'moov_money', 'wave', 'mtn_momo'];
const CATEGORIES_DEPENSES = ['pedagogique', 'materiel', 'fournitures', 'entretien', 'charges', 'transport', 'autre',
  'salaires', 'loyer', 'maintenance', 'eau_electricite', 'communication'];

// La couche DB (Supabase execute_sql) n'accepte pas BEGIN/COMMIT/ROLLBACK :
// on exécute les requêtes directement et on nettoie à la main en cas d'échec.
async function connecter() {
  return {
    query: (sql, params) => (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;?\s*$/i.test(sql) ? Promise.resolve({ rows: [] }) : pool.query(sql, params)),
    release: () => {},
  };
}

const wrap = (nom, fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    console.error(`[finances.${nom}]`, e);
    res.status(500).json({ success: false, message: 'Erreur serveur (finances).' });
  }
};
const nombre = (v) => Number(v) || 0;

// Droits : ils viennent du SOUS-RÔLE (voir middleware/finance.access.js).
// req.capacites est rempli par exiger() sur les routes protégées.
const estAdmin = (req) => (req.capacites || []).includes('clotures');
const jourValide = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : new Date().toISOString().slice(0, 10));
const qui = (req) => String(req.user?.email || req.user?.nom || req.user?.id || '');

// ── Année académique ────────────────────────────────────────────────────────
function anneeParDefaut() {
  const d = new Date(); const y = d.getFullYear();
  return d.getMonth() >= 8 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}
async function anneeCourante(req) {
  if (req.query?.annee) return String(req.query.annee);
  const r = await pool.query(
    `SELECT annee_academique FROM finance_grilles
     WHERE etablissement_id = $1 AND actif = TRUE ORDER BY annee_academique DESC LIMIT 1`,
    [req.etablissementId]);
  return r.rows[0]?.annee_academique || anneeParDefaut();
}
function fenetreAnnee(annee) {
  const m = String(annee).match(/(\d{4})\D+(\d{4})/);
  const y1 = m ? Number(m[1]) : new Date().getFullYear();
  const y2 = m ? Number(m[2]) : y1 + 1;
  return { du: `${y1}-09-01`, au: `${y2}-08-31` };
}

// ── Chargements groupés ─────────────────────────────────────────────────────
async function chargerGrilles(etab, annee) {
  const g = await pool.query(
    `SELECT * FROM finance_grilles WHERE etablissement_id = $1 AND annee_academique = $2
     ORDER BY type, domaine NULLS FIRST, niveau NULLS FIRST, id`, [etab, annee]);
  if (!g.rows.length) return [];
  const t = await pool.query(
    `SELECT * FROM finance_tranches WHERE grille_id = ANY($1::int[]) ORDER BY grille_id, numero`,
    [g.rows.map((x) => x.id)]);
  return g.rows.map((x) => ({ ...x, montant_total: nombre(x.montant_total), frais_inscription: nombre(x.frais_inscription),
    tranches: t.rows.filter((y) => y.grille_id === x.id).map((y) => ({ ...y, montant: nombre(y.montant), echeance: dateISO(y.echeance) })) }));
}

const SQL_ETUDIANTS = `
  SELECT e.id, e.user_id, e.etablissement_id, e.matricule, e.nom, e.prenoms, e.filiere_id, e.filiere_nom,
         e.niveau, e.tel_parent, e.photo_carte_url, f.domaine
  FROM etudiants e LEFT JOIN filieres f ON f.id = e.filiere_id`;

async function totauxParEtudiant(etab, annee) {
  const [rem, ver, blo, rel] = await Promise.all([
    pool.query(`SELECT etudiant_id::text AS k, SUM(montant) AS s FROM finance_remises
                WHERE etablissement_id = $1 AND annee_academique = $2 GROUP BY etudiant_id`, [etab, annee]),
    pool.query(`SELECT etudiant_id::text AS k, SUM(montant) AS s FROM finance_versements
                WHERE etablissement_id = $1 AND annee_academique = $2 AND statut = 'reussi' GROUP BY etudiant_id`, [etab, annee]),
    pool.query(`SELECT etudiant_id::text AS k, motif FROM finance_blocages WHERE etablissement_id = $1 AND bloque = TRUE`, [etab]),
    pool.query(`SELECT etudiant_id::text AS k, MAX(created_at) AS d FROM finance_relances
                WHERE etablissement_id = $1 GROUP BY etudiant_id`, [etab]),
  ]);
  const m = (rows, f) => Object.fromEntries(rows.map((r) => [r.k, f(r)]));
  // Affectés de l'État : aucun frais, aucun impayé (table absente avant la migration : personne n'est exonéré).
  let aff = { rows: [] };
  try { aff = await pool.query('SELECT etudiant_id::text AS k FROM finance_affectes WHERE etablissement_id = $1', [etab]); } catch (e) { /* table absente */ }
  return { remises: m(rem.rows, (r) => nombre(r.s)), paye: m(ver.rows, (r) => nombre(r.s)),
    blocages: m(blo.rows, (r) => r.motif || ''), relances: m(rel.rows, (r) => r.d), affectes: m(aff.rows, () => true) };
}

function situationPour(etu, grilles, tot) {
  const k = String(etu.id);
  const affecte = !!(tot.affectes && tot.affectes[k]);
  const app = affecte ? [] : grilles.filter((g) => grilleApplicable(g, etu)); // affecté de l'État : rien à payer
  const s = calculerSituation({ grilles: app, remises: affecte ? 0 : (tot.remises[k] || 0), paye: tot.paye[k] || 0 });
  const fraisInsc = app.filter((g) => g.actif !== false).reduce((t, g) => t + (g.type === 'scolarite' ? nombre(g.frais_inscription) : 0), 0)
    || app.filter((g) => g.type === 'inscription' && g.actif !== false).reduce((t, g) => t + nombre(g.montant_total), 0);
  return { ...s, affecte, frais_inscription: fraisInsc, bloque: !affecte && Object.prototype.hasOwnProperty.call(tot.blocages, k),
    motif_blocage: tot.blocages[k] || null, derniere_relance: tot.relances[k] || null };
}

async function situationEtudiant(etab, etu, annee) {
  const [grilles, tot] = await Promise.all([chargerGrilles(etab, annee), totauxParEtudiant(etab, annee)]);
  return situationPour(etu, grilles, tot);
}

async function trouverEtudiant(etab, id) {
  const r = await pool.query(`${SQL_ETUDIANTS} WHERE e.id = $1 AND e.etablissement_id = $2`, [id, etab]);
  return r.rows[0] || null;
}
async function etudiantDeUser(req) {
  const r = await pool.query(`${SQL_ETUDIANTS} WHERE e.user_id = $1 AND e.etablissement_id = $2`, [req.user.id, req.etablissementId]);
  return r.rows[0] || null;
}
async function parentALEnfant(userId, etudiantId) {
  const r = await pool.query(
    `SELECT 1 FROM parents p JOIN parent_etudiants pe ON pe.parent_id = p.id
     WHERE p.user_id::text = $1 AND pe.etudiant_id = $2`, [String(userId), etudiantId]);
  return r.rows.length > 0;
}
// Étudiant concerné par la requête : l'étudiant lui-même, son parent, ou l'admin.
async function etudiantAutorise(req, etudiantId) {
  const role = req.user.role;
  if (role === 'admin' || role === 'direction') {
    // Personnel de l'administration : seulement si son sous-rôle touche aux étudiants ou aux reçus.
    const caps = await capacitesDe(req.user);
    return caps.includes('recu') || caps.includes('etudiants') ? trouverEtudiant(req.etablissementId, etudiantId) : null;
  }
  if (role === 'parent') return (await parentALEnfant(req.user.id, etudiantId)) ? trouverEtudiant(req.etablissementId, etudiantId) : null;
  const moi = await etudiantDeUser(req);
  return moi && String(moi.id) === String(etudiantId) ? moi : null;
}

// ═══ GRILLE (admin) ═════════════════════════════════════════════════════════
const getGrilles = wrap('getGrilles', async (req, res) => {
  const annee = await anneeCourante(req);
  const annees = await pool.query(
    `SELECT DISTINCT annee_academique FROM finance_grilles WHERE etablissement_id = $1 ORDER BY 1 DESC`, [req.etablissementId]);
  res.json({ success: true, annee, annees: annees.rows.map((r) => r.annee_academique),
    data: await chargerGrilles(req.etablissementId, annee) });
});

function validerGrille(b) {
  const montant = nombre(b.montant_total);
  if (!b.libelle || !String(b.libelle).trim()) return 'Le libellé est obligatoire.';
  if (!/^\d{4}\D+\d{4}$/.test(String(b.annee_academique || ''))) return "Année académique invalide (ex. 2026-2027).";
  if (!['inscription', 'scolarite', 'autre'].includes(b.type)) return 'Type invalide.';
  if (!(montant >= 0)) return 'Montant invalide.';
  const insc = nombre(b.frais_inscription);
  if (!(insc >= 0)) return "Frais d'inscription invalides.";
  if (insc > montant) return "Les frais d'inscription ne peuvent pas dépasser la scolarité totale (elle les comprend).";
  const tr = Array.isArray(b.tranches) ? b.tranches : [];
  if (tr.length) {
    const somme = tr.reduce((s, t) => s + nombre(t.montant), 0);
    if (tr.some((t) => !(nombre(t.montant) > 0))) return 'Chaque tranche doit avoir un montant positif.';
    if (somme !== montant) return `La somme des tranches (${somme}) doit être égale au montant total (${montant}).`;
  }
  return null;
}

async function ecrireGrille(client, req, id, b) {
  const params = [req.etablissementId, String(b.annee_academique), b.type, String(b.libelle).trim(),
    b.domaine || null, b.filiere_id || null, b.niveau || null, nombre(b.montant_total), b.actif !== false,
    b.type === 'scolarite' ? nombre(b.frais_inscription) : 0];
  let gid = id;
  if (id) {
    await client.query(
      `UPDATE finance_grilles SET annee_academique=$2, type=$3, libelle=$4, domaine=$5, filiere_id=$6,
              niveau=$7, montant_total=$8, actif=$9, frais_inscription=$10 WHERE id=$11 AND etablissement_id=$1`, [...params, id]);
    await client.query('DELETE FROM finance_tranches WHERE grille_id = $1', [id]);
  } else {
    const r = await client.query(
      `INSERT INTO finance_grilles (etablissement_id, annee_academique, type, libelle, domaine, filiere_id, niveau, montant_total, actif, frais_inscription)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, params);
    gid = r.rows[0].id;
  }
  let n = 1;
  try {
    for (const t of (b.tranches || [])) {
      await client.query(
        `INSERT INTO finance_tranches (grille_id, numero, libelle, montant, echeance) VALUES ($1,$2,$3,$4,$5)`,
        [gid, n, t.libelle || `Tranche ${n}`, nombre(t.montant), t.echeance || null]);
      n += 1;
    }
  } catch (e) {
    if (!id) await client.query('DELETE FROM finance_grilles WHERE id = $1', [gid]).catch(() => {});
    throw e;
  }
  return gid;
}

const enregistrerGrille = (id) => wrap('enregistrerGrille', async (req, res) => {
  const b = req.body || {};
  const err = validerGrille(b);
  if (err) return res.status(400).json({ success: false, message: err });
  const client = await connecter();
  try {
    await client.query('BEGIN');
    const gid = await ecrireGrille(client, req, id ? req.params.id : null, b);
    await client.query('COMMIT');
    res.status(id ? 200 : 201).json({ success: true, id: gid });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
});
const creerGrille = enregistrerGrille(false);
const modifierGrille = enregistrerGrille(true);

const supprimerGrille = wrap('supprimerGrille', async (req, res) => {
  await pool.query('DELETE FROM finance_grilles WHERE id = $1 AND etablissement_id = $2', [req.params.id, req.etablissementId]);
  res.json({ success: true });
});

// Résumé des relances (cartes + « Dernières relances » de la page Impayés & relances).
const getRelancesResume = wrap('getRelancesResume', async (req, res) => {
  const etab = req.etablissementId;
  const [sem, wa, rec] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS n FROM finance_relances WHERE etablissement_id = $1 AND created_at > NOW() - INTERVAL '7 days'`, [etab]),
    pool.query(`SELECT COUNT(*)::int AS n FROM finance_relances WHERE etablissement_id = $1 AND created_at > NOW() - INTERVAL '7 days' AND 'whatsapp' = ANY(canaux)`, [etab]),
    pool.query(`SELECT r.id, r.canaux, r.created_at, e.nom, e.prenoms, e.matricule
                FROM finance_relances r LEFT JOIN etudiants e ON e.id::text = r.etudiant_id::text
                WHERE r.etablissement_id = $1 ORDER BY r.created_at DESC LIMIT 30`, [etab])]);
  res.json({ success: true, semaine: sem.rows[0].n, whatsapp: wa.rows[0].n, recentes: rec.rows });
});

// Frais de réinscription par niveau (même table que le circuit de réinscription).
const getFraisReinscription = wrap('getFraisReinscription', async (req, res) => {
  const f = await pool.query('SELECT niveau, montant FROM frais_reinscription WHERE etablissement_id = $1 ORDER BY niveau', [req.etablissementId]);
  res.json({ success: true, frais: f.rows.map((x) => ({ niveau: x.niveau, montant: nombre(x.montant) })) });
});
const enregistrerFraisReinscription = wrap('enregistrerFraisReinscription', async (req, res) => {
  const liste = Array.isArray(req.body?.frais) ? req.body.frais : [];
  for (const f of liste) {
    const niveau = String(f.niveau || '').trim();
    const montant = nombre(f.montant);
    if (!niveau || !(montant >= 0)) return res.status(400).json({ success: false, message: `Montant invalide pour « ${niveau || '?'} ».` });
    await pool.query(
      `INSERT INTO frais_reinscription (etablissement_id, niveau, montant) VALUES ($1,$2,$3)
       ON CONFLICT (etablissement_id, niveau) DO UPDATE SET montant = EXCLUDED.montant, updated_at = NOW()`,
      [req.etablissementId, niveau, montant]);
  }
  res.json({ success: true });
});

// Recopie la grille d'une année vers la suivante (dates d'échéance décalées d'un an).
const dupliquerAnnee = wrap('dupliquerAnnee', async (req, res) => {
  const { de, vers } = req.body || {};
  if (!de || !vers || de === vers) return res.status(400).json({ success: false, message: 'Années invalides.' });
  const deja = await pool.query('SELECT 1 FROM finance_grilles WHERE etablissement_id=$1 AND annee_academique=$2 LIMIT 1', [req.etablissementId, vers]);
  if (deja.rows.length) return res.status(409).json({ success: false, message: `La grille ${vers} existe déjà.` });
  const source = await chargerGrilles(req.etablissementId, de);
  if (!source.length) return res.status(404).json({ success: false, message: `Aucune grille pour ${de}.` });
  const client = await connecter();
  try {
    await client.query('BEGIN');
    for (const g of source) {
      await ecrireGrille(client, req, null, { ...g, annee_academique: vers,
        tranches: g.tranches.map((t) => ({ ...t, echeance: t.echeance ? `${Number(t.echeance.slice(0, 4)) + 1}${t.echeance.slice(4)}` : null })) });
    }
    await client.query('COMMIT');
    res.status(201).json({ success: true, copiees: source.length });
  } catch (e) {
    await pool.query('DELETE FROM finance_grilles WHERE etablissement_id=$1 AND annee_academique=$2', [req.etablissementId, vers]).catch(() => {});
    throw e;
  } finally { client.release(); }
});

// ═══ ÉTUDIANTS : situations, impayés (admin) ═══════════════════════════════
const getEtudiants = wrap('getEtudiants', async (req, res) => {
  const annee = await anneeCourante(req);
  const { filiere_id, niveau, q, statut } = req.query;
  const [etus, grilles, tot] = await Promise.all([
    pool.query(`${SQL_ETUDIANTS} WHERE e.etablissement_id = $1 ORDER BY e.nom, e.prenoms`, [req.etablissementId]),
    chargerGrilles(req.etablissementId, annee), totauxParEtudiant(req.etablissementId, annee)]);
  const recherche = String(q || '').trim().toLowerCase();
  let lignes = etus.rows
    .filter((e) => !filiere_id || String(e.filiere_id) === String(filiere_id))
    .filter((e) => !niveau || String(e.niveau || '').toLowerCase() === String(niveau).toLowerCase())
    .filter((e) => !recherche || `${e.nom} ${e.prenoms} ${e.matricule}`.toLowerCase().includes(recherche))
    .map((e) => {
      const s = situationPour(e, grilles, tot);
      let depuis = null; let trancheDue = null;
      for (const l of (s.lignes || [])) {
        (l.tranches || []).forEach((t, idx) => {
          if (t.statut === 'en_retard' && t.echeance) {
            const d = t.echeance instanceof Date ? t.echeance.toISOString().slice(0, 10) : String(t.echeance).slice(0, 10);
            if (!depuis || d < depuis) { depuis = d; trancheDue = `${t.numero || idx + 1}/${(l.tranches || []).length}`; }
          }
        });
      }
      return { id: e.id, en_retard_depuis: depuis, tranche_due: trancheDue, matricule: e.matricule, nom: e.nom, prenoms: e.prenoms, filiere_nom: e.filiere_nom,
        niveau: e.niveau, tel_parent: e.tel_parent, photo_carte_url: e.photo_carte_url || null, total_du: s.net_a_payer, paye: s.paye, reste: s.reste,
        montant_en_retard: s.montant_en_retard, statut: s.statut, bloque: s.bloque, derniere_relance: s.derniere_relance, affecte: s.affecte };
    });
  if (statut === 'impayes') lignes = lignes.filter((l) => l.reste > 0);
  else if (statut) lignes = lignes.filter((l) => l.statut === statut);
  res.json({ success: true, annee, data: lignes });
});

async function detailEtudiant(etab, etu, annee) {
  const [situation, ver, rem, rel] = await Promise.all([
    situationEtudiant(etab, etu, annee),
    pool.query(`SELECT * FROM finance_versements WHERE etudiant_id = $1 AND annee_academique = $2 ORDER BY created_at DESC`, [etu.id, annee]),
    pool.query(`SELECT * FROM finance_remises WHERE etudiant_id = $1 AND annee_academique = $2 ORDER BY created_at DESC`, [etu.id, annee]),
    pool.query(`SELECT * FROM finance_relances WHERE etudiant_id = $1 ORDER BY created_at DESC LIMIT 10`, [etu.id])]);
  return {
    etudiant: { id: etu.id, matricule: etu.matricule, nom: etu.nom, prenoms: etu.prenoms, filiere_nom: etu.filiere_nom, niveau: etu.niveau, tel_parent: etu.tel_parent, photo_carte_url: etu.photo_carte_url || null },
    situation,
    versements: ver.rows.map((v) => ({ ...v, montant: nombre(v.montant), mode_label: LABELS_MODE[v.mode] || v.mode })),
    remises: rem.rows.map((r) => ({ ...r, montant: nombre(r.montant) })),
    relances: rel.rows,
  };
}

const getEtudiantDetail = wrap('getEtudiantDetail', async (req, res) => {
  const etu = await trouverEtudiant(req.etablissementId, req.params.id);
  if (!etu) return res.status(404).json({ success: false, message: 'Étudiant introuvable.' });
  res.json({ success: true, annee: await anneeCourante(req), ...(await detailEtudiant(req.etablissementId, etu, await anneeCourante(req))) });
});

// ═══ ENCAISSEMENT (admin) ═══════════════════════════════════════════════════
// Le caissier est parfois enregistré par son identifiant : on affiche son nom (ou son e-mail) à la place.
async function nomUtilisateur(valeur) {
  if (!valeur) return null;
  try {
    const r = await pool.query('SELECT nom, prenoms, email FROM users WHERE id::text = $1', [String(valeur)]);
    const u = r.rows[0];
    if (!u) return valeur;
    const complet = `${u.prenoms || ''} ${u.nom || ''}`.trim();
    return complet || u.email || valeur;
  } catch (e) { return valeur; }
}

async function creerRecu(client, versementId, annee) {
  const num = numeroRecu(annee, versementId);
  await client.query('UPDATE finance_versements SET numero_recu = $2 WHERE id = $1', [versementId, num]);
  return num;
}

const encaisser = wrap('encaisser', async (req, res) => {
  const { etudiant_id, montant, mode, reference, note } = req.body || {};
  const m = nombre(montant);
  if (!etudiant_id || !(m > 0)) return res.status(400).json({ success: false, message: 'Étudiant et montant requis.' });
  if (!MODES_MANUELS.includes(mode || 'especes')) return res.status(400).json({ success: false, message: 'Mode de paiement invalide.' });
  {
    const par = await chargerParametres(req.etablissementId);
    const mo = par.moyens.find((x) => x.cle === (mode || 'especes'));
    if (mo && mo.actif === false) return res.status(400).json({ success: false, message: `Le moyen de paiement « ${mo.label} » est désactivé dans les paramètres financiers.` });
  }
  if (['virement', 'cheque'].includes(mode) && !String(reference || '').trim()) {
    return res.status(400).json({ success: false, message: mode === 'cheque' ? 'Le numéro du chèque est obligatoire.' : 'La référence du virement est obligatoire.' });
  }
  const etu = await trouverEtudiant(req.etablissementId, etudiant_id);
  if (!etu) return res.status(404).json({ success: false, message: 'Étudiant introuvable.' });
  const annee = await anneeCourante(req);
  const avant = await situationEtudiant(req.etablissementId, etu, annee);
  if (m > avant.reste && !req.body.autoriser_excedent) {
    return res.status(409).json({ success: false, code: 'EXCEDENT',
      message: `Ce montant dépasse le reste à payer (${avant.reste} FCFA). Confirme pour enregistrer un trop-perçu.` });
  }
  // Mobile Money saisi au guichet : le paiement attend la vérification (SMS de l'opérateur) avant de compter.
  const aVerifier = req.body.a_verifier === true && MOBILES.includes(mode);
  if (aVerifier && !String(reference || '').trim()) {
    return res.status(400).json({ success: false, message: 'La référence de la transaction est obligatoire pour un paiement Mobile Money.' });
  }
  if (aVerifier) {
    const r = await pool.query(
      `INSERT INTO finance_versements (etablissement_id, etudiant_id, annee_academique, montant, mode, reference, note, statut, enregistre_par, canal)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'en_attente',$8,'caisse') RETURNING id`,
      [req.etablissementId, etu.id, annee, m, mode, String(reference).trim(), note || null, qui(req)]);
    return res.status(201).json({ success: true, en_attente: true, versement_id: r.rows[0].id });
  }
  const client = await connecter();
  let ligne;
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `INSERT INTO finance_versements (etablissement_id, etudiant_id, annee_academique, montant, mode, reference, note, statut, enregistre_par, confirmed_at, canal)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'reussi',$8,NOW(),'caisse') RETURNING *`,
      [req.etablissementId, etu.id, annee, m, mode || 'especes', reference || null, note || null, qui(req)]);
    ligne = r.rows[0];
    try { ligne.numero_recu = await creerRecu(client, ligne.id, annee); }
    catch (e) { await pool.query('DELETE FROM finance_versements WHERE id = $1', [ligne.id]).catch(() => {}); throw e; }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  notifierPaiement(etu, m).catch(() => {});
  res.status(201).json({ success: true, versement_id: ligne.id, numero_recu: ligne.numero_recu });
});

async function notifierPaiement(etu, m) {
  if (etu.etablissement_id) {
    const par = await chargerParametres(etu.etablissement_id);
    if (par.notifications.paiement_reussi.actif === false) return;
  }
  const texte = `Votre paiement de ${m} FCFA a bien été enregistré. Merci.`;
  if (etu.user_id) await envoyerNotificationAuto(etu.user_id, 'Paiement reçu', texte, 'scolarite', { tab: 'scolarite' });
}

const annulerVersement = wrap('annulerVersement', async (req, res) => {
  const motif = String(req.body?.motif || '').trim();
  if (!motif) return res.status(400).json({ success: false, message: "Le motif d'annulation est obligatoire." });
  const r = await pool.query(
    `UPDATE finance_versements SET statut='annule', motif_annulation=$3
     WHERE id=$1 AND etablissement_id=$2 AND statut='reussi' RETURNING id`, [req.params.id, req.etablissementId, motif]);
  if (!r.rows.length) return res.status(404).json({ success: false, message: 'Versement introuvable ou déjà annulé.' });
  res.json({ success: true });
});

// Reçu : données prêtes pour le PDF généré par l'application.
// 1re édition = « Original », les suivantes = « Duplicata n° x » (traçabilité des réimpressions).
const getRecu = wrap('getRecu', async (req, res) => {
  const v = await pool.query(`SELECT * FROM finance_versements WHERE id = $1 AND etablissement_id = $2`, [req.params.id, req.etablissementId]);
  const ver = v.rows[0];
  if (!ver || ver.statut !== 'reussi') return res.status(404).json({ success: false, message: 'Reçu introuvable.' });
  const etu = await etudiantAutorise(req, ver.etudiant_id);
  if (!etu) return res.status(403).json({ success: false, message: 'Accès refusé.' });
  const etab = await pool.query('SELECT nom, sigle, ville, telephone, adresse FROM etablissements WHERE id = $1', [req.etablissementId]);
  const s = await situationEtudiant(req.etablissementId, etu, ver.annee_academique);
  let nb;
  if (req.query.apercu) {
    nb = Math.max(1, nombre(ver.recu_impressions) || 0); // simple aperçu à l'écran : on ne compte pas d'impression
  } else {
    const imp = await pool.query(
      `UPDATE finance_versements SET recu_impressions = COALESCE(recu_impressions, 0) + 1 WHERE id = $1 RETURNING recu_impressions`, [ver.id]);
    nb = nombre(imp.rows[0]?.recu_impressions) || 1;
  }
  res.json({ success: true, recu: {
    numero: ver.numero_recu || numeroRecu(ver.annee_academique, ver.id), date: ver.confirmed_at || ver.created_at,
    montant: nombre(ver.montant), montant_lettres: enLettres(ver.montant),
    mode: LABELS_MODE[ver.mode] || ver.mode, reference: ver.reference || ver.transaction_id,
    caissier: ver.canal === 'caisse' ? (await nomUtilisateur(ver.enregistre_par)) : null,
    imprime_par: req.query.apercu ? null : await nomUtilisateur(req.user && (req.user.id || req.user.email)), canal: ver.canal || 'caisse',
    original: nb <= 1, duplicata_numero: nb <= 1 ? 0 : nb - 1,
    annee_academique: ver.annee_academique, etablissement: etab.rows[0] || {},
    etudiant: { nom: etu.nom, prenoms: etu.prenoms, matricule: etu.matricule, filiere: etu.filiere_nom, niveau: etu.niveau },
    total_paye: s.paye, reste: s.reste, net_a_payer: s.net_a_payer } });
});

// ═══ REMISES, BLOCAGE, RELANCES (admin) ═════════════════════════════════════
const ajouterRemise = wrap('ajouterRemise', async (req, res) => {
  const { etudiant_id, montant, motif } = req.body || {};
  if (!etudiant_id || !(nombre(montant) > 0)) return res.status(400).json({ success: false, message: 'Étudiant et montant requis.' });
  const etu = await trouverEtudiant(req.etablissementId, etudiant_id);
  if (!etu) return res.status(404).json({ success: false, message: 'Étudiant introuvable.' });
  await pool.query(
    `INSERT INTO finance_remises (etablissement_id, etudiant_id, annee_academique, montant, motif, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [req.etablissementId, etu.id, await anneeCourante(req), nombre(montant), motif || null, qui(req)]);
  res.status(201).json({ success: true });
});
const supprimerRemise = wrap('supprimerRemise', async (req, res) => {
  await pool.query('DELETE FROM finance_remises WHERE id = $1 AND etablissement_id = $2', [req.params.id, req.etablissementId]);
  res.json({ success: true });
});

const definirBlocage = wrap('definirBlocage', async (req, res) => {
  const { etudiant_ids, bloque, motif } = req.body || {};
  const ids = Array.isArray(etudiant_ids) ? etudiant_ids : [];
  if (!ids.length) return res.status(400).json({ success: false, message: 'Aucun étudiant sélectionné.' });
  const parB = await chargerParametres(req.etablissementId);
  const motifBlocage = (!motif || motif === 'Scolarité à régulariser') ? parB.blocage.message : motif;
  let n = 0;
  for (const id of ids) {
    const etu = await trouverEtudiant(req.etablissementId, id);
    if (!etu) continue;
    if (bloque === false) {
      await pool.query('DELETE FROM finance_blocages WHERE etudiant_id = $1', [etu.id]);
    } else {
      await pool.query(
        `INSERT INTO finance_blocages (etudiant_id, etablissement_id, bloque, motif, par) VALUES ($1,$2,TRUE,$3,$4)
         ON CONFLICT (etudiant_id) DO UPDATE SET bloque = TRUE, motif = EXCLUDED.motif, par = EXCLUDED.par, depuis = NOW()`,
        [etu.id, req.etablissementId, motifBlocage, qui(req)]);
    }
    n += 1;
  }
  res.json({ success: true, modifies: n });
});

function numeroWhatsApp(tel) {
  const d = String(tel || '').replace(/\D/g, '');
  if (!d) return null;
  return d.length === 8 ? `226${d}` : d;
}
const fcfa = (n) => Number(n).toLocaleString('fr-FR').replace(/ | /g, ' ');

// Relance : notification (étudiant + parent), SMS (parent), lien WhatsApp (envoi par l'admin).
// La relance est aussi enregistrée : elle apparaît sur la page « Ma scolarité » de l'étudiant et du parent.
// Adresses e-mail réelles de l'étudiant et de ses parents (les adresses factices « @sans-email » sont ignorées).
async function adressesEmail(e) {
  const r = await pool.query(
    `SELECT u.email FROM users u WHERE u.id = $1
     UNION
     SELECT u2.email FROM parents p JOIN parent_etudiants pe ON pe.parent_id = p.id JOIN users u2 ON u2.id = p.user_id WHERE pe.etudiant_id = $2`,
    [e.user_id || null, e.id]);
  const vues = new Set();
  for (const row of r.rows) {
    const m = String(row.email || '').trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m) && !/@sans-email\.scolarhub$/.test(m)) vues.add(m);
  }
  return [...vues];
}
// Envoie le rappel par e-mail avec le service d'e-mails existant (le même que « mot de passe oublié »).
async function envoyerEmailsRelance(etab, e, texte) {
  const emailService = require('../services/email.service');
  const adresses = await adressesEmail(e);
  let envoyes = 0;
  for (const to of adresses) {
    const rs = await emailService.envoyer(to, 'ScolarHub - Rappel de scolarité', {
      etablissementId: etab,
      modele: {
        titre: 'Rappel de scolarité',
        sousTitre: `${e.prenoms} ${e.nom}`,
        salutation: 'Bonjour,',
        preheader: String(texte).slice(0, 120),
        blocs: [{ type: 'p', texte }],
      },
      text: `${texte}\n\nScolarHub`,
    });
    if (rs && rs.success) envoyes += 1;
    else console.error('[relancer] email échoué :', rs && rs.error);
  }
  return envoyes;
}
const relancer = wrap('relancer', async (req, res) => {
  const { etudiant_ids, tous_impayes, canaux, message } = req.body || {};
  const choix = (Array.isArray(canaux) ? canaux : ['notification']).filter((c) => ['notification', 'sms', 'whatsapp', 'email'].includes(c));
  if (!choix.length) return res.status(400).json({ success: false, message: 'Choisis au moins un canal.' });
  const annee = await anneeCourante(req);
  const [etus, grilles, tot] = await Promise.all([
    pool.query(`${SQL_ETUDIANTS} WHERE e.etablissement_id = $1`, [req.etablissementId]),
    chargerGrilles(req.etablissementId, annee), totauxParEtudiant(req.etablissementId, annee)]);
  const ciblesIds = new Set((etudiant_ids || []).map(String));
  const cibles = etus.rows.filter((e) => tous_impayes ? situationPour(e, grilles, tot).reste > 0 : ciblesIds.has(String(e.id)));
  if (!cibles.length) return res.status(400).json({ success: false, message: 'Aucun étudiant à relancer.' });

  const bilan = { notifications: 0, sms: 0, emails: 0, whatsapp: [], ignores: 0 };
  for (const e of cibles) {
    const s = situationPour(e, grilles, tot);
    if (s.reste <= 0) { bilan.ignores += 1; continue; }
    const texte = (message && String(message).trim()) ||
      `Bonjour, il reste ${fcfa(s.reste)} FCFA de scolarité à régler pour ${e.prenoms} ${e.nom}` +
      (s.montant_en_retard > 0 ? ` (dont ${fcfa(s.montant_en_retard)} FCFA en retard)` : '') + `. Merci de passer à l'administration ou de payer depuis l'application.`;
    const faits = [];
    if (choix.includes('notification')) {
      try {
        if (e.user_id) await envoyerNotificationAuto(e.user_id, 'Rappel de scolarité', texte, 'scolarite', { tab: 'scolarite' });
        const p = await pool.query(
          `SELECT p.user_id FROM parents p JOIN parent_etudiants pe ON pe.parent_id = p.id WHERE pe.etudiant_id = $1 AND p.user_id IS NOT NULL`, [e.id]);
        for (const row of p.rows) await envoyerNotificationAuto(row.user_id, 'Rappel de scolarité', texte, 'scolarite', { tab: 'scolarite' });
        bilan.notifications += 1; faits.push('notification');
      } catch (err) { console.error('[relancer] notif', err.message); }
    }
    if (choix.includes('sms') && e.tel_parent) {
      try {
        const rs = await envoyerSMS(e.tel_parent, `ScolarHub : ${texte}`.slice(0, 300));
        if (rs && rs.success === false) console.error('[relancer] sms', rs.error);
        else { bilan.sms += 1; faits.push('sms'); }
      } catch (err) { console.error('[relancer] sms', err.message); }
    }
    if (choix.includes('email')) {
      try {
        const nb = await envoyerEmailsRelance(req.etablissementId, e, texte);
        if (nb > 0) { bilan.emails += 1; faits.push('email'); }
      } catch (err) { console.error('[relancer] email', err.message); }
    }
    if (choix.includes('whatsapp')) {
      const num = numeroWhatsApp(e.tel_parent);
      if (num) { bilan.whatsapp.push({ etudiant_id: e.id, nom: `${e.prenoms} ${e.nom}`, url: `https://wa.me/${num}?text=${encodeURIComponent(texte)}` }); faits.push('whatsapp'); }
    }
    // La page « Ma scolarité » est toujours mise à jour (4e canal, sans condition).
    await pool.query(
      `INSERT INTO finance_relances (etablissement_id, etudiant_id, message, canaux, envoye_par) VALUES ($1,$2,$3,$4,$5)`,
      [req.etablissementId, e.id, texte, [...faits, 'page'], qui(req)]);
  }
  res.json({ success: true, ...bilan, cibles: cibles.length });
});

// ═══ ÉTUDIANT / PARENT ══════════════════════════════════════════════════════
async function reponseSituation(req, res, etu) {
  const annee = await anneeCourante(req);
  const d = await detailEtudiant(req.etablissementId, etu, annee);
  const derniere = d.relances[0] || null;
  res.json({ success: true, annee, etudiant: d.etudiant, situation: d.situation,
    versements: d.versements.filter((v) => v.statut === 'reussi'),
    rappel: derniere && d.situation.reste > 0 ? { message: derniere.message, date: derniere.created_at } : null });
}
const getMaSituation = wrap('getMaSituation', async (req, res) => {
  const etu = await etudiantDeUser(req);
  if (!etu) return res.status(404).json({ success: false, message: 'Profil étudiant introuvable.' });
  await reponseSituation(req, res, etu);
});
const getSituationEnfant = wrap('getSituationEnfant', async (req, res) => {
  const etu = await etudiantAutorise(req, req.params.etudiantId);
  if (!etu) return res.status(403).json({ success: false, message: 'Accès refusé à cet étudiant.' });
  await reponseSituation(req, res, etu);
});

// Paiement en ligne (étudiant ou parent) — via le fournisseur branchable.
const payer = wrap('payer', async (req, res) => {
  const { etudiant_id, montant, operateur, telephone } = req.body || {};
  const m = nombre(montant);
  if (!(m > 0) || !telephone || !operateur) return res.status(400).json({ success: false, message: 'Montant, téléphone et opérateur requis.' });
  if (!OPERATEURS.includes(operateur)) return res.status(400).json({ success: false, message: `Opérateur invalide. Choix : ${OPERATEURS.join(', ')}` });
  let etu;
  if (req.user.role === 'parent') etu = await etudiantAutorise(req, etudiant_id);
  else etu = await etudiantDeUser(req);
  if (!etu) return res.status(403).json({ success: false, message: 'Accès refusé.' });
  const annee = await anneeCourante(req);
  const s = await situationEtudiant(req.etablissementId, etu, annee);
  if (s.reste <= 0) return res.status(400).json({ success: false, message: 'Aucun montant à payer.' });
  if (m > s.reste) return res.status(400).json({ success: false, message: `Le montant dépasse ce qu'il reste à payer (${s.reste} FCFA).` });

  const init = await getProvider().initier({ montant: m, telephone, operateur, description: `Scolarité — ${etu.prenoms} ${etu.nom}` });
  if (!init.success) return res.status(502).json({ success: false, message: init.error || "Échec de l'initialisation du paiement." });
  const r = await pool.query(
    `INSERT INTO finance_versements (etablissement_id, etudiant_id, annee_academique, montant, mode, operateur, telephone, reference, statut, enregistre_par, canal)
     VALUES ($1,$2,$3,$4,$5,$5,$6,$7,'en_attente',$8,'en_ligne') RETURNING id`,
    [req.etablissementId, etu.id, annee, m, operateur, telephone, init.reference, qui(req)]);
  res.status(201).json({ success: true, versement_id: r.rows[0].id, reference: init.reference,
    otp_requis: init.otp_requis !== false, payment_url: init.payment_url || null });
});

// Valide un versement en attente (code OTP ou retour du fournisseur) et crée le reçu.
async function validerVersement(versementId, transactionId) {
  // UPDATE conditionnel : un seul appel (OTP ou webhook) peut faire passer le versement à « réussi ».
  const u = await pool.query(
    `UPDATE finance_versements SET statut='reussi', transaction_id=$2, confirmed_at=NOW()
      WHERE id=$1 AND statut <> 'reussi' RETURNING *`, [versementId, transactionId || null]);
  if (!u.rows.length) return (await pool.query('SELECT * FROM finance_versements WHERE id = $1', [versementId])).rows[0] || null;
  const v = u.rows[0];
  v.numero_recu = await creerRecu(pool, versementId, v.annee_academique);
  return v;
}

const confirmerPaiement = wrap('confirmerPaiement', async (req, res) => {
  const v = (await pool.query('SELECT * FROM finance_versements WHERE id = $1 AND etablissement_id = $2', [req.params.id, req.etablissementId])).rows[0];
  if (!v) return res.status(404).json({ success: false, message: 'Paiement introuvable.' });
  const etu = await etudiantAutorise(req, v.etudiant_id);
  if (!etu) return res.status(403).json({ success: false, message: 'Accès refusé.' });
  if (v.statut === 'reussi') return res.status(400).json({ success: false, message: 'Ce paiement est déjà confirmé.' });
  const conf = await getProvider().confirmer({ reference: v.reference, code: req.body?.code });
  if (!conf.success) return res.status(402).json({ success: false, message: conf.error || 'Paiement refusé.' });
  const ok = await validerVersement(v.id, conf.transaction_id);
  notifierPaiement(etu, nombre(v.montant)).catch(() => {});
  res.json({ success: true, message: 'Paiement confirmé.', versement_id: v.id, numero_recu: ok?.numero_recu });
});

// Retour automatique du fournisseur (quand tu auras l'API Orange Money, etc.).
// Le service de paiement doit exposer traiterWebhook(req) → { reference, transaction_id, succes }.
const webhook = async (req, res) => {
  try {
    const p = getProvider();
    if (typeof p.traiterWebhook !== 'function') return res.status(501).json({ message: 'Webhook non pris en charge par le fournisseur actuel.' });
    const evt = await p.traiterWebhook(req);
    if (!evt || !evt.reference) return res.status(400).json({ message: 'Notification invalide.' });
    const v = (await pool.query('SELECT id FROM finance_versements WHERE reference = $1', [evt.reference])).rows[0];
    if (v && evt.succes) await validerVersement(v.id, evt.transaction_id);
    else if (v) await pool.query(`UPDATE finance_versements SET statut='echoue' WHERE id=$1 AND statut='en_attente'`, [v.id]);
    res.json({ ok: true });
  } catch (e) { console.error('[finances.webhook]', e); res.status(500).json({ message: 'Erreur webhook.' }); }
};

// ═══ DÉPENSES (admin) ═══════════════════════════════════════════════════════
const getDepenses = wrap('getDepenses', async (req, res) => {
  const annee = await anneeCourante(req);
  const f = fenetreAnnee(annee);
  const du = req.query.du || f.du; const au = req.query.au || f.au;
  const r = await pool.query(
    `SELECT * FROM finance_depenses WHERE etablissement_id = $1 AND date_depense BETWEEN $2 AND $3
     ${req.query.categorie ? 'AND categorie = $4' : ''} ORDER BY date_depense DESC, id DESC`,
    req.query.categorie ? [req.etablissementId, du, au, req.query.categorie] : [req.etablissementId, du, au]);
  const data = r.rows.map((d) => ({ ...d, montant: nombre(d.montant), date_depense: dateISO(d.date_depense) }));
  res.json({ success: true, annee, categories: CATEGORIES_DEPENSES, total: data.reduce((s, d) => s + d.montant, 0), data });
});
const creerDepense = wrap('creerDepense', async (req, res) => {
  const { libelle, categorie, montant, date_depense, beneficiaire, justificatif_url, mode, observation, reference } = req.body || {};
  if (!libelle || !(nombre(montant) > 0)) return res.status(400).json({ success: false, message: 'Libellé et montant requis.' });
  const r = await pool.query(
    `INSERT INTO finance_depenses (etablissement_id, libelle, categorie, montant, date_depense, beneficiaire, justificatif_url, created_by, mode, observation, reference)
     VALUES ($1,$2,$3,$4,COALESCE($5, CURRENT_DATE),$6,$7,$8,$9,$10,$11) RETURNING id`,
    [req.etablissementId, String(libelle).trim(), CATEGORIES_DEPENSES.includes(categorie) ? categorie : 'autre',
      nombre(montant), date_depense || null, beneficiaire || null, justificatif_url || null, qui(req),
      mode || null, observation || null, reference || null]);
  res.status(201).json({ success: true, id: r.rows[0].id });
});
// Envoi de la pièce justificative (PDF ou image) : le fichier est déjà sur Cloudinary quand on arrive ici.
const televerserJustificatif = wrap('televerserJustificatif', async (req, res) => {
  if (!req.uploadedFileUrl) return res.status(400).json({ success: false, message: 'Aucun fichier reçu.' });
  res.json({ success: true, url: req.uploadedFileUrl });
});
const supprimerDepense = wrap('supprimerDepense', async (req, res) => {
  await pool.query('DELETE FROM finance_depenses WHERE id = $1 AND etablissement_id = $2', [req.params.id, req.etablissementId]);
  res.json({ success: true });
});

// ═══ RAPPORT (admin) ════════════════════════════════════════════════════════
const getRapport = wrap('getRapport', async (req, res) => {
  const etab = req.etablissementId;
  const annee = await anneeCourante(req);
  const { du, au } = fenetreAnnee(annee);
  const [etus, grilles, tot, recM, depM, modes, cats] = await Promise.all([
    pool.query(`${SQL_ETUDIANTS} WHERE e.etablissement_id = $1`, [etab]),
    chargerGrilles(etab, annee), totauxParEtudiant(etab, annee),
    pool.query(`SELECT to_char(COALESCE(confirmed_at, created_at), 'YYYY-MM') AS mois, SUM(montant) AS s FROM finance_versements
                WHERE etablissement_id=$1 AND statut='reussi' AND annee_academique=$2 GROUP BY 1`, [etab, annee]),
    pool.query(`SELECT to_char(date_depense, 'YYYY-MM') AS mois, SUM(montant) AS s FROM finance_depenses
                WHERE etablissement_id=$1 AND date_depense BETWEEN $2 AND $3 GROUP BY 1`, [etab, du, au]),
    pool.query(`SELECT mode, SUM(montant) AS s, COUNT(*) AS n FROM finance_versements
                WHERE etablissement_id=$1 AND statut='reussi' AND annee_academique=$2 GROUP BY mode ORDER BY s DESC`, [etab, annee]),
    pool.query(`SELECT categorie, SUM(montant) AS s FROM finance_depenses
                WHERE etablissement_id=$1 AND date_depense BETWEEN $2 AND $3 GROUP BY categorie ORDER BY s DESC`, [etab, du, au])]);

  let attendu = 0, encaisse = 0, nbImpayes = 0, nbRetard = 0, retard = 0;
  const prev = {};
  for (const e of etus.rows) {
    const s = situationPour(e, grilles, tot);
    for (const l of (s.lignes || [])) {
      for (const t of (l.tranches || [])) {
        if (!t.echeance) continue;
        const k = (t.echeance instanceof Date ? t.echeance.toISOString() : String(t.echeance)).slice(0, 7);
        prev[k] = (prev[k] || 0) + nombre(t.montant);
      }
    }
    attendu += s.net_a_payer; encaisse += s.paye;
    if (s.reste > 0) nbImpayes += 1;
    if (s.montant_en_retard > 0) { nbRetard += 1; retard += s.montant_en_retard; }
  }
  const nbBloques = Object.keys(tot.blocages).length;

  const mois = [];
  const [y1] = du.split('-').map(Number);
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(Date.UTC(y1, 8 + i, 1));
    mois.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const rm = Object.fromEntries(recM.rows.map((r) => [r.mois, nombre(r.s)]));
  const dm = Object.fromEntries(depM.rows.map((r) => [r.mois, nombre(r.s)]));
  const mensuel = mois.map((k) => ({ mois: k, recettes: rm[k] || 0, depenses: dm[k] || 0, previsions: prev[k] || 0 }));
  const recettes = mensuel.reduce((s, m) => s + m.recettes, 0);
  const depenses = mensuel.reduce((s, m) => s + m.depenses, 0);

  res.json({ success: true, annee,
    kpis: { attendu, encaisse, reste: Math.max(0, attendu - encaisse), taux: attendu > 0 ? Math.round((encaisse / attendu) * 1000) / 10 : 0,
      nb_impayes: nbImpayes, nb_inscrits: etus.rows.length, nb_en_retard: nbRetard, montant_en_retard: retard, nb_bloques: nbBloques },
    recettes, depenses, solde: recettes - depenses, mensuel,
    par_mode: modes.rows.map((r) => ({ mode: r.mode, label: LABELS_MODE[r.mode] || r.mode, total: nombre(r.s), nombre: Number(r.n) })),
    depenses_par_categorie: cats.rows.map((r) => ({ categorie: r.categorie, total: nombre(r.s) })) });
});



// ═══ ENCAISSEMENTS : résumé du jour, paiements à vérifier, historique ═══════
const getEncaissements = wrap('getEncaissements', async (req, res) => {
  const etab = req.etablissementId;
  const annee = await anneeCourante(req);
  const [jour, attente, recents] = await Promise.all([
    pool.query(`SELECT COALESCE(SUM(montant),0) AS total, COUNT(*) AS n, COUNT(numero_recu) AS recus
                FROM finance_versements WHERE etablissement_id = $1 AND statut = 'reussi'
                  AND COALESCE(confirmed_at, created_at)::date = CURRENT_DATE`, [etab]),
    pool.query(`SELECT v.id, v.montant, v.mode, v.reference, v.created_at AS date, e.nom, e.prenoms, e.matricule
                FROM finance_versements v JOIN etudiants e ON e.id = v.etudiant_id
                WHERE v.etablissement_id = $1 AND v.statut = 'en_attente' AND v.canal = 'caisse'
                ORDER BY v.created_at DESC LIMIT 100`, [etab]),
    pool.query(`SELECT * FROM (
                  SELECT v.id, v.montant, v.mode, v.reference, v.numero_recu, v.statut, COALESCE(v.confirmed_at, v.created_at) AS date,
                         e.nom, e.prenoms, e.matricule,
                         ROW_NUMBER() OVER (PARTITION BY v.etudiant_id ORDER BY COALESCE(v.confirmed_at, v.created_at), v.id) AS rang
                  FROM finance_versements v JOIN etudiants e ON e.id = v.etudiant_id
                  WHERE v.etablissement_id = $1 AND v.annee_academique = $2 AND v.statut IN ('reussi','en_attente')) t
                ORDER BY date DESC LIMIT 40`, [etab, annee])]);
  const j = jour.rows[0] || {};
  res.json({ success: true, annee,
    kpis: { total_jour: nombre(j.total), nb_jour: Number(j.n || 0), nb_attente: attente.rows.length, nb_recus_jour: Number(j.recus || 0) },
    attente: attente.rows.map((r) => ({ ...r, montant: nombre(r.montant), mode_label: LABELS_MODE[r.mode] || r.mode })),
    recents: recents.rows.map((r) => ({ id: r.id, montant: nombre(r.montant), mode: r.mode, mode_label: LABELS_MODE[r.mode] || r.mode,
      reference: r.reference, numero_recu: r.numero_recu, statut: r.statut, date: r.date, nom: r.nom, prenoms: r.prenoms,
      type: Number(r.rang) === 1 ? 'Inscription' : 'Scolarité' })) });
});

const verifierVersement = wrap('verifierVersement', async (req, res) => {
  const decision = req.body?.decision;
  const v = (await pool.query(`SELECT * FROM finance_versements WHERE id = $1 AND etablissement_id = $2`, [req.params.id, req.etablissementId])).rows[0];
  if (!v || v.statut !== 'en_attente' || v.canal !== 'caisse') {
    return res.status(404).json({ success: false, message: 'Paiement introuvable ou déjà traité.' });
  }
  if (decision === 'rejeter') {
    const motif = String(req.body?.motif || '').trim() || 'Rejeté à la vérification';
    await pool.query(`UPDATE finance_versements SET statut='annule', motif_annulation=$2 WHERE id=$1 AND statut='en_attente'`, [v.id, motif]);
    return res.json({ success: true, message: 'Paiement rejeté.' });
  }
  if (decision !== 'valider') return res.status(400).json({ success: false, message: 'Décision invalide.' });
  const ok = await validerVersement(v.id, v.reference);
  const etu = await trouverEtudiant(req.etablissementId, v.etudiant_id);
  if (etu) notifierPaiement(etu, nombre(v.montant)).catch(() => {});
  res.json({ success: true, message: 'Paiement validé.', versement_id: v.id, numero_recu: ok?.numero_recu });
});



// ═══ PARAMÈTRES FINANCIERS ══════════════════════════════════════════════════
const MOYENS_DEFAUT = [
  { cle: 'especes', label: 'Espèces (Caisse)', actif: true },
  { cle: 'orange_money', label: 'Orange Money', actif: true },
  { cle: 'moov_money', label: 'Moov Money', actif: true },
  { cle: 'wave', label: 'Wave', actif: true },
  { cle: 'virement', label: 'Virement bancaire', actif: true },
  { cle: 'cheque', label: 'Chèque', actif: true },
];
function parametresParDefaut() {
  return {
    moyens: MOYENS_DEFAUT.map((m) => ({ ...m })),
    tranches: [
      { seuil: '0 – 50 000 FCFA', modes: ['especes', 'orange_money', 'moov_money'] },
      { seuil: '50 001 – 100 000 FCFA', modes: ['especes', 'virement'] },
      { seuil: '> 100 000 FCFA', modes: ['virement', 'cheque'] },
    ],
    notifications: {
      parents_impaye: { actif: true, canal: 'notification' },
      rappel_blocage: { actif: true, jours: 3 },
      paiement_reussi: { actif: true, canal: 'notification' },
    },
    blocage: { delai_jours: 7, auto: false, message: 'Paiement en retard. Vos notes seront bloquées à l\u2019issue du délai de tolérance.' },
    compta: { devise: 'FCFA', compte_defaut: 'Caisse Principale', arrondi: 'unite_superieure' },
  };
}
function fusionner(defaut, saisi) {
  if (Array.isArray(defaut)) return Array.isArray(saisi) ? saisi : defaut;
  if (defaut && typeof defaut === 'object') {
    const o = {};
    for (const k of Object.keys(defaut)) o[k] = fusionner(defaut[k], saisi && typeof saisi === 'object' ? saisi[k] : undefined);
    return o;
  }
  return saisi === undefined || saisi === null ? defaut : saisi;
}
async function chargerParametres(etab) {
  const d = parametresParDefaut();
  try {
    const r = await pool.query('SELECT donnees FROM finance_parametres WHERE etablissement_id = $1', [etab]);
    const p = fusionner(d, r.rows[0]?.donnees || {});
    // un moyen ajouté plus tard dans le code reste visible même s'il manque dans la base
    for (const m of MOYENS_DEFAUT) if (!p.moyens.some((x) => x.cle === m.cle)) p.moyens.push({ ...m, actif: false });
    return p;
  } catch (e) { return d; }
}
function nettoyerParametres(b) {
  const d = parametresParDefaut();
  const p = fusionner(d, b || {});
  const cles = MOYENS_DEFAUT.map((m) => m.cle);
  p.moyens = p.moyens.filter((m) => cles.includes(m.cle)).map((m) => ({ cle: m.cle, label: String(m.label || '').trim().slice(0, 40) || MOYENS_DEFAUT.find((x) => x.cle === m.cle).label, actif: m.actif !== false }));
  if (!p.moyens.some((m) => m.actif)) throw new Error('Au moins un moyen de paiement doit rester actif.');
  p.tranches = p.tranches.slice(0, 3).map((t) => ({ seuil: String(t.seuil || '').slice(0, 40), modes: (Array.isArray(t.modes) ? t.modes : []).filter((x) => cles.includes(x)) }));
  const n = p.notifications;
  for (const k of ['parents_impaye', 'paiement_reussi']) {
    n[k].actif = n[k].actif !== false;
    if (!['notification', 'sms', 'whatsapp', 'sms_notification'].includes(n[k].canal)) n[k].canal = 'notification';
  }
  n.rappel_blocage.actif = n.rappel_blocage.actif !== false;
  n.rappel_blocage.jours = Math.min(30, Math.max(1, Math.round(Number(n.rappel_blocage.jours) || 3)));
  p.blocage.delai_jours = Math.min(180, Math.max(0, Math.round(Number(p.blocage.delai_jours) || 0)));
  p.blocage.auto = p.blocage.auto === true;
  p.blocage.message = String(p.blocage.message || '').trim().slice(0, 300) || d.blocage.message;
  if (!['unite_superieure', 'unite_inferieure', 'plus_proche', 'aucun'].includes(p.compta.arrondi)) p.compta.arrondi = 'unite_superieure';
  if (!['Caisse Principale', 'Banque', 'Mobile Money'].includes(p.compta.compte_defaut)) p.compta.compte_defaut = 'Caisse Principale';
  p.compta.devise = 'FCFA';
  return p;
}
function resumerChangements(avant, apres) {
  const l = [];
  const act = (p) => p.moyens.filter((m) => m.actif).map((m) => m.cle).join(',');
  if (act(avant) !== act(apres)) l.push('moyens de paiement');
  if (JSON.stringify(avant.moyens.map((m) => m.label)) !== JSON.stringify(apres.moyens.map((m) => m.label))) l.push('noms des moyens');
  if (JSON.stringify(avant.tranches) !== JSON.stringify(apres.tranches)) l.push('règles par tranche');
  if (JSON.stringify(avant.notifications) !== JSON.stringify(apres.notifications)) l.push('notifications');
  if (JSON.stringify(avant.blocage) !== JSON.stringify(apres.blocage)) l.push('blocage des notes');
  if (JSON.stringify(avant.compta) !== JSON.stringify(apres.compta)) l.push('comptabilité');
  return l;
}
async function noterHistorique(req, resume) {
  await pool.query('INSERT INTO finance_parametres_historique (etablissement_id, par, resume) VALUES ($1,$2,$3)',
    [req.etablissementId, qui(req), resume]).catch(() => {});
}
const getParametres = wrap('getParametres', async (req, res) => {
  res.json({ success: true, parametres: await chargerParametres(req.etablissementId), annee: await anneeCourante(req) });
});
const enregistrerParametres = wrap('enregistrerParametres', async (req, res) => {
  let p;
  try { p = nettoyerParametres(req.body?.parametres); } catch (e) { return res.status(400).json({ success: false, message: e.message }); }
  const avant = await chargerParametres(req.etablissementId);
  try {
    await pool.query(
      `INSERT INTO finance_parametres (etablissement_id, donnees, updated_by, updated_at) VALUES ($1,$2,$3,NOW())
       ON CONFLICT (etablissement_id) DO UPDATE SET donnees = EXCLUDED.donnees, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [req.etablissementId, JSON.stringify(p), qui(req)]);
  } catch (e) {
    return res.status(500).json({ success: false, message: "La table des paramètres n'existe pas encore (SQL à exécuter dans Supabase)." });
  }
  const ch = resumerChangements(avant, p);
  if (ch.length) await noterHistorique(req, `Modification : ${ch.join(', ')}`);
  res.json({ success: true, parametres: p });
});
const reinitialiserParametres = wrap('reinitialiserParametres', async (req, res) => {
  await pool.query('DELETE FROM finance_parametres WHERE etablissement_id = $1', [req.etablissementId]).catch(() => {});
  await noterHistorique(req, 'Paramètres réinitialisés par défaut');
  res.json({ success: true, parametres: parametresParDefaut() });
});
const getHistoriqueParametres = wrap('getHistoriqueParametres', async (req, res) => {
  // « par » contient l'identifiant du compte : on le remplace par l'adresse e-mail quand elle existe.
  let r = await pool.query(
    `SELECT h.id, COALESCE(u.email, h.par) AS par, h.resume, h.created_at
     FROM finance_parametres_historique h LEFT JOIN users u ON u.id::text = h.par
     WHERE h.etablissement_id = $1 ORDER BY h.created_at DESC, h.id DESC LIMIT 100`,
    [req.etablissementId]).catch(() => null);
  if (!r) {
    r = await pool.query(
      'SELECT id, par, resume, created_at FROM finance_parametres_historique WHERE etablissement_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100',
      [req.etablissementId]).catch(() => ({ rows: [] }));
  }
  res.json({ success: true, data: r.rows });
});
// Applique le blocage aux étudiants dont le retard dépasse le délai de tolérance.
const appliquerBlocageAuto = wrap('appliquerBlocageAuto', async (req, res) => {
  const par = await chargerParametres(req.etablissementId);
  const annee = await anneeCourante(req);
  const [etus, grilles, tot] = await Promise.all([
    pool.query(`${SQL_ETUDIANTS} WHERE e.etablissement_id = $1`, [req.etablissementId]),
    chargerGrilles(req.etablissementId, annee), totauxParEtudiant(req.etablissementId, annee)]);
  let n = 0;
  for (const e of etus.rows) {
    const s = situationPour(e, grilles, tot);
    if (s.bloque || !(s.montant_en_retard > 0)) continue;
    const tr = (s.lignes || []).flatMap((l) => l.tranches || []).filter((t) => t.statut === 'en_retard' && t.echeance).map((t) => new Date(t.echeance)).sort((a, b) => a - b)[0];
    if (!tr) continue;
    const jours = Math.floor((Date.now() - tr.getTime()) / 86400000);
    if (jours <= par.blocage.delai_jours) continue;
    await pool.query(
      `INSERT INTO finance_blocages (etudiant_id, etablissement_id, bloque, motif, par) VALUES ($1,$2,TRUE,$3,$4)
       ON CONFLICT (etudiant_id) DO UPDATE SET bloque = TRUE, motif = EXCLUDED.motif, par = EXCLUDED.par, depuis = NOW()`,
      [e.id, req.etablissementId, par.blocage.message, qui(req)]);
    n += 1;
  }
  if (n) await noterHistorique(req, `Blocage automatique appliqué à ${n} étudiant(s) (délai ${par.blocage.delai_jours} j)`);
  res.json({ success: true, bloques: n, delai: par.blocage.delai_jours });
});


// ═══ BUDGETS DES DÉPENSES ═══════════════════════════════════════════════════
const getBudgets = wrap('getBudgets', async (req, res) => {
  const annee = await anneeCourante(req);
  const f = fenetreAnnee(annee);
  const [b, d] = await Promise.all([
    pool.query('SELECT categorie, montant FROM finance_budgets WHERE etablissement_id = $1 AND annee_academique = $2', [req.etablissementId, annee])
      .catch(() => ({ rows: [], manquant: true })),
    pool.query('SELECT categorie, COALESCE(SUM(montant),0) AS total FROM finance_depenses WHERE etablissement_id = $1 AND date_depense BETWEEN $2 AND $3 GROUP BY categorie',
      [req.etablissementId, f.du, f.au])]);
  const bud = new Map(b.rows.map((r) => [r.categorie, nombre(r.montant)]));
  const dep = new Map(d.rows.map((r) => [r.categorie, nombre(r.total)]));
  const categories = CATEGORIES_DEPENSES.map((c) => ({ cle: c, label: LIB_CAT_DEPENSE[c] || c, budget: bud.get(c) || 0, depense: dep.get(c) || 0 }));
  res.json({ success: true, annee, categories, table_manquante: !!b.manquant });
});
const enregistrerBudgets = wrap('enregistrerBudgets', async (req, res) => {
  const annee = await anneeCourante(req);
  const saisi = (req.body && req.body.budgets) || {};
  try {
    for (const c of CATEGORIES_DEPENSES) {
      if (!(c in saisi)) continue;
      const m = Math.max(0, Math.round(nombre(saisi[c])));
      if (m === 0) {
        await pool.query('DELETE FROM finance_budgets WHERE etablissement_id = $1 AND annee_academique = $2 AND categorie = $3', [req.etablissementId, annee, c]);
      } else {
        await pool.query(
          `INSERT INTO finance_budgets (etablissement_id, annee_academique, categorie, montant, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (etablissement_id, annee_academique, categorie) DO UPDATE SET montant = EXCLUDED.montant, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [req.etablissementId, annee, c, m, qui(req)]);
      }
    }
  } catch (e) {
    return res.status(500).json({ success: false, message: "La table des budgets n'existe pas encore (SQL à exécuter dans Supabase)." });
  }
  res.json({ success: true });
});

// ═══ REÇUS & RAPPORTS ═══════════════════════════════════════════════════════
const getRecusResume = wrap('getRecusResume', async (req, res) => {
  const etab = req.etablissementId;
  const annee = await anneeCourante(req);
  const [rec, autres, log] = await Promise.all([
    pool.query(`SELECT COUNT(numero_recu) AS n, COALESCE(SUM(montant),0) AS total FROM finance_versements
                WHERE etablissement_id = $1 AND statut = 'reussi' AND annee_academique = $2`, [etab, annee]),
    pool.query(`SELECT COALESCE(SUM(montant),0) AS total FROM finance_autres_recettes
                WHERE etablissement_id = $1 AND date_operation BETWEEN $2 AND $3`, [etab, fenetreAnnee(annee).du, fenetreAnnee(annee).au])
      .catch(() => ({ rows: [{ total: 0 }] })),
    pool.query(`SELECT COUNT(*) FILTER (WHERE type = 'rapport' AND date_trunc('month', created_at) = date_trunc('month', NOW())) AS rapports_mois,
                       COUNT(*) FILTER (WHERE type = 'export') AS exports
                FROM finance_rapports_log WHERE etablissement_id = $1`, [etab])
      .catch(() => ({ rows: [{ rapports_mois: 0, exports: 0 }] }))]);
  res.json({ success: true, annee,
    nb_recus: Number(rec.rows[0].n || 0), montant_recus: nombre(rec.rows[0].total),
    recettes_annee: nombre(rec.rows[0].total) + nombre(autres.rows[0].total),
    rapports_mois: Number(log.rows[0].rapports_mois || 0), exports: Number(log.rows[0].exports || 0) });
});

const noterRapport = wrap('noterRapport', async (req, res) => {
  const type = req.body?.type === 'export' ? 'export' : 'rapport';
  await pool.query(`INSERT INTO finance_rapports_log (etablissement_id, type, nom, created_by) VALUES ($1,$2,$3,$4)`,
    [req.etablissementId, type, String(req.body?.nom || '').slice(0, 120) || null, qui(req)]).catch(() => {});
  res.json({ success: true });
});

// ═══ CAISSE & JOURNAL : recettes (étudiants + autres) et dépenses ═══════════
const CATEGORIES_RECETTES = ['location', 'vente', 'don', 'subvention', 'autre'];
const LIB_CAT_DEPENSE = { pedagogique: 'Frais pédagogiques', materiel: 'Matériel', fournitures: 'Fournitures', entretien: 'Entretien',
  charges: 'Charges', transport: 'Transport', autre: 'Autre', salaires: 'Salaires', loyer: 'Loyer', maintenance: 'Maintenance',
  eau_electricite: 'Eau et électricité', communication: 'Communication' };
const LIB_CAT_RECETTE = { location: 'Location', vente: 'Vente', don: 'Don', subvention: 'Subvention', autre: 'Autre recette' };

const getJournalCaisse = wrap('getJournalCaisse', async (req, res) => {
  const etab = req.etablissementId;
  const annee = await anneeCourante(req);
  const { du, au } = fenetreAnnee(annee);
  const [etus, grilles, tot, ver, rec, dep] = await Promise.all([
    pool.query(`${SQL_ETUDIANTS} WHERE e.etablissement_id = $1`, [etab]),
    chargerGrilles(etab, annee), totauxParEtudiant(etab, annee),
    pool.query(`SELECT v.id, v.montant, v.mode, v.reference, v.numero_recu, COALESCE(v.confirmed_at, v.created_at) AS date,
                       e.nom, e.prenoms
                FROM finance_versements v JOIN etudiants e ON e.id = v.etudiant_id
                WHERE v.etablissement_id = $1 AND v.statut = 'reussi' AND v.annee_academique = $2`, [etab, annee]),
    pool.query(`SELECT * FROM finance_autres_recettes WHERE etablissement_id = $1 AND date_operation BETWEEN $2 AND $3`, [etab, du, au])
      .catch(() => ({ rows: [] })),
    pool.query(`SELECT * FROM finance_depenses WHERE etablissement_id = $1 AND date_depense BETWEEN $2 AND $3`, [etab, du, au])]);

  const ops = [];
  for (const v of ver.rows) {
    ops.push({ source: 'versement', id: v.id, type: 'recette', date: new Date(v.date).toISOString(), categorie: 'Paiement étudiant',
      montant: nombre(v.montant), reference: v.numero_recu || v.reference || '', mode: v.mode,
      description: `Paiement ${String(v.nom || '').toUpperCase()} ${v.prenoms || ''}`.trim() });
  }
  for (const r of rec.rows) {
    ops.push({ source: 'recette', id: r.id, type: 'recette', date: `${dateISO(r.date_operation)}T12:00:00.000Z`, categorie: LIB_CAT_RECETTE[r.categorie] || r.categorie,
      montant: nombre(r.montant), reference: r.reference || `REC-${String(r.id).padStart(5, '0')}`, mode: r.mode, description: r.description || '' });
  }
  for (const d of dep.rows) {
    ops.push({ source: 'depense', id: d.id, type: 'depense', date: `${dateISO(d.date_depense)}T12:00:00.000Z`, categorie: LIB_CAT_DEPENSE[d.categorie] || d.categorie,
      montant: nombre(d.montant), reference: d.reference || `DEP-${String(d.id).padStart(5, '0')}`, mode: null, description: d.libelle || '' });
  }
  ops.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  const mois = [];
  const [y1] = du.split('-').map(Number);
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(Date.UTC(y1, 8 + i, 1));
    mois.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const rM = {}; const dM = {};
  for (const o of ops) {
    const k = o.date.slice(0, 7);
    if (o.type === 'recette') rM[k] = (rM[k] || 0) + o.montant; else dM[k] = (dM[k] || 0) + o.montant;
  }
  const mensuel = mois.map((k) => ({ mois: k, recettes: rM[k] || 0, depenses: dM[k] || 0 }));
  const totalRec = ops.filter((o) => o.type === 'recette').reduce((t, o) => t + o.montant, 0);
  const totalDep = ops.filter((o) => o.type === 'depense').reduce((t, o) => t + o.montant, 0);
  const now = new Date();
  const cleMois = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

  let reste = 0;
  for (const e of etus.rows) reste += situationPour(e, grilles, tot).reste;

  res.json({ success: true, annee,
    kpis: { solde: totalRec - totalDep, recettes_mois: rM[cleMois] || 0, depenses_mois: dM[cleMois] || 0,
      solde_previsionnel: totalRec - totalDep + reste, reste_a_recouvrer: reste },
    mensuel, operations: ops.slice(0, 500), categories_recettes: CATEGORIES_RECETTES, categories_depenses: CATEGORIES_DEPENSES });
});

const creerOperationCaisse = wrap('creerOperationCaisse', async (req, res) => {
  const { type, categorie, montant, mode, reference, description, date } = req.body || {};
  const caps = await capacitesDe(req.user);
  const m = nombre(montant);
  if (!(m > 0)) return res.status(400).json({ success: false, message: 'Le montant doit être supérieur à 0.' });
  const jour = date && /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : null;
  if (type === 'depense') {
    if (!caps.includes('depenses')) return res.status(403).json({ success: false, message: "Tu n'as pas le droit d'enregistrer une dépense." });
    const lib = String(description || '').trim() || (LIB_CAT_DEPENSE[categorie] || 'Dépense');
    const r = await pool.query(
      `INSERT INTO finance_depenses (etablissement_id, libelle, categorie, montant, date_depense, created_by, reference)
       VALUES ($1,$2,$3,$4,COALESCE($5::date, CURRENT_DATE),$6,$7) RETURNING id`,
      [req.etablissementId, lib, CATEGORIES_DEPENSES.includes(categorie) ? categorie : 'autre', m, jour, qui(req), reference || null]);
    return res.status(201).json({ success: true, id: r.rows[0].id });
  }
  if (type !== 'recette') return res.status(400).json({ success: false, message: "Type d'opération invalide." });
  if (!caps.includes('caisse')) return res.status(403).json({ success: false, message: "Tu n'as pas le droit d'enregistrer une recette." });
  const r = await pool.query(
    `INSERT INTO finance_autres_recettes (etablissement_id, categorie, montant, mode, reference, description, date_operation, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::date, CURRENT_DATE),$8) RETURNING id`,
    [req.etablissementId, CATEGORIES_RECETTES.includes(categorie) ? categorie : 'autre', m, mode || null, reference || null,
      description || null, jour, qui(req)]);
  res.status(201).json({ success: true, id: r.rows[0].id });
});

// ═══ BLOCAGE : à appeler depuis les contrôleurs de notes et de bulletins ═════
// Renvoie { bloque, motif }. Si les tables finances n'existent pas encore, ne bloque jamais.
async function accesNotesBloque(etudiantId) {
  try {
    const r = await pool.query('SELECT motif FROM finance_blocages WHERE etudiant_id = $1 AND bloque = TRUE', [etudiantId]);
    return r.rows.length ? { bloque: true, motif: r.rows[0].motif } : { bloque: false };
  } catch (e) { return { bloque: false }; }
}
async function accesNotesBloqueParUser(userId) {
  try {
    const r = await pool.query(
      `SELECT b.motif FROM finance_blocages b JOIN etudiants e ON e.id = b.etudiant_id
       WHERE e.user_id = $1 AND b.bloque = TRUE`, [userId]);
    return r.rows.length ? { bloque: true, motif: r.rows[0].motif } : { bloque: false };
  } catch (e) { return { bloque: false }; }
}
// Liste d'ids d'étudiants bloqués parmi ceux donnés (pour masquer des moyennes en lot).
async function etudiantsBloques(ids) {
  try {
    if (!ids.length) return new Set();
    const r = await pool.query('SELECT etudiant_id::text AS k FROM finance_blocages WHERE bloque = TRUE AND etudiant_id::text = ANY($1::text[])', [ids.map(String)]);
    return new Set(r.rows.map((x) => x.k));
  } catch (e) { return new Set(); }
}
const MESSAGE_BLOCAGE = "L'accès à vos notes et bulletins est suspendu : votre scolarité doit être régularisée auprès de l'administration.";


// ═══ CAISSE : droits, journée de caisse, clôture, journal ══════════════════
const getDroits = wrap('getDroits', async (req, res) => {
  const role = req.user?.role;
  const capacites = await capacitesDe(req.user);
  const sous = await sousRoleDe(req.user);
  res.json({
    success: true, role, sous_role: sous, capacites,
    admin: capacites.length === TOUS.length,        // tout : Responsable Finance / Super Admin
    caisse: capacites.includes('encaisser'),
  });
});

const SQL_CAISSE_DU_JOUR = `FROM finance_versements v JOIN etudiants e ON e.id = v.etudiant_id
  WHERE v.etablissement_id = $1 AND v.statut = 'reussi' AND v.canal = 'caisse'
    AND COALESCE(v.confirmed_at, v.created_at)::date = $2::date AND v.enregistre_par = $3`;

function totauxCaisse(lignes) {
  const parMode = {}; let attendu = 0; let autres = 0;
  for (const l of lignes) {
    const m = nombre(l.montant);
    parMode[l.mode] = (parMode[l.mode] || 0) + m;
    if (l.mode === 'especes') attendu += m; else autres += m;
  }
  return { par_mode: parMode, attendu_especes: attendu, autres_modes: autres, total: attendu + autres };
}

// Journée de caisse du caissier connecté (l'administration peut consulter un autre caissier).
const getCaisseJour = wrap('getCaisseJour', async (req, res) => {
  const date = jourValide(req.query.date);
  const caissier = estAdmin(req) && req.query.caissier ? String(req.query.caissier) : qui(req);
  const r = await pool.query(
    `SELECT v.id, v.montant, v.mode, v.reference, v.numero_recu, v.cloture_id,
            COALESCE(v.confirmed_at, v.created_at) AS date, e.nom, e.prenoms, e.matricule ${SQL_CAISSE_DU_JOUR}
     ORDER BY COALESCE(v.confirmed_at, v.created_at) DESC`, [req.etablissementId, date, caissier]);
  const ouvertes = r.rows.filter((l) => !l.cloture_id);
  const cl = await pool.query(
    `SELECT * FROM finance_clotures WHERE etablissement_id = $1 AND date_caisse = $2::date AND caissier = $3 ORDER BY created_at DESC`,
    [req.etablissementId, date, caissier]);
  res.json({ success: true, date, caissier, versements: r.rows, a_cloturer: totauxCaisse(ouvertes),
    nb_a_cloturer: ouvertes.length, clotures: cl.rows });
});

const cloturerCaisse = wrap('cloturerCaisse', async (req, res) => {
  const date = jourValide(req.body?.date);
  const brut = req.body?.especes_comptees;
  if (brut === undefined || brut === null || String(brut).trim() === '' || !(Number(brut) >= 0)) {
    return res.status(400).json({ success: false, message: "Saisis le montant d'espèces réellement compté en caisse." });
  }
  const comptes = nombre(brut);
  const moi = qui(req);
  const r = await pool.query(
    `SELECT v.id, v.montant, v.mode ${SQL_CAISSE_DU_JOUR} AND v.cloture_id IS NULL`, [req.etablissementId, date, moi]);
  if (!r.rows.length) return res.status(409).json({ success: false, message: 'Aucun encaissement à clôturer pour cette journée.' });
  const t = totauxCaisse(r.rows);
  const ecart = comptes - t.attendu_especes;
  const note = String(req.body?.note || '').trim();
  if (ecart !== 0 && !note) {
    return res.status(400).json({ success: false, code: 'ECART',
      message: `Écart de ${ecart > 0 ? '+' : ''}${ecart} FCFA : explique-le dans la note avant de clôturer.` });
  }
  const ins = await pool.query(
    `INSERT INTO finance_clotures (etablissement_id, date_caisse, caissier, nb_versements, attendu_especes, compte_especes, ecart, autres_modes, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [req.etablissementId, date, moi, r.rows.length, t.attendu_especes, comptes, ecart, t.autres_modes, note || null]);
  await pool.query(
    `UPDATE finance_versements v SET cloture_id = $4
      WHERE v.etablissement_id = $1 AND v.statut = 'reussi' AND v.canal = 'caisse'
        AND COALESCE(v.confirmed_at, v.created_at)::date = $2::date AND v.enregistre_par = $3 AND v.cloture_id IS NULL`,
    [req.etablissementId, date, moi, ins.rows[0].id]);
  res.status(201).json({ success: true, id: ins.rows[0].id, attendu_especes: t.attendu_especes, compte_especes: comptes, ecart });
});

// Historique des clôtures (administration) : repérer les écarts.
const getClotures = wrap('getClotures', async (req, res) => {
  const fin = jourValide(req.query.au);
  const debut = req.query.du ? jourValide(req.query.du) : new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const r = await pool.query(
    `SELECT c.*, COALESCE(NULLIF(TRIM(COALESCE(u.prenoms, '') || ' ' || COALESCE(u.nom, '')), ''), u.email, c.caissier) AS caissier_nom
       FROM finance_clotures c LEFT JOIN users u ON u.id::text = c.caissier
      WHERE c.etablissement_id = $1 AND c.date_caisse BETWEEN $2::date AND $3::date
      ORDER BY c.date_caisse DESC, c.created_at DESC LIMIT 300`, [req.etablissementId, debut, fin]);
  const ecarts = r.rows.reduce((s, l) => s + nombre(l.ecart), 0);
  res.json({ success: true, du: debut, au: fin, data: r.rows, total_ecarts: ecarts });
});

// Journal global des versements (filtres + totaux), pour la caisse et la comptabilité.
const getVersements = wrap('getVersements', async (req, res) => {
  const { du, au, mode, caissier, q, statut, canal } = req.query;
  const w = ['v.etablissement_id = $1']; const p = [req.etablissementId];
  const add = (cond, val) => { p.push(val); w.push(cond.replace('?', `$${p.length}`)); };
  if (du) add("COALESCE(v.confirmed_at, v.created_at)::date >= ?::date", jourValide(du));
  if (au) add("COALESCE(v.confirmed_at, v.created_at)::date <= ?::date", jourValide(au));
  if (mode) add('v.mode = ?', String(mode));
  if (canal) add('v.canal = ?', String(canal));
  if (caissier) add("LOWER(COALESCE(v.enregistre_par, '')) LIKE ?", `%${String(caissier).toLowerCase()}%`);
  if (q) add("LOWER(COALESCE(e.nom,'') || ' ' || COALESCE(e.prenoms,'') || ' ' || COALESCE(e.matricule,'') || ' ' || COALESCE(v.reference,'') || ' ' || COALESCE(v.numero_recu,'')) LIKE ?", `%${String(q).toLowerCase()}%`);
  if (statut === 'annule') w.push("v.statut = 'annule'");
  else if (statut !== 'tous') w.push("v.statut = 'reussi'");
  else w.push("v.statut IN ('reussi','annule')");
  const r = await pool.query(
    `SELECT v.id, v.montant, v.mode, v.reference, v.numero_recu, v.statut, v.canal, COALESCE(NULLIF(TRIM(COALESCE(u.prenoms, '') || ' ' || COALESCE(u.nom, '')), ''), u.email, v.enregistre_par) AS enregistre_par, v.motif_annulation,
            v.cloture_id, COALESCE(v.confirmed_at, v.created_at) AS date, v.annee_academique,
            e.nom, e.prenoms, e.matricule, e.filiere_nom, e.niveau,
            (SELECT COUNT(*) FROM finance_versements v2 WHERE v2.etudiant_id = v.etudiant_id AND v2.statut = 'reussi'
               AND v2.annee_academique = v.annee_academique
               AND (COALESCE(v2.confirmed_at, v2.created_at), v2.id) <= (COALESCE(v.confirmed_at, v.created_at), v.id)) AS rang
     FROM finance_versements v JOIN etudiants e ON e.id = v.etudiant_id
     LEFT JOIN users u ON u.id::text = v.enregistre_par
     WHERE ${w.join(' AND ')} ORDER BY COALESCE(v.confirmed_at, v.created_at) DESC LIMIT 1000`, p);
  const ok = r.rows.filter((l) => l.statut === 'reussi');
  const parMode = {};
  for (const l of ok) parMode[l.mode] = (parMode[l.mode] || 0) + nombre(l.montant);
  res.json({ success: true, data: r.rows, total: ok.reduce((s, l) => s + nombre(l.montant), 0),
    nb: ok.length, par_mode: parMode, tronque: r.rows.length >= 1000 });
});


// ═══ INSCRIPTION D'UN ÉTUDIANT PAR LA FINANCE ═══════════════════════════════
// L'étudiant est inscrit ET son premier paiement (au moins les frais d'inscription
// de la grille) est enregistré dans la même demande. Seul le Responsable Finance
// (capacité « remises ») peut accorder une dérogation (bourse, cas particulier).

async function fraisParType(etab, annee, { filiere_id, domaine, niveau }, type) {
  const grilles = await chargerGrilles(etab, annee);
  const faux = { id: null, filiere_id: filiere_id || null, domaine: domaine || null, niveau: niveau || null };
  const ok = grilles.filter((g) => g.actif !== false && grilleApplicable(g, faux));
  if (type === 'inscription') {
    // Nouveau modèle : les frais d'inscription sont dans la ligne de scolarité (et inclus dans son total).
    const inclus = ok.filter((g) => g.type === 'scolarite').reduce((t, g) => t + nombre(g.frais_inscription), 0);
    if (inclus > 0) return inclus;
  }
  return ok.filter((g) => g.type === type).reduce((t, g) => t + nombre(g.montant_total), 0);
}
const fraisInscription = (etab, annee, crit) => fraisParType(etab, annee, crit, 'inscription');

const getOptionsInscription = wrap('getOptionsInscription', async (req, res) => {
  const f = await pool.query('SELECT id, nom, domaine FROM filieres WHERE etablissement_id = $1 ORDER BY nom', [req.etablissementId]);
  res.json({ success: true, annee: await anneeCourante(req), filieres: f.rows });
});

const getFraisInscription = wrap('getFraisInscription', async (req, res) => {
  const annee = await anneeCourante(req);
  const f = await pool.query('SELECT id, domaine FROM filieres WHERE id::text = $1 AND etablissement_id = $2',
    [String(req.query.filiere_id || ''), req.etablissementId]);
  if (!f.rows[0]) return res.json({ success: true, annee, montant: 0, inscription: 0, scolarite: 0 });
  const crit = { filiere_id: f.rows[0].id, domaine: f.rows[0].domaine, niveau: req.query.niveau || null };
  const [inscription, scolarite] = await Promise.all([
    fraisParType(req.etablissementId, annee, crit, 'inscription'),
    fraisParType(req.etablissementId, annee, crit, 'scolarite')]);
  res.json({ success: true, annee, montant: inscription, inscription, scolarite });
});

// Appelle une fonction de contrôleur existante (req/res simulés) et récupère sa réponse.
function appeler(fn, req, extra) {
  return new Promise((resolve) => {
    let status = 200;
    const faux = { headersSent: false, status(c) { status = c; return this; },
      json(b) { this.headersSent = true; resolve({ status, body: b }); return this; } };
    Promise.resolve(fn({ body: {}, params: {}, query: {}, headers: req.headers, etablissementId: req.etablissementId, user: req.user, ...extra }, faux))
      .catch(() => resolve({ status: 500, body: { success: false, message: 'Erreur serveur.' } }));
  });
}

// Journal des inscriptions (table finance_inscriptions). Ne bloque jamais l'inscription si la table manque.
async function noterInscription(req, d) {
  try {
    await pool.query(
      `INSERT INTO finance_inscriptions (etablissement_id, etudiant_id, annee_academique, type, filiere_nom, niveau,
         frais_inscription, frais_scolarite, montant_verse, mode, versement_id, derogation, motif_derogation, statut, observation, enregistre_par)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [req.etablissementId, d.etudiant_id, d.annee, d.type, d.filiere_nom || null, d.niveau || null,
        nombre(d.frais_inscription), nombre(d.frais_scolarite), nombre(d.montant_verse), d.mode || null,
        d.versement_id || null, d.derogation === true, d.motif || null, d.statut || 'payee', d.observation || null, qui(req)]);
  } catch (e) { console.error('[finances.noterInscription] table finance_inscriptions absente ?', e.message); }
}

// Appelle la création d'étudiant existante (etudiants.controller) et récupère sa réponse.
function creerEtudiantExistant(req, donnees) {
  const { inscrireEtudiant } = require('./etudiants.controller');
  return new Promise((resolve) => {
    let status = 200;
    const faux = { status(c) { status = c; return this; }, json(b) { resolve({ status, body: b }); return this; } };
    inscrireEtudiant({ body: donnees, etablissementId: req.etablissementId, user: req.user, query: {}, headers: req.headers }, faux)
      .catch(() => resolve({ status: 500, body: { success: false, message: "Erreur lors de l'inscription." } }));
  });
}

// ── Affectés de l'État (quittance Campus Faso) ─────────────────────────────
function lireQuittance(numero, date) {
  const n = String(numero || '').trim().slice(0, 60);
  const d = String(date || '').slice(0, 10);
  if (n.length < 3) return { erreur: 'Le numéro de la quittance Campus Faso est obligatoire.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(new Date(d).getTime())) return { erreur: 'La date de la quittance est obligatoire.' };
  return { numero: n, date: d };
}
const texteQuittance = (q) => `Affecté de l'État — quittance Campus Faso n° ${q.numero} du ${q.date.split('-').reverse().join('/')}`;

// Renvoie un message d'erreur si la quittance est déjà utilisée (autre étudiant, ou même étudiant cette année).
async function quittanceExistante(etab, numero, etudiantId, annee) {
  const a = await pool.query(
    `SELECT etudiant_id::text AS k FROM finance_quittances WHERE etablissement_id = $1 AND LOWER(numero) = LOWER($2) LIMIT 1`, [etab, numero]);
  if (a.rows.length) return 'Ce numéro de quittance a déjà été enregistré. Chaque quittance ne sert qu\'une fois.';
  if (etudiantId) {
    const b = await pool.query(
      `SELECT 1 FROM finance_quittances WHERE etudiant_id = $1::text AND annee_academique = $2 LIMIT 1`, [String(etudiantId), annee]);
    if (b.rows.length) return 'Une quittance a déjà été enregistrée pour cet étudiant cette année.';
  }
  return null;
}

// Marque l'étudiant « affecté », enregistre sa quittance de l'année et lève un éventuel blocage des notes.
async function enregistrerAffecte(req, etudiantId, annee, type, q) {
  const etab = req.etablissementId;
  const ins = await pool.query(
    `INSERT INTO finance_quittances (etablissement_id, etudiant_id, annee_academique, type, numero, date_quittance, cree_par)
     VALUES ($1,$2::text,$3,$4,$5,$6::date,$7) RETURNING id`, [etab, String(etudiantId), annee, type, q.numero, q.date, qui(req)]);
  const deja = await pool.query('SELECT 1 FROM finance_affectes WHERE etudiant_id = $1::text', [String(etudiantId)]);
  let cree = false;
  if (!deja.rows.length) {
    await pool.query('INSERT INTO finance_affectes (etudiant_id, etablissement_id, cree_par) VALUES ($1::text,$2,$3)', [String(etudiantId), etab, qui(req)]);
    cree = true;
  }
  await pool.query('DELETE FROM finance_blocages WHERE etudiant_id::text = $1', [String(etudiantId)]).catch(() => {});
  return { quittanceId: ins.rows[0].id, affecteCree: cree };
}

const inscrireAvecPaiement = wrap('inscrireAvecPaiement', async (req, res) => {
  const e = (req.body && req.body.etudiant) || {};
  const p = (req.body && req.body.paiement) || {};
  const caps = req.capacites || [];
  const nomFiliere = String(e.filiere || '').trim();
  if (!nomFiliere) return res.status(400).json({ success: false, message: 'Filière requise.' });
  const f = await pool.query('SELECT id, domaine FROM filieres WHERE LOWER(TRIM(nom)) = LOWER($1) AND etablissement_id = $2',
    [nomFiliere, req.etablissementId]);
  if (!f.rows[0]) return res.status(400).json({ success: false, message: `Filière « ${nomFiliere} » introuvable.` });

  const annee = /^\d{4}\D+\d{4}$/.test(String(p.annee || '')) ? String(p.annee) : await anneeCourante(req);
  const crit = { filiere_id: f.rows[0].id, domaine: f.rows[0].domaine, niveau: e.niveau };
  let frais = await fraisInscription(req.etablissementId, annee, crit);
  let fraisSco = await fraisParType(req.etablissementId, annee, crit, 'scolarite');
  // Affecté de l'État : ni frais d'inscription ni scolarité, mais une quittance Campus Faso est exigée.
  const affecte = req.body && req.body.affecte === true;
  let quittance = null;
  if (affecte) {
    if (!caps.includes('remises')) return res.status(403).json({ success: false, message: "Seul le Responsable Finance peut inscrire un affecté de l'État." });
    const lue = lireQuittance((req.body.quittance || {}).numero, (req.body.quittance || {}).date);
    if (lue.erreur) return res.status(400).json({ success: false, message: lue.erreur });
    const dup = await quittanceExistante(req.etablissementId, lue.numero, null, annee);
    if (dup) return res.status(409).json({ success: false, message: dup });
    quittance = lue; frais = 0; fraisSco = 0;
  }
  const montant = affecte ? 0 : nombre(p.montant);
  const mode = p.mode || 'especes';
  if (!(montant >= 0)) return res.status(400).json({ success: false, message: 'Montant invalide.' });
  if (!MODES_MANUELS.includes(mode)) return res.status(400).json({ success: false, message: 'Mode de paiement invalide.' });
  if (montant > 0 && ['virement', 'cheque'].includes(mode) && !String(p.reference || '').trim()) {
    return res.status(400).json({ success: false, message: mode === 'cheque' ? 'Le numéro du chèque est obligatoire.' : 'La référence du virement est obligatoire.' });
  }
  const derogation = p.derogation === true;
  if (montant < frais) {
    if (!derogation) {
      return res.status(409).json({ success: false, code: 'FRAIS_MINIMUM', frais,
        message: `Les frais d'inscription (${frais} FCFA) doivent être payés pour inscrire l'étudiant.` });
    }
    if (!caps.includes('remises')) {
      return res.status(403).json({ success: false, message: 'Seul le Responsable Finance peut accorder une dérogation.' });
    }
    if (!String(p.motif_derogation || '').trim()) {
      return res.status(400).json({ success: false, message: 'Le motif de la dérogation est obligatoire.' });
    }
  }

  // 1) Création du compte (même contrôles que l'ancienne inscription).
  const cree = await creerEtudiantExistant(req, e);
  if (cree.status !== 201 || !cree.body || cree.body.success === false) {
    return res.status(cree.status >= 400 ? cree.status : 500).json(cree.body || { success: false, message: "Erreur lors de l'inscription." });
  }
  const etu = cree.body.etudiant || {};

  // 2) Premier paiement. S'il échoue, on retire le compte (sinon : compte sans paiement).
  let versement = null;
  if (montant > 0) {
    const note = ["Frais d'inscription", derogation && montant < frais ? `Dérogation : ${String(p.motif_derogation).trim()}` : null,
      p.note ? String(p.note).trim() : null].filter(Boolean).join(' — ');
    try {
      const r = await pool.query(
        `INSERT INTO finance_versements (etablissement_id, etudiant_id, annee_academique, montant, mode, reference, note, statut, enregistre_par, confirmed_at, canal)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'reussi',$8,NOW(),'caisse') RETURNING *`,
        [req.etablissementId, etu.id, annee, montant, mode, p.reference || null, note, qui(req)]);
      versement = r.rows[0];
      versement.numero_recu = await creerRecu({ query: (sql, prm) => pool.query(sql, prm) }, versement.id, annee);
    } catch (err) {
      console.error('[finances.inscrireAvecPaiement] paiement', err);
      let retire = true;
      try {
        if (versement) await pool.query('DELETE FROM finance_versements WHERE id = $1', [versement.id]);
        await pool.query('DELETE FROM parent_etudiants WHERE etudiant_id = $1', [etu.id]).catch(() => {});
        await pool.query('DELETE FROM etudiants WHERE id = $1', [etu.id]);
        await pool.query('DELETE FROM users WHERE id = $1', [etu.userId]);
      } catch (e2) { retire = false; console.error('[finances.inscrireAvecPaiement] retrait', e2.message); }
      return res.status(500).json({ success: false,
        message: retire ? "Le paiement n'a pas pu être enregistré : l'inscription a été annulée. Réessayez."
          : `Le compte ${cree.body.matricule} a été créé mais le paiement a échoué : enregistrez-le depuis la fiche de l'étudiant.` });
    }
    notifierPaiement({ id: etu.id, user_id: etu.userId }, montant).catch(() => {});
  }
  if (affecte) {
    try { await enregistrerAffecte(req, etu.id, annee, 'inscription', quittance); }
    catch (err) {
      console.error('[finances.inscrireAvecPaiement] affecté', err);
      let retire = true;
      try {
        await pool.query('DELETE FROM parent_etudiants WHERE etudiant_id = $1', [etu.id]).catch(() => {});
        await pool.query('DELETE FROM etudiants WHERE id = $1', [etu.id]);
        await pool.query('DELETE FROM users WHERE id = $1', [etu.userId]);
      } catch (e2) { retire = false; }
      return res.status(500).json({ success: false,
        message: retire ? "La quittance n'a pas pu être enregistrée : l'inscription a été annulée. Réessayez."
          : `Le compte ${cree.body.matricule} a été créé mais la quittance n'a pas été enregistrée : refaites-la depuis la réinscription.` });
    }
  }
  await noterInscription(req, { etudiant_id: etu.id, annee, type: 'nouvelle', filiere_nom: nomFiliere, niveau: e.niveau,
    frais_inscription: frais, frais_scolarite: fraisSco, montant_verse: montant, mode: affecte ? null : mode, versement_id: versement ? versement.id : null,
    derogation: derogation && montant < frais, motif: p.motif_derogation,
    observation: affecte ? texteQuittance(quittance) : p.note, statut: (montant > 0 || affecte) ? 'payee' : 'en_attente' });

  res.status(201).json({ success: true, matricule: cree.body.matricule, etudiant: etu, frais_inscription: frais,
    derogation: derogation && montant < frais, versement_id: versement ? versement.id : null,
    affecte, numero_recu: versement ? versement.numero_recu : null, montant_paye: montant,
    notifications: cree.body.notifications || null });
});


// ═══ PAGE « INSCRIPTIONS & RÉINSCRIPTIONS » ═════════════════════════════════
const getInscriptionsResume = wrap('getInscriptionsResume', async (req, res) => {
  const etab = req.etablissementId;
  const annee = await anneeCourante(req);
  let nouveaux = 0; let verse = 0; let attendu = 0; let attenteLignes = 0; let recentes = [];
  try {
    const k = await pool.query(
      `SELECT type, COUNT(*) AS n, COALESCE(SUM(montant_verse),0) AS verse, COALESCE(SUM(frais_inscription),0) AS frais,
              SUM(CASE WHEN statut = 'en_attente' THEN 1 ELSE 0 END) AS att
       FROM finance_inscriptions WHERE etablissement_id = $1::text AND annee_academique = $2 GROUP BY type`, [etab, annee]);
    for (const r of k.rows) {
      if (r.type === 'nouvelle') nouveaux = Number(r.n);
      verse += nombre(r.verse); attendu += nombre(r.frais); attenteLignes += Number(r.att || 0);
    }
    recentes = (await pool.query(
      `SELECT i.id, i.type, i.filiere_nom, i.niveau, i.montant_verse, i.statut, i.created_at, e.nom, e.prenoms, e.matricule
       FROM finance_inscriptions i JOIN etudiants e ON e.id::text = i.etudiant_id
       WHERE i.etablissement_id = $1::text AND i.annee_academique = $2 ORDER BY i.created_at DESC LIMIT 6`, [etab, annee])).rows;
  } catch (e) { console.error('[finances.inscriptionsResume] finance_inscriptions', e.message); }

  let reins = 0; let attenteReins = 0;
  try {
    const a = await pool.query("SELECT libelle FROM annees_academiques WHERE statut = 'en_cours' AND etablissement_id = $1 LIMIT 1", [etab]);
    const lib = a.rows[0] && a.rows[0].libelle;
    if (lib) {
      const c = await pool.query(
        `SELECT r.statut, COUNT(*) AS n FROM reinscriptions r JOIN etudiants e ON e.id = r.etudiant_id
         WHERE r.annee_academique = $1 AND e.etablissement_id = $2 GROUP BY r.statut`, [lib, etab]);
      for (const r of c.rows) {
        if (r.statut === 'validee') reins = Number(r.n);
        if (r.statut === 'demandee' || r.statut === 'a_faire') attenteReins += Number(r.n);
      }
    }
  } catch (e) { console.error('[finances.inscriptionsResume] reinscriptions', e.message); }

  let tarification = [];
  try {
    const grilles = await chargerGrilles(etab, annee);
    const fil = await pool.query('SELECT id, nom, domaine FROM filieres WHERE etablissement_id = $1', [etab]);
    tarification = grilles.filter((g) => g.type === 'scolarite' && g.actif !== false).slice(0, 6).map((g) => {
      const f = fil.rows.find((x) => String(x.id) === String(g.filiere_id));
      const faux = { id: null, filiere_id: g.filiere_id || null, domaine: g.domaine || (f && f.domaine) || null, niveau: g.niveau || null };
      const insc = grilles.filter((x) => x.type === 'inscription' && x.actif !== false && grilleApplicable(x, faux))
        .reduce((t, x) => t + nombre(x.montant_total), 0);
      return { filiere: (f && f.nom) || g.domaine || 'Toutes', niveau: g.niveau || 'Tous', inscription: insc,
        scolarite: nombre(g.montant_total), tranches: (g.tranches || []).length };
    });
  } catch (e) { console.error('[finances.inscriptionsResume] tarification', e.message); }

  res.json({ success: true, annee,
    kpis: { nouveaux, reinscriptions: reins, encaisse: verse, taux: attendu > 0 ? Math.min(100, Math.round((verse / attendu) * 100)) : null,
      attente: attenteReins + attenteLignes },
    recentes, tarification, repartition: { nouveaux, reinscriptions: reins } });
});

const getInscriptions = wrap('getInscriptions', async (req, res) => {
  const annee = await anneeCourante(req);
  const p = [req.etablissementId, annee];
  let w = 'i.etablissement_id = $1::text AND i.annee_academique = $2';
  if (['nouvelle', 'reinscription'].includes(req.query.type)) { p.push(req.query.type); w += ` AND i.type = $${p.length}`; }
  if (req.query.q) { p.push(`%${String(req.query.q).toLowerCase()}%`); w += ` AND LOWER(e.nom || ' ' || COALESCE(e.prenoms,'') || ' ' || e.matricule) LIKE $${p.length}`; }
  let liste = [];
  try {
    liste = (await pool.query(
      `SELECT i.id, i.type, i.filiere_nom, i.niveau, i.montant_verse, i.mode, i.statut, i.derogation, i.created_at,
              (SELECT q.numero FROM finance_quittances q WHERE q.etudiant_id = i.etudiant_id AND q.annee_academique = i.annee_academique LIMIT 1) AS quittance,
              e.id AS etudiant_id, e.nom, e.prenoms, e.matricule
       FROM finance_inscriptions i JOIN etudiants e ON e.id::text = i.etudiant_id WHERE ${w} ORDER BY i.created_at DESC LIMIT 300`, p)).rows;
  } catch (e) { console.error('[finances.getInscriptions]', e.message); }
  res.json({ success: true, annee, liste });
});

// Réinscriptions (circuit existant : reinscriptions.controller) vues par la Finance.
const getReinscriptionsFinance = wrap('getReinscriptionsFinance', async (req, res) => {
  const etab = req.etablissementId;
  const a = await pool.query("SELECT libelle FROM annees_academiques WHERE statut = 'en_cours' AND etablissement_id = $1 LIMIT 1", [etab]);
  const lib = a.rows[0] && a.rows[0].libelle;
  if (!lib) return res.json({ success: true, annee: null, compteurs: {}, liste: [] });
  const c = await pool.query(
    `SELECT r.statut, COUNT(*) AS n FROM reinscriptions r JOIN etudiants e ON e.id = r.etudiant_id
     WHERE r.annee_academique = $1 AND e.etablissement_id = $2 GROUP BY r.statut`, [lib, etab]);
  const compteurs = { a_faire: 0, demandee: 0, validee: 0, refusee: 0 };
  c.rows.forEach((x) => { compteurs[x.statut] = Number(x.n); });
  const st = String(req.query.statut || 'attente');
  const p = [lib, etab];
  let w = 'r.annee_academique = $1 AND e.etablissement_id = $2';
  if (st === 'attente') w += " AND r.statut IN ('demandee','a_faire')";
  else if (['a_faire', 'demandee', 'validee', 'refusee'].includes(st)) { p.push(st); w += ` AND r.statut = $${p.length}`; }
  const r = await pool.query(
    `SELECT r.id, r.statut, r.niveau_precedent, r.niveau_cible, r.decision_precedente, r.montant, r.reference_recu,
            r.demandee_at, r.validee_at, e.id AS etudiant_id, e.matricule, e.nom, e.prenoms, f.nom AS filiere_nom,
            (SELECT fr.montant FROM frais_reinscription fr WHERE fr.etablissement_id = e.etablissement_id AND fr.niveau = r.niveau_cible) AS montant_prevu,
            EXISTS (SELECT 1 FROM finance_affectes a WHERE a.etudiant_id = e.id::text) AS affecte
     FROM reinscriptions r JOIN etudiants e ON e.id = r.etudiant_id LEFT JOIN filieres f ON f.id = r.filiere_id
     WHERE ${w} ORDER BY r.demandee_at NULLS LAST, e.nom, e.prenoms LIMIT 300`, p);
  res.json({ success: true, annee: lib, compteurs,
    liste: r.rows.map((x) => ({ ...x, montant: x.montant === null ? null : Number(x.montant),
      montant_prevu: x.montant_prevu === null ? null : Number(x.montant_prevu) })) });
});

// Réinscription d'un affecté de l'État : 0 FCFA, quittance Campus Faso (numéro + date) obligatoire chaque année.
async function validerReinscriptionAffecte(req, res) {
  const p = req.body || {};
  const caps = req.capacites || [];
  const q = lireQuittance(p.quittance_numero, p.quittance_date);
  if (q.erreur) return res.status(400).json({ success: false, message: q.erreur });
  const s = await pool.query(
    `SELECT r.*, e.user_id, e.nom, e.prenoms, e.filiere_nom AS filiere_nom_e
     FROM reinscriptions r JOIN etudiants e ON e.id = r.etudiant_id WHERE r.id = $1 AND e.etablissement_id = $2`,
    [req.params.id, req.etablissementId]);
  const r = s.rows[0];
  if (!r) return res.status(404).json({ success: false, message: 'Réinscription introuvable.' });
  if (r.statut === 'validee') return res.status(409).json({ success: false, message: 'Réinscription déjà validée.' });
  const flag = await pool.query('SELECT 1 FROM finance_affectes WHERE etudiant_id = $1::text', [String(r.etudiant_id)]);
  if (!flag.rows.length && !caps.includes('remises')) {
    return res.status(403).json({ success: false, message: "Seul le Responsable Finance peut déclarer un étudiant affecté de l'État." });
  }
  const annee = /^\d{4}\D+\d{4}$/.test(String(p.annee || '')) ? String(p.annee) : await anneeCourante(req);
  const dup = await quittanceExistante(req.etablissementId, q.numero, r.etudiant_id, annee);
  if (dup) return res.status(409).json({ success: false, message: dup });

  const enr = await enregistrerAffecte(req, r.etudiant_id, annee, 'reinscription', q);
  const v = await appeler(require('./reinscriptions.controller').valider, req,
    { params: { id: req.params.id }, body: { reference_recu: `QUITTANCE-${q.numero}`, montant: 0 } });
  if (v.status >= 400 || !v.body || v.body.success === false) {
    await pool.query('DELETE FROM finance_quittances WHERE id = $1', [enr.quittanceId]).catch(() => {});
    if (enr.affecteCree) await pool.query('DELETE FROM finance_affectes WHERE etudiant_id = $1::text', [String(r.etudiant_id)]).catch(() => {});
    return res.status(v.status >= 400 ? v.status : 500).json(v.body || { success: false, message: 'Validation impossible.' });
  }
  await noterInscription(req, { etudiant_id: r.etudiant_id, annee, type: 'reinscription', filiere_nom: r.filiere_nom_e, niveau: r.niveau_cible,
    frais_inscription: 0, frais_scolarite: 0, montant_verse: 0, mode: null, versement_id: null,
    observation: [texteQuittance(q), p.note ? String(p.note).trim() : null].filter(Boolean).join(' — '), statut: 'payee' });
  res.status(201).json({ success: true, message: v.body.message || 'Réinscription validée.', numero_recu: null, montant_paye: 0, quittance: q.numero });
}

const validerReinscriptionFinance = wrap('validerReinscriptionFinance', async (req, res) => {
  const p = req.body || {};
  const caps = req.capacites || [];
  if (p.affecte === true) return validerReinscriptionAffecte(req, res);
  const montant = nombre(p.montant);
  const mode = p.mode || 'especes';
  if (!(montant >= 0)) return res.status(400).json({ success: false, message: 'Montant invalide.' });
  if (!MODES_MANUELS.includes(mode)) return res.status(400).json({ success: false, message: 'Mode de paiement invalide.' });
  if (montant > 0 && ['virement', 'cheque'].includes(mode) && !String(p.reference || '').trim()) {
    return res.status(400).json({ success: false, message: mode === 'cheque' ? 'Le numéro du chèque est obligatoire.' : 'La référence du virement est obligatoire.' });
  }
  const s = await pool.query(
    `SELECT r.*, e.user_id, e.nom, e.prenoms, e.filiere_nom AS filiere_nom_e
     FROM reinscriptions r JOIN etudiants e ON e.id = r.etudiant_id WHERE r.id = $1 AND e.etablissement_id = $2`,
    [req.params.id, req.etablissementId]);
  const r = s.rows[0];
  if (!r) return res.status(404).json({ success: false, message: 'Réinscription introuvable.' });
  if (r.statut === 'validee') return res.status(409).json({ success: false, message: 'Réinscription déjà validée.' });
  const flagAff = await pool.query('SELECT 1 FROM finance_affectes WHERE etudiant_id = $1::text', [String(r.etudiant_id)]);
  if (flagAff.rows.length) return res.status(409).json({ success: false, code: 'AFFECTE',
    message: "Cet étudiant est affecté de l'État : enregistrez sa nouvelle quittance Campus Faso." });
  const fr = await pool.query('SELECT montant FROM frais_reinscription WHERE etablissement_id = $1 AND niveau = $2', [req.etablissementId, r.niveau_cible]);
  const prevu = fr.rows[0] ? nombre(fr.rows[0].montant) : 0;
  const derogation = p.derogation === true;
  if (montant < prevu) {
    if (!derogation) return res.status(409).json({ success: false, code: 'FRAIS_MINIMUM', frais: prevu,
      message: `Les frais de réinscription (${prevu} FCFA) doivent être payés.` });
    if (!caps.includes('remises')) return res.status(403).json({ success: false, message: 'Seul le Responsable Finance peut accorder une dérogation.' });
    if (!String(p.motif_derogation || '').trim()) return res.status(400).json({ success: false, message: 'Le motif de la dérogation est obligatoire.' });
  }
  const annee = /^\d{4}\D+\d{4}$/.test(String(p.annee || '')) ? String(p.annee) : await anneeCourante(req);

  let versement = null;
  let reference = 'DEROGATION';
  if (montant > 0) {
    const note = [`Frais de réinscription (${r.niveau_precedent || '?'} → ${r.niveau_cible})`,
      derogation && montant < prevu ? `Dérogation : ${String(p.motif_derogation).trim()}` : null, p.note ? String(p.note).trim() : null]
      .filter(Boolean).join(' — ');
    const ins = await pool.query(
      `INSERT INTO finance_versements (etablissement_id, etudiant_id, annee_academique, montant, mode, reference, note, statut, enregistre_par, confirmed_at, canal)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'reussi',$8,NOW(),'caisse') RETURNING *`,
      [req.etablissementId, r.etudiant_id, annee, montant, mode, p.reference || null, note, qui(req)]);
    versement = ins.rows[0];
    try { reference = await creerRecu({ query: (sql, prm) => pool.query(sql, prm) }, versement.id, annee); }
    catch (e) { await pool.query('DELETE FROM finance_versements WHERE id = $1', [versement.id]).catch(() => {}); throw e; }
  }
  // La validation du circuit existant change le niveau de l'étudiant.
  const v = await appeler(require('./reinscriptions.controller').valider, req,
    { params: { id: req.params.id }, body: { reference_recu: reference, montant } });
  if (v.status >= 400 || !v.body || v.body.success === false) {
    if (versement) await pool.query('DELETE FROM finance_versements WHERE id = $1', [versement.id]).catch(() => {});
    return res.status(v.status >= 400 ? v.status : 500).json(v.body || { success: false, message: 'Validation impossible.' });
  }
  if (montant > 0) notifierPaiement({ id: r.etudiant_id, user_id: r.user_id }, montant).catch(() => {});
  await noterInscription(req, { etudiant_id: r.etudiant_id, annee, type: 'reinscription', filiere_nom: r.filiere_nom_e, niveau: r.niveau_cible,
    frais_inscription: prevu, frais_scolarite: 0, montant_verse: montant, mode, versement_id: versement ? versement.id : null,
    derogation: derogation && montant < prevu, motif: p.motif_derogation, observation: p.note, statut: 'payee' });
  res.status(201).json({ success: true, message: v.body.message || 'Réinscription validée.', numero_recu: versement ? reference : null, montant_paye: montant });
});

// Étudiants sans réinscription préparée pour l'année en cours (recherche) + niveaux proposables.
const getHorsListeReinscription = wrap('getHorsListeReinscription', async (req, res) => {
  const etab = req.etablissementId;
  const a = await pool.query("SELECT libelle FROM annees_academiques WHERE statut = 'en_cours' AND etablissement_id = $1 LIMIT 1", [etab]);
  const lib = a.rows[0] && a.rows[0].libelle;
  const niv = new Set(['Licence 1', 'Licence 2', 'Licence 3', 'Master 1', 'Master 2']);
  const n1 = await pool.query('SELECT niveau FROM frais_reinscription WHERE etablissement_id = $1', [etab]);
  const n2 = await pool.query("SELECT DISTINCT niveau FROM etudiants WHERE etablissement_id = $1 AND COALESCE(niveau, '') <> ''", [etab]);
  [...n1.rows, ...n2.rows].forEach((x) => { if (x.niveau) niv.add(String(x.niveau)); });
  const niveaux = [...niv].sort();
  const q = String(req.query.q || '').trim().toLowerCase();
  if (!lib || q.length < 2) return res.json({ success: true, annee: lib || null, niveaux, liste: [] });
  const r = await pool.query(
    `SELECT e.id, e.matricule, e.nom, e.prenoms, e.niveau, e.filiere_nom,
            EXISTS (SELECT 1 FROM finance_affectes a WHERE a.etudiant_id = e.id::text) AS affecte
     FROM etudiants e
     WHERE e.etablissement_id = $1
       AND LOWER(COALESCE(e.nom, '') || ' ' || COALESCE(e.prenoms, '') || ' ' || COALESCE(e.matricule, '')) LIKE $2
       AND NOT EXISTS (SELECT 1 FROM reinscriptions r WHERE r.etudiant_id = e.id AND r.annee_academique = $3)
     ORDER BY e.nom, e.prenoms LIMIT 30`, [etab, `%${q}%`, lib]);
  res.json({ success: true, annee: lib, niveaux, liste: r.rows });
});

// Crée la réinscription « à faire » d'un étudiant absent de la liste préparée, puis la renvoie comme une ligne de la liste.
const creerReinscriptionHorsListe = wrap('creerReinscriptionHorsListe', async (req, res) => {
  const etab = req.etablissementId;
  const a = await pool.query("SELECT libelle FROM annees_academiques WHERE statut = 'en_cours' AND etablissement_id = $1 LIMIT 1", [etab]);
  const lib = a.rows[0] && a.rows[0].libelle;
  if (!lib) return res.status(400).json({ success: false, message: 'Aucune année académique en cours.' });
  const niveau = String((req.body || {}).niveau_cible || '').trim().slice(0, 60);
  if (!niveau) return res.status(400).json({ success: false, message: 'Choisis le niveau de destination.' });
  const etu = await trouverEtudiant(etab, (req.body || {}).etudiant_id);
  if (!etu) return res.status(404).json({ success: false, message: 'Étudiant introuvable.' });
  const deja = await pool.query('SELECT statut FROM reinscriptions WHERE etudiant_id = $1 AND annee_academique = $2', [etu.id, lib]);
  if (deja.rows.length) {
    return res.status(409).json({ success: false,
      message: deja.rows[0].statut === 'validee' ? 'Cet étudiant est déjà réinscrit pour cette année.' : 'Cet étudiant a déjà une réinscription en attente : cherche-le dans la liste.' });
  }
  // Colonnes obligatoires inconnues de ce formulaire : on le dit clairement plutôt que d'échouer en silence.
  const fournis = new Set(['id', 'etudiant_id', 'annee_academique', 'statut', 'niveau_precedent', 'niveau_cible', 'filiere_id']);
  const req2 = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'reinscriptions' AND is_nullable = 'NO' AND column_default IS NULL");
  const manquants = req2.rows.map((x) => x.column_name).filter((c) => !fournis.has(c));
  if (manquants.length) {
    return res.status(500).json({ success: false, message: `La table des réinscriptions exige aussi : ${manquants.join(', ')}. Préviens le développeur.` });
  }
  const ins = await pool.query(
    `INSERT INTO reinscriptions (etudiant_id, annee_academique, statut, niveau_precedent, niveau_cible, filiere_id)
     VALUES ($1,$2,'a_faire',$3,$4,$5) RETURNING id`,
    [etu.id, lib, etu.niveau || null, niveau, etu.filiere_id || null]);
  const out = await pool.query(
    `SELECT r.id, r.statut, r.niveau_precedent, r.niveau_cible, r.decision_precedente, r.montant, r.reference_recu,
            r.demandee_at, r.validee_at, e.id AS etudiant_id, e.matricule, e.nom, e.prenoms, f.nom AS filiere_nom,
            (SELECT fr.montant FROM frais_reinscription fr WHERE fr.etablissement_id = e.etablissement_id AND fr.niveau = r.niveau_cible) AS montant_prevu,
            EXISTS (SELECT 1 FROM finance_affectes a WHERE a.etudiant_id = e.id::text) AS affecte
     FROM reinscriptions r JOIN etudiants e ON e.id = r.etudiant_id LEFT JOIN filieres f ON f.id = r.filiere_id
     WHERE r.id = $1`, [ins.rows[0].id]);
  const x = out.rows[0];
  res.status(201).json({ success: true, message: 'Réinscription créée.',
    reinscription: { ...x, montant: x.montant === null ? null : Number(x.montant), montant_prevu: x.montant_prevu === null ? null : Number(x.montant_prevu) } });
});

const refuserReinscriptionFinance = wrap('refuserReinscriptionFinance', async (req, res) => {
  const v = await appeler(require('./reinscriptions.controller').refuser, req,
    { params: { id: req.params.id }, body: { motif: (req.body || {}).motif } });
  res.status(v.status).json(v.body);
});

// ═══ AUTOMATISATION QUOTIDIENNE (planificateur) ═════════════════════════════
// Lancée chaque matin par services/finance.planificateur.js, seulement si « Blocage automatique »
// est activé dans les paramètres. Trois actions, dans cet ordre de priorité, par étudiant en retard :
//   1. blocage des notes si le retard dépasse le délai de tolérance ;
//   2. sinon rappel avant blocage (X jours avant la date de blocage) ;
//   3. sinon relance hebdomadaire des impayés (option « Notifier les parents en cas d'impayé »).
async function anneeEtablissement(etab) {
  const r = await pool.query(
    `SELECT annee_academique FROM finance_grilles WHERE etablissement_id = $1 AND actif = TRUE ORDER BY annee_academique DESC LIMIT 1`, [etab]);
  return r.rows[0]?.annee_academique || anneeParDefaut();
}
function joursDeRetard(s) {
  const d = (s.lignes || []).flatMap((l) => l.tranches || [])
    .filter((t) => t.statut === 'en_retard' && t.echeance).map((t) => new Date(t.echeance)).sort((a, b) => a - b)[0];
  return d ? Math.floor((Date.now() - d.getTime()) / 86400000) : null;
}
// Notification à l'étudiant et à ses parents (+ SMS au parent si le canal le demande).
async function prevenirEtudiant(e, titre, texte, canal) {
  const faits = [];
  if (canal !== 'sms') {
    try {
      if (e.user_id) await envoyerNotificationAuto(e.user_id, titre, texte, 'scolarite', { tab: 'scolarite' });
      const p = await pool.query(
        `SELECT p.user_id FROM parents p JOIN parent_etudiants pe ON pe.parent_id = p.id WHERE pe.etudiant_id = $1 AND p.user_id IS NOT NULL`, [e.id]);
      for (const row of p.rows) await envoyerNotificationAuto(row.user_id, titre, texte, 'scolarite', { tab: 'scolarite' });
      faits.push('notification');
    } catch (err) { console.error('[auto] notif', err.message); }
  }
  if ((canal === 'sms' || canal === 'sms_notification') && e.tel_parent) {
    try {
      const rs = await envoyerSMS(e.tel_parent, `ScolarHub : ${texte}`.slice(0, 300));
      if (!(rs && rs.success === false)) faits.push('sms');
    } catch (err) { console.error('[auto] sms', err.message); }
  }
  return faits;
}
async function executerAutomatisation(etab, { forcer = false } = {}) {
  const par = await chargerParametres(etab);
  if (!par.blocage.auto) return { actif: false };
  const jour = new Date().toISOString().slice(0, 10);
  const marque = `Tâche automatique du ${jour}`;
  if (!forcer) {
    const deja = await pool.query(
      `SELECT 1 FROM finance_parametres_historique WHERE etablissement_id = $1 AND resume LIKE $2 LIMIT 1`, [etab, `${marque}%`]);
    if (deja.rows.length) return { actif: true, deja: true };
  }
  // On pose la marque tout de suite : un redémarrage du serveur ne relancera pas la tâche.
  await pool.query('INSERT INTO finance_parametres_historique (etablissement_id, par, resume) VALUES ($1,$2,$3)',
    [etab, 'automatique', `${marque} : en cours`]).catch(() => {});

  const annee = await anneeEtablissement(etab);
  const [etus, grilles, tot] = await Promise.all([
    pool.query(`${SQL_ETUDIANTS} WHERE e.etablissement_id = $1`, [etab]),
    chargerGrilles(etab, annee), totauxParEtudiant(etab, annee)]);
  const delai = par.blocage.delai_jours;
  const rb = par.notifications.rappel_blocage, pi = par.notifications.parents_impaye;
  const canalRelance = ['notification', 'sms', 'sms_notification'].includes(pi.canal) ? pi.canal : 'notification'; // WhatsApp ne peut pas partir seul
  const bilan = { bloques: 0, rappels: 0, relances: 0 };
  for (const e of etus.rows) {
    const s = situationPour(e, grilles, tot);
    if (s.reste <= 0 || !(s.montant_en_retard > 0)) continue;
    const d = joursDeRetard(s);
    if (d === null) continue;
    const nom = `${e.prenoms} ${e.nom}`;
    let texte, faits = [];
    if (!s.bloque && d > delai) {
      await pool.query(
        `INSERT INTO finance_blocages (etudiant_id, etablissement_id, bloque, motif, par) VALUES ($1,$2,TRUE,$3,$4)
         ON CONFLICT (etudiant_id) DO UPDATE SET bloque = TRUE, motif = EXCLUDED.motif, par = EXCLUDED.par, depuis = NOW()`,
        [e.id, etab, par.blocage.message, 'automatique']);
      bilan.bloques += 1;
      texte = `L'accès aux notes et bulletins de ${nom} est suspendu : ${fcfa(s.montant_en_retard)} FCFA de scolarité sont en retard. Merci de régulariser auprès de l'administration.`;
      faits = await prevenirEtudiant(e, 'Accès aux notes suspendu', texte, 'notification');
    } else if (!s.bloque && rb.actif && delai - d >= 0 && delai - d <= rb.jours) {
      const reste = delai - d;
      texte = `Rappel : ${fcfa(s.montant_en_retard)} FCFA de scolarité sont en retard pour ${nom}. ` +
        (reste === 0 ? `L'accès aux notes sera suspendu demain` : `L'accès aux notes sera suspendu dans ${reste} jour${reste > 1 ? 's' : ''}`) + ` si le paiement n'est pas régularisé.`;
      faits = await prevenirEtudiant(e, 'Rappel avant blocage des notes', texte, 'notification');
      if (faits.length) bilan.rappels += 1;
    } else if (!s.bloque && pi.actif) {
      const derniere = tot.relances[String(e.id)];
      if (derniere && Date.now() - new Date(derniere).getTime() < 7 * 86400000) continue;
      texte = `Bonjour, il reste ${fcfa(s.reste)} FCFA de scolarité à régler pour ${nom} (dont ${fcfa(s.montant_en_retard)} FCFA en retard). Merci de passer à l'administration ou de payer depuis l'application.`;
      faits = await prevenirEtudiant(e, 'Rappel de scolarité', texte, canalRelance);
      if (faits.length) bilan.relances += 1;
    } else continue;
    if (texte) {
      await pool.query(`INSERT INTO finance_relances (etablissement_id, etudiant_id, message, canaux, envoye_par) VALUES ($1,$2,$3,$4,$5)`,
        [etab, e.id, texte, [...faits, 'page'], 'automatique']).catch((err) => console.error('[auto] relance', err.message));
    }
  }
  await pool.query('UPDATE finance_parametres_historique SET resume = $1 WHERE etablissement_id = $2 AND resume = $3',
    [`${marque} : ${bilan.bloques} bloqué(s), ${bilan.rappels} rappel(s), ${bilan.relances} relance(s)`, etab, `${marque} : en cours`]).catch(() => {});
  return { actif: true, ...bilan };
}

module.exports = {
  getInscriptionsResume, getInscriptions, getReinscriptionsFinance, validerReinscriptionFinance, refuserReinscriptionFinance,
  getHorsListeReinscription, creerReinscriptionHorsListe,
  getOptionsInscription, getFraisInscription, inscrireAvecPaiement,
  getDroits, getCaisseJour, cloturerCaisse, getClotures, getVersements,
  getGrilles, creerGrille, modifierGrille, supprimerGrille, dupliquerAnnee, getFraisReinscription, enregistrerFraisReinscription, getRelancesResume,
  getEtudiants, getEtudiantDetail, encaisser, annulerVersement, getRecu,
  ajouterRemise, supprimerRemise, definirBlocage, relancer,
  getMaSituation, getSituationEnfant, payer, confirmerPaiement, webhook,
  getDepenses, creerDepense, supprimerDepense, getRapport, getJournalCaisse, creerOperationCaisse, getEncaissements, verifierVersement, televerserJustificatif, getRecusResume, noterRapport,
  getBudgets, enregistrerBudgets, getParametres, enregistrerParametres, reinitialiserParametres, getHistoriqueParametres, appliquerBlocageAuto, chargerParametres, executerAutomatisation,
  accesNotesBloque, accesNotesBloqueParUser, etudiantsBloques, MESSAGE_BLOCAGE,
};
