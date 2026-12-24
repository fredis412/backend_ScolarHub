const PDFDocument = require('pdfkit');
const pool = require('../config/db');
const { accesNotesBloque, accesNotesBloqueParUser, etudiantsBloques, MESSAGE_BLOCAGE } = require('./finances.controller'); // [FINANCES]
const { envoyerNotificationAuto } = require('./notifications.controller');
const { envoyerNotification } = require('../services/onesignal.service');
const { parseSemestre, niveauCompatible, niveauDuSemestre } = require('../utils/semestres');

// ── Multi-établissement ─────────────────────────────────────────────────────
// req.etablissementId vient du jeton (auth.middleware). S'il est absent (anciens
// jetons), aucun filtre n'est appliqué — comportement historique.
// Étudiants : colonne etudiants.etablissement_id. Sessions de notes : rattachées
// à l'établissement par leur filière (filieres.etablissement_id).
const etabEtu = (params, etabId, alias = 'e') => {
    if (!etabId) return '';
    params.push(etabId);
    return ` AND ${alias}.etablissement_id = $${params.length}`;
};
const etabSession = (params, etabId, alias = 'sn') => {
    if (!etabId) return '';
    params.push(etabId);
    return ` AND ${alias}.filiere_id IN (SELECT id FROM filieres WHERE etablissement_id = $${params.length})`;
};
async function filiereDeMonEtab(filiereId, etabId) {
    if (!etabId) return true;
    if (filiereId === undefined || filiereId === null || filiereId === '') return false;
    const r = await pool.query('SELECT 1 FROM filieres WHERE id = $1 AND etablissement_id = $2', [filiereId, etabId]);
    return r.rows.length > 0;
}

// Normalise une note reçue (nombre ou texte « 12,5 »). Renvoie null si invalide
// ou hors barème 0–20 (la base refuse de toute façon ces valeurs).
function normaliserNote(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || n > 20) return null;
    return Math.round(n * 100) / 100;
}

const getNotesEtudiant = async (req, res) => {
    try {
        const userId = req.user.id;
        // [FINANCES] accès suspendu par l'administration (scolarité à régulariser)
        const _blq = await accesNotesBloqueParUser(req.user.id);
        if (_blq.bloque) return res.status(403).json({ success: false, code: 'SCOLARITE_BLOQUEE', message: MESSAGE_BLOCAGE, motif: _blq.motif });
        const { semestre, annee_academique } = req.query;

        const params = [userId];
        let filtreSemestre = '';
        if (semestre) {
            params.push(semestre);
            filtreSemestre += ` AND sn.semestre = $${params.length}`;
        }
        if (annee_academique) {
            params.push(annee_academique);
            filtreSemestre += ` AND sn.annee_academique = $${params.length}`;
        }

        const result = await pool.query(`
            SELECT n.id, n.valeur AS note, n.mention, m.id AS module_id, m.nom AS module_nom, m.coefficient,
                   (SELECT COUNT(*) FROM notes_historique h WHERE h.note_id = n.id::text)::int AS nb_corrections,
                   (SELECT h.ancienne_valeur FROM notes_historique h WHERE h.note_id = n.id::text
                     ORDER BY h.created_at ASC LIMIT 1) AS valeur_initiale,
                   sn.date_session, sn.semestre, sn.annee_academique,
                   u.nom AS prof_nom, u.prenoms AS prof_prenoms
            FROM notes n
            JOIN modules m ON n.module_id = m.id
            JOIN etudiants e ON n.etudiant_id = e.id
            JOIN sessions_notes sn ON n.session_id = sn.id
            LEFT JOIN users u ON sn.professeur_id = u.id
            WHERE e.user_id = $1 AND sn.statut = 'validee'${filtreSemestre}
            ORDER BY m.nom
        `, params);

        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('[getNotesEtudiant]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du chargement des notes.' });
    }
};

