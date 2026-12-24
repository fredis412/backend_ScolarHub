const pool = require('../config/db');

const { envoyerNotificationAuto } = require('./notifications.controller');
const { envoyerNotification } = require('../services/onesignal.service');
const { envoyerSMS } = require('../services/sms.service');

// ── Multi-établissement ─────────────────────────────────────────────────────
// req.etablissementId vient du jeton ; s'il est absent (anciens jetons), pas de filtre.
// Un appel est rattaché à l'établissement par sa filière (filieres.etablissement_id).
const filiereDeMonEtab = async (filiereId, etabId) => {
    if (!etabId) return true;
    if (filiereId === undefined || filiereId === null || filiereId === '') return false;
    const r = await pool.query('SELECT 1 FROM filieres WHERE id = $1 AND etablissement_id = $2', [filiereId, etabId]);
    return r.rows.length > 0;
};

// POST /api/appels - Créer un appel (présences) pour une classe/module
const createAppel = async (req, res) => {
    try {
        const { filiere_id, filiere_nom, niveau, module_id, presences } = req.body;
        const professeur_id = req.user.id;

        if (!filiere_id || !module_id) {
            return res.status(400).json({ success: false, message: 'filiere_id et module_id sont requis.' });
        }

        // Durée de la séance (heures) : sert au calcul des heures d'absence / de retard.
        let duree = parseFloat(req.body.duree_heures);
        if (!(duree > 0)) duree = 2;
        duree = Math.min(Math.max(duree, 0.5), 12);

        if (!(await filiereDeMonEtab(filiere_id, req.etablissementId))) {
            return res.status(404).json({ success: false, message: 'Filière introuvable.' });
        }

        // Fetch module_nom to use in notifications
        const moduleRes = await pool.query('SELECT nom FROM modules WHERE id = $1', [module_id]);
        const module_nom = moduleRes.rows.length > 0 ? moduleRes.rows[0].nom : 'Module';

        const appelResult = await pool.query(`
            INSERT INTO appels (filiere_id, filiere_nom, niveau, module_id, professeur_id, duree_heures)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING id
        `, [filiere_id, filiere_nom || '', niveau || 'Tous', module_id, professeur_id, duree]);

        const appel_id = appelResult.rows[0].id;

        const aEnvoyer = [];
        if (Array.isArray(presences) && presences.length > 0) {
            // Une seule requête pour retrouver tous les étudiants (au lieu d'une par étudiant).
            const statutParMatricule = new Map();
            for (const p of presences) {
                if (p && p.matricule) statutParMatricule.set(String(p.matricule), p.statut || 'present');
            }
            const matricules = [...statutParMatricule.keys()];
            if (matricules.length > 0) {
                const pe = [matricules];
                let filtreEtu = '';
                if (req.etablissementId) {
                    pe.push(req.etablissementId);
                    filtreEtu = ` AND etablissement_id = $${pe.length}`;
                }
                const etus = await pool.query(
                    `SELECT id, user_id, matricule, nom, prenoms, tel_parent FROM etudiants WHERE matricule = ANY($1::text[])${filtreEtu}`,
                    pe
                );
                const lignes = etus.rows.map(e => ({ e, statut: statutParMatricule.get(String(e.matricule)) || 'present' }));
                if (lignes.length > 0) {
                    // Une seule requête pour enregistrer toutes les présences.
                    await pool.query(
                        `INSERT INTO appel_presences (appel_id, etudiant_id, matricule, nom, prenoms, statut, arrivee_at)
                         SELECT $1, x.etudiant_id, x.matricule, NULLIF(x.nom, ''), NULLIF(x.prenoms, ''), x.statut,
                                CASE WHEN x.statut = 'retard' THEN CURRENT_TIMESTAMP END
                         FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[])
                              AS x(etudiant_id, matricule, nom, prenoms, statut)`,
                        [
                            appel_id,
                            lignes.map(l => l.e.id),
                            lignes.map(l => l.e.matricule),
                            lignes.map(l => l.e.nom || ''),
                            lignes.map(l => l.e.prenoms || ''),
                            lignes.map(l => l.statut),
                        ]
                    );
                    for (const l of lignes) if (l.statut === 'absent') aEnvoyer.push(l.e);
                }
            }
        }

        // On répond tout de suite au professeur ; les notifications et SMS aux absents
        // partent ensuite en arrière-plan (ils ne doivent jamais ralentir l'enregistrement).
        res.status(201).json({ success: true, message: 'Appel enregistré avec succès.', appel_id });

        if (aEnvoyer.length > 0) {
            (async () => {
                for (const etudiant of aEnvoyer) {
                    try {
                        if (etudiant.user_id) {
                            await envoyerNotificationAuto(
                                etudiant.user_id,
                                'Absence enregistrée',
                                `Vous avez été marqué(e) absent(e) au cours de ${module_nom} (${filiere_nom || ''}).`
                            );
                        }
                        // 🔔 Notification push OneSignal à l'étudiant absent
                        envoyerNotification({
                            titre: '⚠️ Absence enregistrée',
                            message: `Vous avez été marqué(e) absent(e) au cours de ${module_nom}${filiere_nom ? ' (' + filiere_nom + ')' : ''}.`,
                            destinataires: etudiant.matricule,
                            donnees: { type: 'absence', appel_id, module_nom },
                        }).catch(e => console.warn('[OneSignal] Erreur notif absence:', e.message));
                        if (etudiant.tel_parent) {
                            await envoyerSMS(
                                etudiant.tel_parent,
                                `ScolarHub : ${etudiant.prenoms} ${etudiant.nom} a ete marque(e) absent(e) au cours de ${module_nom} aujourd'hui.`
                            );
                        }
                    } catch (e) {
                        console.warn('[createAppel] notification absent', e.message);
                    }
                }
            })();
        }
        return;
    } catch (error) {
        console.error('[createAppel]', error);
        res.status(500).json({ success: false, message: 'Erreur lors de l\'enregistrement de l\'appel.' });
    }
};