const generateBulletinPdf = async (req, res) => {
    try {
        const etudiantId = req.params.etudiantId;

        if (req.user.role !== 'admin' && req.user.id !== etudiantId) {
            return res.status(403).json({ error: "Accès refusé : vous ne pouvez générer que votre propre bulletin." });
        }

        const studentParams = [etudiantId];
        const studentQuery = `SELECT nom, prenoms, matricule FROM users WHERE id = $1 AND (role ILIKE '%etudiant%' OR role ILIKE '%delegue%' OR role ILIKE '%bde%')${etabEtu(studentParams, req.etablissementId, 'users')}`;
        const studentResult = await pool.query(studentQuery, studentParams);

        if (studentResult.rows.length === 0) {
            return res.status(404).json({ error: "Étudiant non trouvé." });
        }

        const etudiant = studentResult.rows[0];

        const notesQuery = `
            SELECT m.nom AS matiere, m.coefficient, n.valeur AS note
            FROM notes n
            JOIN modules m ON n.module_id = m.id
            JOIN etudiants e ON n.etudiant_id = e.id
            JOIN sessions_notes sn ON n.session_id = sn.id
            WHERE e.user_id = $1 AND sn.statut = 'validee'
        `;

        const notesResult = await pool.query(notesQuery, [etudiantId]);
        const notes = notesResult.rows;

        const doc = new PDFDocument({ margin: 50 });

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename=bulletin_${etudiant.matricule}.pdf`);

        doc.pipe(res);

        doc.fontSize(20).text('ScolarHub - Bulletin de Notes', { align: 'center' });
        doc.moveDown();

        doc.fontSize(14).text(`Étudiant: ${etudiant.prenoms} ${etudiant.nom}`);
        doc.text(`Matricule: ${etudiant.matricule}`);
        doc.moveDown(2);

        doc.fontSize(12).font('Helvetica-Bold');
        doc.text('Matière', 50, doc.y);
        doc.text('Coef', 300, doc.y - doc.currentLineHeight());
        doc.text('Note', 400, doc.y - doc.currentLineHeight());

        let currentY = doc.y + 5;
        doc.moveTo(50, currentY).lineTo(450, currentY).stroke();
        currentY += 15;

        doc.font('Helvetica');
        let sumNotes = 0;
        let sumCoefs = 0;

        for (const row of notes) {
            let noteVal = parseFloat(row.note);
            let coefVal = parseFloat(row.coefficient);
            if (isNaN(noteVal)) noteVal = 0;
            if (isNaN(coefVal)) coefVal = 1;

            sumNotes += noteVal * coefVal;
            sumCoefs += coefVal;

            doc.text(row.matiere, 50, currentY, { width: 240 });
            doc.text(coefVal.toString(), 300, currentY);
            doc.text(noteVal.toFixed(2) + ' / 20', 400, currentY);

            currentY += 25;
        }

        currentY += 10;
        doc.moveTo(50, currentY).lineTo(450, currentY).stroke();
        currentY += 20;

        let moyenneGenerale = sumCoefs > 0 ? (sumNotes / sumCoefs) : 0;

        // ⚠️ TODO(business) : la mention de la moyenne GÉNÉRALE (bulletin)
        // doit utiliser Validé/Ajourné/Invalidé, pas Très Bien/Bien/...
        // (ces dernières s'appliquent désormais à CHAQUE note individuelle,
        // saisie par le prof — pas à la moyenne générale du bulletin).
        // En attente des seuils exacts avant de remplacer la ligne ci-dessous.
        let mention = "Passable";
        if (moyenneGenerale >= 16) mention = "Très Bien";
        else if (moyenneGenerale >= 14) mention = "Bien";
        else if (moyenneGenerale >= 12) mention = "Assez Bien";
        else if (moyenneGenerale < 10) mention = "Insuffisant";

        doc.font('Helvetica-Bold').fontSize(14);
        doc.text(`Moyenne Générale : ${moyenneGenerale.toFixed(2)} / 20`, 50, currentY);
        currentY += 20;
        doc.text(`Mention : ${mention}`, 50, currentY);

        doc.end();

    } catch (error) {
        console.error('Erreur génération PDF:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Erreur interne du serveur lors de la génération du bulletin.' });
        }
    }
};

const createGradeSession = async (req, res) => {
    try {
        const { filiere_id, filiere_nom, niveau, module_id, notes, statut, semestre, annee_academique } = req.body;
        // Option : ajouter à chaque note les bonus de participation non encore utilisés
        // (table bonus_etudiants), plafonnés à 20.
        const appliquerBonus = req.body.appliquer_bonus === true;
        const professeur_id = req.user.id;
        const statutFinal = statut === 'validee' ? 'validee' : 'en_attente';

        if (!filiere_id || !module_id) {
            return res.status(400).json({ success: false, message: 'filiere_id et module_id sont requis.' });
        }
        if (!annee_academique) {
            return res.status(400).json({ success: false, message: 'annee_academique est requise.' });
        }

        if (!(await filiereDeMonEtab(filiere_id, req.etablissementId))) {
            return res.status(403).json({ success: false, message: 'Filière inconnue pour votre établissement.' });
        }

        // Le semestre est celui du MODULE (défini par l'administration) : celui envoyé par
        // l'application est ignoré, pour qu'un professeur ne puisse pas se tromper de semestre.
        const modRes = await pool.query('SELECT nom, semestre FROM modules WHERE id = $1', [module_id]);
        if (!modRes.rows[0]) {
            return res.status(404).json({ success: false, message: 'Module introuvable.' });
        }
        const semModule = parseSemestre(modRes.rows[0].semestre);
        let semestreFinal;
        if (semModule !== null) {
            if (!niveauCompatible(niveau, semModule)) {
                return res.status(400).json({
                    success: false,
                    message: `Le module « ${modRes.rows[0].nom} » est au semestre S${semModule} (${niveauDuSemestre(semModule)}) : il ne peut pas recevoir de notes pour ${niveau}.`,
                });
            }
            semestreFinal = `S${semModule}`;
        } else {
            // Ancien module sans semestre défini : on garde le semestre envoyé (comportement historique).
            if (!semestre) {
                return res.status(400).json({ success: false, message: "Ce module n'a pas encore de semestre : demandez à l'administration de le définir." });
            }
            semestreFinal = semestre;
        }

        // Toutes les notes doivent être valides (0–20, virgule acceptée) AVANT de
        // créer la session : sinon on se retrouverait avec une session vide.
        if (Array.isArray(notes)) {
            for (const note of notes) {
                if (note && note.valeur !== undefined && note.valeur !== null && normaliserNote(note.valeur) === null) {
                    return res.status(400).json({
                        success: false,
                        message: `Note invalide (« ${note.valeur} ») pour ${note.matricule || 'un étudiant'} : entrez un nombre entre 0 et 20.`,
                    });
                }
            }
        }

        // ✅ La mention (Très Bien/Bien/Assez Bien/Passable/Insuffisant) est
        // désormais saisie PAR ÉTUDIANT (chaque note a la sienne), pas une
        // seule mention pour toute la session — tous les étudiants d'une
        // classe n'ont pas la même performance. sessions_notes ne stocke
        // donc plus de mention.
        const sessionResult = await pool.query(`
            INSERT INTO sessions_notes (filiere_id, filiere_nom, niveau, module_id, professeur_id, statut, is_sent, semestre, annee_academique)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id
        `, [filiere_id, filiere_nom || '', niveau || 'Tous', module_id, professeur_id, statutFinal, statutFinal === 'validee', semestreFinal, annee_academique]);

        const session_id = sessionResult.rows[0].id;
        const skippedStudents = [];

        if (notes && notes.length > 0) {
            const valides = [];
            for (const note of notes) {
                if (!note.matricule || note.valeur === undefined || note.valeur === null) {
                    skippedStudents.push({ matricule: note.matricule || 'inconnu', reason: 'matricule ou valeur manquant' });
                    continue;
                }
                valides.push(note);
            }
            if (valides.length > 0) {
                // Une seule requête pour retrouver tous les étudiants.
                const pEtu = [valides.map(n => String(n.matricule))];
                const etus = await pool.query(`SELECT e.id, e.matricule FROM etudiants e WHERE e.matricule = ANY($1::text[])${etabEtu(pEtu, req.etablissementId)}`, pEtu);
                const idParMatricule = new Map(etus.rows.map(r => [String(r.matricule), r.id]));

                // Bonus non encore utilisés : une seule requête pour tous.
                const bonusParEtudiant = new Map();
                if (appliquerBonus && etus.rows.length > 0) {
                    const b = await pool.query(
                        `SELECT etudiant_id, COALESCE(SUM(valeur), 0) AS total FROM bonus_etudiants
                         WHERE etudiant_id = ANY($1::int[]) AND module_id = $2 AND session_id IS NULL
                         GROUP BY etudiant_id`,
                        [etus.rows.map(r => r.id), module_id]
                    );
                    for (const r of b.rows) bonusParEtudiant.set(r.etudiant_id, parseFloat(r.total) || 0);
                }

                const ids = [], vals = [], mentions = [], avecBonus = [];
                for (const note of valides) {
                    const e_id = idParMatricule.get(String(note.matricule));
                    if (!e_id) {
                        skippedStudents.push({ matricule: note.matricule, reason: 'étudiant introuvable' });
                        continue;
                    }
                    let valeurFinale = normaliserNote(note.valeur);
                    const totalBonus = bonusParEtudiant.get(e_id) || 0;
                    if (totalBonus > 0) {
                        valeurFinale = Math.min(20, Math.round((valeurFinale + totalBonus) * 100) / 100);
                        avecBonus.push(e_id);
                    }
                    ids.push(e_id); vals.push(valeurFinale); mentions.push(note.mention || '');
                }
                if (ids.length > 0) {
                    // Une seule requête pour enregistrer toutes les notes.
                    await pool.query(
                        `INSERT INTO notes (etudiant_id, module_id, session_id, valeur, mention)
                         SELECT x.etudiant_id, $1, $2, x.valeur, NULLIF(x.mention, '')
                         FROM unnest($3::int[], $4::numeric[], $5::text[]) AS x(etudiant_id, valeur, mention)`,
                        [module_id, session_id, ids, vals, mentions]
                    );
                }
                if (avecBonus.length > 0) {
                    // Bonus « consommés » : ils ne seront pas ajoutés une deuxième fois.
                    await pool.query(
                        `UPDATE bonus_etudiants SET session_id = $1
                         WHERE etudiant_id = ANY($2::int[]) AND module_id = $3 AND session_id IS NULL`,
                        [session_id, avecBonus, module_id]
                    );
                }
            }
        }

        const response = { success: true, message: 'Session de notes créée avec succès', session_id, semestre: semestreFinal };
        if (skippedStudents.length > 0) {
            response.warnings = skippedStudents;
            response.message = `Session créée avec ${skippedStudents.length} note(s) non enregistrée(s).`;
        }
        res.status(201).json(response);
    } catch (error) {
        console.error('[createGradeSession]', error);
        res.status(500).json({ success: false, message: 'Erreur lors de la création de la session de notes.' });
    }
};

// GET /api/notes/sessions/en-attente/count (admin) — pour le badge du menu
// "Notes & Moyennes", léger (juste un COUNT, pas les notes détaillées).
const getNombreSessionsEnAttente = async (req, res) => {
    try {
        const pCount = [];
        const result = await pool.query(`SELECT COUNT(*) FROM sessions_notes sn WHERE sn.statut = 'en_attente'${etabSession(pCount, req.etablissementId)}`, pCount);
        res.json({ success: true, count: parseInt(result.rows[0].count, 10) || 0 });
    } catch (error) {
        console.error('[getNombreSessionsEnAttente]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du comptage.' });
    }
};

const getAllSessionsAdmin = async (req, res) => {
    try {
        const { statut } = req.query;
        const params = [];
        let where = 'WHERE 1=1';
        if (statut) {
            params.push(statut);
            where += ` AND sn.statut = $${params.length}`;
        }
        where += etabSession(params, req.etablissementId);

        const result = await pool.query(`
            SELECT sn.id, sn.filiere_id, sn.filiere_nom, sn.niveau, sn.module_id,
                   m.nom AS module_nom, m.coefficient,
                   sn.professeur_id, u.nom AS prof_nom, u.prenoms AS prof_prenoms,
                   sn.date_session, sn.statut, sn.is_sent, sn.archive, sn.semestre, sn.annee_academique,
                   f.domaine AS domaine,
                   COALESCE(
                     json_agg(
                       json_build_object(
                         'note_id', n.id, 'matricule', e.matricule,
                         'nom', e.nom, 'prenoms', e.prenoms, 'valeur', n.valeur, 'mention', n.mention
                       )
                     ) FILTER (WHERE n.id IS NOT NULL), '[]'
                   ) AS notes
            FROM sessions_notes sn
            JOIN modules m ON sn.module_id = m.id
            JOIN users u ON sn.professeur_id = u.id
            LEFT JOIN filieres f ON f.id = sn.filiere_id
            LEFT JOIN notes n ON n.session_id = sn.id
            LEFT JOIN etudiants e ON n.etudiant_id = e.id
            ${where}
            GROUP BY sn.id, m.nom, m.coefficient, u.nom, u.prenoms, f.domaine
            ORDER BY sn.date_session DESC
        `, params);

        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('[getAllSessionsAdmin]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du chargement des sessions.' });
    }
};

const validateSessionAdmin = async (req, res) => {
    try {
        const { session_id } = req.params;
        const pVal = [session_id];
        const result = await pool.query(`
            UPDATE sessions_notes SET statut = 'validee', is_sent = true
            WHERE id = $1${etabSession(pVal, req.etablissementId, 'sessions_notes')} RETURNING id, module_id
        `, pVal);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Session non trouvée.' });
        }

        // Notifier chaque étudiant qui a une note dans cette session — non
        // bloquant : un échec ici ne doit jamais empêcher la validation.
        (async () => {
            try {
                const moduleRes = await pool.query('SELECT nom FROM modules WHERE id = $1', [result.rows[0].module_id]);
                const moduleNom = moduleRes.rows[0]?.nom || 'un module';
                const etusRes = await pool.query(
                    `SELECT DISTINCT e.user_id, u.matricule FROM notes n
                     JOIN etudiants e ON e.id = n.etudiant_id
                     JOIN users u ON u.id = e.user_id
                     WHERE n.session_id = $1 AND e.user_id IS NOT NULL`,
                    [session_id]
                );
                const matricules = [];
                for (const row of etusRes.rows) {
                    await envoyerNotificationAuto(
                        row.user_id,
                        'Nouvelle note publiée',
                        `Une nouvelle note est disponible pour ${moduleNom}.`,
                        'note',
                        null
                    );
                    if (row.matricule) matricules.push(row.matricule);
                }
                // 🔔 Notification push OneSignal à tous les étudiants concernés
                if (matricules.length > 0) {
                    envoyerNotification({
                        titre: '📝 Nouvelle note disponible',
                        message: `Vos notes de ${moduleNom} ont été publiées. Consultez vos résultats.`,
                        destinataires: matricules,
                        donnees: { type: 'note_publiee', session_id },
                    }).catch(e => console.warn('[OneSignal] Erreur notif notes:', e.message));
                }
            } catch (notifErr) {
                console.error('[validateSessionAdmin] notification', notifErr.message);
            }
        })();

        res.json({ success: true, message: 'Session validée et envoyée aux étudiants.' });
    } catch (error) {
        console.error('[validateSessionAdmin]', error);
        res.status(500).json({ success: false, message: 'Erreur lors de la validation.' });
    }
};

const rejectSessionAdmin = async (req, res) => {
    try {
        const { session_id } = req.params;
        const { motif } = req.body;
        const pRej = [session_id, motif?.trim() || null];
        const result = await pool.query(`
            UPDATE sessions_notes SET statut = 'rejetee', is_sent = false, motif_rejet = $2
            WHERE id = $1${etabSession(pRej, req.etablissementId, 'sessions_notes')} RETURNING id
        `, pRej);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Session non trouvée.' });
        }
        res.json({ success: true, message: 'Session rejetée.' });
    } catch (error) {
        console.error('[rejectSessionAdmin]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du rejet.' });
    }
};

const getSessionDetail = async (req, res) => {
    try {
        const { session_id } = req.params;
        const professeur_id = req.user.id;

        const sessionResult = await pool.query(`
            SELECT sn.*, m.nom AS module_nom
            FROM sessions_notes sn
            JOIN modules m ON sn.module_id = m.id
            WHERE sn.id = $1
        `, [session_id]);

        const session = sessionResult.rows[0];
        if (!session || !(await filiereDeMonEtab(session.filiere_id, req.etablissementId))) {
            return res.status(404).json({ success: false, message: 'Session non trouvée.' });
        }
        if (session.professeur_id !== professeur_id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Accès refusé.' });
        }

        const notesResult = await pool.query(`
            SELECT n.id AS note_id, n.valeur, n.mention, e.matricule, e.nom, e.prenoms
            FROM notes n
            JOIN etudiants e ON n.etudiant_id = e.id
            WHERE n.session_id = $1
            ORDER BY e.nom
        `, [session_id]);

        res.json({ success: true, data: { ...session, notes: notesResult.rows } });
    } catch (error) {
        console.error('[getSessionDetail]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du chargement de la session.' });
    }
};

const updateGradeSession = async (req, res) => {
    try {
        const { session_id } = req.params;
        const { notes } = req.body;
        const professeur_id = req.user.id;

        const sessionResult = await pool.query(`SELECT * FROM sessions_notes WHERE id = $1`, [session_id]);
        const session = sessionResult.rows[0];
        if (!session || !(await filiereDeMonEtab(session.filiere_id, req.etablissementId))) {
            return res.status(404).json({ success: false, message: 'Session non trouvée.' });
        }
        if (session.professeur_id !== professeur_id) {
            return res.status(403).json({ success: false, message: 'Accès refusé.' });
        }

        if (Array.isArray(notes)) {
            for (const note of notes) {
                if (note && note.valeur !== undefined && note.valeur !== null && normaliserNote(note.valeur) === null) {
                    return res.status(400).json({
                        success: false,
                        message: `Note invalide (« ${note.valeur} ») pour ${note.matricule || 'un étudiant'} : entrez un nombre entre 0 et 20.`,
                    });
                }
            }
        }

        if (notes && notes.length > 0) {
            const valides = notes.filter(n => n && n.matricule && n.valeur !== undefined && n.valeur !== null);
            if (valides.length > 0) {
                const pEtu2 = [valides.map(n => String(n.matricule))];
                const etus = await pool.query(`SELECT e.id, e.matricule FROM etudiants e WHERE e.matricule = ANY($1::text[])${etabEtu(pEtu2, req.etablissementId)}`, pEtu2);
                const idParMatricule = new Map(etus.rows.map(r => [String(r.matricule), r.id]));
                const ids = [], vals = [], mentions = [];
                for (const note of valides) {
                    const e_id = idParMatricule.get(String(note.matricule));
                    if (!e_id) continue;
                    ids.push(e_id); vals.push(normaliserNote(note.valeur)); mentions.push(note.mention || '');
                }
                if (ids.length > 0) {
                    // Mise à jour des notes déjà présentes (une requête)…
                    await pool.query(
                        `UPDATE notes n SET valeur = x.valeur, mention = NULLIF(x.mention, '')
                         FROM unnest($2::int[], $3::numeric[], $4::text[]) AS x(etudiant_id, valeur, mention)
                         WHERE n.session_id = $1 AND n.etudiant_id = x.etudiant_id`,
                        [session_id, ids, vals, mentions]
                    );
                    // …puis ajout de celles qui n'existaient pas (une requête).
                    await pool.query(
                        `INSERT INTO notes (etudiant_id, module_id, session_id, valeur, mention)
                         SELECT x.etudiant_id, $2, $1, x.valeur, NULLIF(x.mention, '')
                         FROM unnest($3::int[], $4::numeric[], $5::text[]) AS x(etudiant_id, valeur, mention)
                         WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.session_id = $1 AND n.etudiant_id = x.etudiant_id)`,
                        [session_id, session.module_id, ids, vals, mentions]
                    );
                }
            }
        }

        await pool.query(`
            UPDATE sessions_notes SET statut = 'en_attente', is_sent = false, motif_rejet = NULL
            WHERE id = $1
        `, [session_id]);

        res.json({ success: true, message: 'Session mise à jour et retransmise pour validation.' });
    } catch (error) {
        console.error('[updateGradeSession]', error);
        res.status(500).json({ success: false, message: 'Erreur lors de la mise à jour de la session.' });
    }
};

const getMoyennesAdmin = async (req, res) => {
    try {
        const pMoy = [];
        const result = await pool.query(`
            SELECT e.id AS etudiant_id, e.matricule, e.nom, e.prenoms,
                   COALESCE(e.filiere_nom, f.nom) AS filiere_nom, e.niveau,
                   f.domaine AS domaine,
                   ROUND(SUM(n.valeur * m.coefficient) / NULLIF(SUM(m.coefficient), 0), 2) AS moyenne,
                   COUNT(n.id) AS nb_notes
            FROM notes n
            JOIN modules m ON n.module_id = m.id
            JOIN etudiants e ON n.etudiant_id = e.id
            JOIN sessions_notes sn ON n.session_id = sn.id
            LEFT JOIN filieres f ON f.id = e.filiere_id
            WHERE sn.statut = 'validee'${etabEtu(pMoy, req.etablissementId)}
            GROUP BY e.id, e.matricule, e.nom, e.prenoms, e.filiere_nom, f.nom, f.domaine, e.niveau
            HAVING SUM(m.coefficient) > 0
            ORDER BY moyenne DESC
        `, pMoy);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('[getMoyennesAdmin]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du calcul des moyennes.' });
    }
};

// ── Notes individuelles très faibles (< 7), récentes ───────────────────
// "Blâmable" = note individuelle (pas une moyenne) en dessous de 7/20,
// dans une session validée, saisie au cours des 7 derniers jours.
// Sert au chip d'alerte du tableau de bord admin (risque de redoublement).
const getNotesBlamables = async (req, res) => {
    try {
        const pBla = [];
        const result = await pool.query(`
            SELECT n.id, n.valeur, e.nom, e.prenoms, e.matricule,
                   COALESCE(e.filiere_nom, f.nom) AS filiere_nom, e.niveau,
                   m.nom AS module_nom, sn.date_session
            FROM notes n
            JOIN modules m ON n.module_id = m.id
            JOIN etudiants e ON n.etudiant_id = e.id
            JOIN sessions_notes sn ON n.session_id = sn.id
            LEFT JOIN filieres f ON f.id = e.filiere_id
            WHERE sn.statut = 'validee'
              AND n.valeur < 7
              AND sn.date_session >= NOW() - INTERVAL '7 days'${etabEtu(pBla, req.etablissementId)}
            ORDER BY sn.date_session DESC
        `, pBla);
        res.json({ success: true, data: result.rows });
    } catch (error) {
        console.error('[getNotesBlamables]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du chargement des notes blâmables.' });
    }
};

const getGradeSessions = async (req, res) => {
    try {
        const professeur_id = req.user.id;
        const result = await pool.query(`
            SELECT sn.*, m.nom as module_nom 
            FROM sessions_notes sn
            JOIN modules m ON sn.module_id = m.id
            WHERE sn.professeur_id = $1
            ORDER BY sn.date_session DESC
        `, [professeur_id]);

        res.json({ success: true, data: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

const markSessionSent = async (req, res) => {
    try {
        const { session_id } = req.params;
        const professeur_id = req.user.id;

        await pool.query(`
            UPDATE sessions_notes SET is_sent = true 
            WHERE id = $1 AND professeur_id = $2
        `, [session_id, professeur_id]);

        res.json({ success: true, message: 'Session marquée comme envoyée' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

const getMonApercu = async (req, res) => {
    try {
        const userId = req.user.id;

        const etudiantResult = await pool.query(
            `SELECT id FROM etudiants WHERE user_id = $1`,
            [userId]
        );
        const etudiant = etudiantResult.rows[0];
        if (!etudiant) {
            return res.status(404).json({ success: false, message: 'Profil étudiant introuvable.' });
        }

        const notesResult = await pool.query(`
            SELECT n.valeur, m.coefficient
            FROM notes n
            JOIN modules m ON n.module_id = m.id
            JOIN sessions_notes sn ON n.session_id = sn.id AND sn.statut = 'validee'
            WHERE n.etudiant_id = $1
        `, [etudiant.id]);

        let moyenne = null;
        if (notesResult.rows.length > 0) {
            let sommePonderee = 0;
            let sommeCoef = 0;
            for (const n of notesResult.rows) {
                sommePonderee += Number(n.valeur) * Number(n.coefficient);
                sommeCoef += Number(n.coefficient);
            }
            if (sommeCoef > 0) moyenne = Math.round((sommePonderee / sommeCoef) * 100) / 100;
        }

        const presResult = await pool.query(`
            SELECT presence_statut FROM vue_presences_etudiants WHERE etudiant_id = $1
        `, [etudiant.id]);

        let tauxPresence = null;
        if (presResult.rows.length > 0) {
            const presents = presResult.rows.filter(p => p.presence_statut === 'present').length;
            tauxPresence = Math.round((presents / presResult.rows.length) * 10000) / 100;
        }

        const _blqA = await accesNotesBloque(etudiant.id); // [FINANCES]
        res.json({ success: true, data: { moyenne: _blqA.bloque ? null : moyenne, tauxPresence, bloque: _blqA.bloque } });
    } catch (error) {
        console.error('[getMonApercu]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du calcul de l\'aperçu.' });
    }
};

// GET /api/notes/liste-classe?filiere_id=&niveau=&module_id=&semestre=&annee_academique=
// (professeur / admin) — grille étudiants × sessions de notes validées d'un
// module, avec coefficient et nombre d'absences comptées sur les appels de
// ce même module+filière+niveau. Sert à l'export PDF "Liste des étudiants"
// côté professeur. Les colonnes "Note 1", "Note 2"... sont numérotées par
// ordre chronologique des sessions validées — pas de titre de session requis.
const getListeClasseAvecNotes = async (req, res) => {
    try {
        const { filiere_id, niveau, module_id, annee_academique } = req.query;
        if (!filiere_id || !niveau || !module_id || !annee_academique) {
            return res.status(400).json({
                success: false,
                message: 'filiere_id, niveau, module_id et annee_academique sont requis.',
            });
        }

        const moduleRes = await pool.query('SELECT nom, coefficient, semestre FROM modules WHERE id = $1', [module_id]);
        if (moduleRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Module introuvable.' });
        }
        const module = moduleRes.rows[0];
        // Semestre du module (source de vérité) ; à défaut, celui de la requête.
        const semModule = parseSemestre(module.semestre);
        const semestre = semModule !== null ? `S${semModule}` : req.query.semestre;
        if (!semestre) {
            return res.status(400).json({ success: false, message: "Ce module n'a pas encore de semestre." });
        }

        const pSes = [module_id, semestre, annee_academique];
        const sessionsRes = await pool.query(
            `SELECT sn.id FROM sessions_notes sn
             WHERE sn.module_id = $1 AND sn.semestre = $2 AND sn.annee_academique = $3 AND sn.statut = 'validee'${etabSession(pSes, req.etablissementId)}
             ORDER BY sn.id ASC`,
            pSes
        );
        const sessionIds = sessionsRes.rows.map(s => s.id);

        const pEtL = [filiere_id, niveau];
        const etudiantsRes = await pool.query(
            `SELECT e.id, e.matricule, e.nom, e.prenoms FROM etudiants e WHERE e.filiere_id = $1 AND e.niveau = $2${etabEtu(pEtL, req.etablissementId)} ORDER BY e.nom, e.prenoms`,
            pEtL
        );

        let notesParEtudiant = {};
        if (sessionIds.length > 0) {
            const notesRes = await pool.query(
                `SELECT etudiant_id, session_id, valeur FROM notes WHERE session_id = ANY($1::uuid[])`,
                [sessionIds]
            );
            for (const row of notesRes.rows) {
                notesParEtudiant[row.etudiant_id] ??= {};
                notesParEtudiant[row.etudiant_id][row.session_id] = row.valeur;
            }
        }

        const pAbs = [module_id, filiere_id, niveau];
        const absencesRes = await pool.query(
            `SELECT ap.matricule,
                COUNT(*) FILTER (WHERE ap.statut = 'absent') AS nb_absences,
                COALESCE(SUM(a.duree_heures) FILTER (WHERE ap.statut = 'absent'), 0) AS heures_absence,
                COUNT(*) FILTER (WHERE ap.statut = 'justifie') AS nb_justifies,
                COALESCE(SUM(a.duree_heures) FILTER (WHERE ap.statut = 'justifie'), 0) AS heures_justifiees,
                COUNT(*) FILTER (WHERE ap.statut = 'retard') AS nb_retards,
                COALESCE(SUM(LEAST(GREATEST(EXTRACT(EPOCH FROM (ap.arrivee_at - a.created_at)) / 3600.0, 0), a.duree_heures))
                    FILTER (WHERE ap.statut = 'retard' AND ap.arrivee_at IS NOT NULL), 0) AS heures_retard
             FROM appel_presences ap
             JOIN appels a ON a.id = ap.appel_id
             WHERE a.module_id = $1 AND a.filiere_id = $2 AND a.niveau = $3${etabSession(pAbs, req.etablissementId, 'a')}
             GROUP BY ap.matricule`,
            pAbs
        );
        const absencesParMatricule = {};
        const statsParMatricule = {};
        const arrondi = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
        for (const row of absencesRes.rows) {
            absencesParMatricule[row.matricule] = parseInt(row.nb_absences, 10) || 0;
            statsParMatricule[row.matricule] = {
                heures_absence: arrondi(row.heures_absence),
                nb_justifies: parseInt(row.nb_justifies, 10) || 0,
                heures_justifiees: arrondi(row.heures_justifiees),
                nb_retards: parseInt(row.nb_retards, 10) || 0,
                heures_retard: arrondi(row.heures_retard),
            };
        }

        const etudiants = etudiantsRes.rows.map(e => ({
            matricule: e.matricule,
            nom: e.nom,
            prenoms: e.prenoms,
            notes: sessionIds.map(sid => notesParEtudiant[e.id]?.[sid] ?? null),
            nb_absences: absencesParMatricule[e.matricule] || 0,
            heures_absence: statsParMatricule[e.matricule]?.heures_absence || 0,
            nb_justifies: statsParMatricule[e.matricule]?.nb_justifies || 0,
            heures_justifiees: statsParMatricule[e.matricule]?.heures_justifiees || 0,
            nb_retards: statsParMatricule[e.matricule]?.nb_retards || 0,
            heures_retard: statsParMatricule[e.matricule]?.heures_retard || 0,
        }));

        res.json({
            success: true,
            data: {
                module_nom: module.nom,
                coefficient: module.coefficient,
                nb_sessions: sessionIds.length,
                etudiants,
            },
        });
    } catch (error) {
        console.error('[getListeClasseAvecNotes]', error);
        res.status(500).json({ success: false, message: 'Erreur lors du chargement de la liste.' });
    }
};

module.exports = {
    getNotesEtudiant,
    generateBulletinPdf,
    createGradeSession,
    getGradeSessions,
    getSessionDetail,
    updateGradeSession,
    markSessionSent,
    getAllSessionsAdmin,
    validateSessionAdmin,
    rejectSessionAdmin,
    getMoyennesAdmin,
    getNotesBlamables,
    getMonApercu,
    getListeClasseAvecNotes,
    getNombreSessionsEnAttente,
};