// GET /api/appels - Liste des appels du professeur connecté
const getAppels = async (req, res) => {
    try {
        const professeur_id = req.user.id;
        const pa = [professeur_id];
        let filtreEtab = '';
        if (req.etablissementId) {
            pa.push(req.etablissementId);
            filtreEtab = ` AND a.filiere_id IN (SELECT id FROM filieres WHERE etablissement_id = $${pa.length})`;
        }
        const result = await pool.query(`
            SELECT a.*, m.nom AS module_nom,
                COUNT(ap.id) FILTER (WHERE ap.statut = 'present') AS nb_presents,
                COUNT(ap.id) FILTER (WHERE ap.statut = 'absent') AS nb_absents,
                COUNT(ap.id) FILTER (WHERE ap.statut = 'retard') AS nb_retards
            FROM appels a
            JOIN modules m ON a.module_id = m.id
            LEFT JOIN appel_presences ap ON ap.appel_id = a.id
            WHERE a.professeur_id = $1${filtreEtab}
            GROUP BY a.id, m.nom
            ORDER BY a.date_appel DESC, a.created_at DESC
        `, pa);

        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('[getAppels]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du chargement des appels.' });
    }
};

// GET /api/appels/:id - Détail d'un appel
const getAppelDetail = async (req, res) => {
    try {
        const { id } = req.params;
        const professeur_id = req.user.id;

        const appelResult = await pool.query(`
            SELECT a.*, m.nom AS module_nom
            FROM appels a
            JOIN modules m ON a.module_id = m.id
            WHERE a.id = $1
        `, [id]);
        const appel = appelResult.rows[0];
        if (!appel || !(await filiereDeMonEtab(appel.filiere_id, req.etablissementId))) {
            return res.status(404).json({ success: false, message: 'Appel non trouvé.' });
        }
        if (appel.professeur_id !== professeur_id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Accès refusé.' });
        }

        const presencesResult = await pool.query(`
            SELECT matricule, nom, prenoms, statut, arrivee_at FROM appel_presences WHERE appel_id = $1 ORDER BY nom
        `, [id]);

        res.json({ success: true, data: { ...appel, presences: presencesResult.rows } });
    } catch (error) {
        console.error('[getAppelDetail]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du chargement de l\'appel.' });
    }
};

// PUT /api/appels/:id - Modifier un appel
// (Pas de transaction BEGIN/COMMIT : la connexion passe par Supabase execute_sql, qui ne
//  les supporte pas. Une seule requête UPDATE est de toute façon « tout ou rien ».)
const updateAppel = async (req, res) => {
    try {
        const { id } = req.params;
        const { presences } = req.body;
        const professeur_id = req.user.id;

        const appelResult = await pool.query('SELECT professeur_id, filiere_id FROM appels WHERE id = $1', [id]);
        if (appelResult.rows.length === 0 || !(await filiereDeMonEtab(appelResult.rows[0].filiere_id, req.etablissementId))) return res.status(404).json({ success: false, message: 'Appel non trouvé.' });
        if (appelResult.rows[0].professeur_id !== professeur_id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Accès refusé.' });
        }

        if (Array.isArray(presences) && presences.length > 0) {
            const vus = new Map();
            for (const p of presences) if (p && p.matricule) vus.set(String(p.matricule), p.statut || 'present');
            if (vus.size > 0) {
                // Heure d'arrivée : posée quand la fiche passe à « retard » (conservée si déjà retard,
                // effacée pour tout autre statut). Une seule requête pour toute la classe.
                await pool.query(`
                    UPDATE appel_presences ap SET
                        arrivee_at = CASE WHEN x.statut = 'retard'
                            THEN COALESCE(CASE WHEN ap.statut = 'retard' THEN ap.arrivee_at END, CURRENT_TIMESTAMP)
                            ELSE NULL END,
                        statut = x.statut
                    FROM unnest($2::text[], $3::text[]) AS x(matricule, statut)
                    WHERE ap.appel_id = $1 AND ap.matricule = x.matricule
                `, [id, [...vus.keys()], [...vus.values()]]);
            }
        }
        res.json({ success: true, message: 'Appel mis à jour avec succès.' });
    } catch (error) {
        console.error('[updateAppel]', error);
        if (!res.headersSent) res.status(500).json({ success: false, message: 'Erreur lors de la mise à jour de l\'appel.' });
    }
};

module.exports = { createAppel, getAppels, getAppelDetail, updateAppel };