// backend/src/routes/finances.routes.js
// À monter dans app.js / server.js :  app.use('/api/finances', require('./routes/finances.routes'));
//
// Les droits dépendent du SOUS-RÔLE (voir middleware/finance.access.js) :
//   Responsable Finance / Super Admin : tout
//   Caissier  : étudiants (lecture), encaisser, caisse + clôture, journal, reçus
//   Comptable : étudiants (lecture), journal, reçus, grille (lecture), dépenses, rapports, relances
const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/auth.middleware');
const { exiger } = require('../middleware/finance.access');
const c = require('../controllers/finances.controller');
const pe = require('../controllers/personnel.controller');
const rh = require('../controllers/personnel_rh.controller');
const { upload, uploadToCloudinary } = require('../middleware/upload.middleware');

// Retour automatique du fournisseur de paiement (sans jeton : le fournisseur n'en a pas)
router.post('/webhook', c.webhook);

// Étudiant / parent
router.get('/ma-situation', authMiddleware, c.getMaSituation); // tout compte étudiant (délégué, BDE...) : le contrôleur retrouve l'étudiant
router.get('/enfant/:etudiantId/situation', authMiddleware, c.getSituationEnfant);
router.post('/payer', authMiddleware, c.payer);
router.post('/payer/:id/confirmer', authMiddleware, c.confirmerPaiement);
router.get('/versements/:id/recu', authMiddleware, c.getRecu);

// Inscription d'un étudiant (Finance) : compte + premier paiement
router.get('/inscription/options', ...exiger('inscrire'), c.getOptionsInscription);
router.get('/inscription/frais', ...exiger('inscrire'), c.getFraisInscription);
router.post('/inscription', ...exiger('inscrire'), c.inscrireAvecPaiement);
router.get('/inscriptions/resume', ...exiger('inscrire'), c.getInscriptionsResume);
router.get('/inscriptions', ...exiger('inscrire'), c.getInscriptions);
router.get('/reinscriptions', ...exiger('inscrire'), c.getReinscriptionsFinance);
router.get('/reinscriptions/hors-liste', ...exiger('inscrire'), c.getHorsListeReinscription);
router.post('/reinscriptions/hors-liste', ...exiger('inscrire'), c.creerReinscriptionHorsListe);
router.post('/reinscriptions/:id/valider', ...exiger('inscrire'), c.validerReinscriptionFinance);
router.post('/reinscriptions/:id/refuser', ...exiger('inscrire'), c.refuserReinscriptionFinance);

// Grille tarifaire
router.get('/grilles', ...exiger('grille', 'grille_lecture'), c.getGrilles);
router.get('/frais-reinscription', ...exiger('grille', 'grille_lecture'), c.getFraisReinscription);
router.put('/frais-reinscription', ...exiger('grille'), c.enregistrerFraisReinscription);
router.post('/grilles', ...exiger('grille'), c.creerGrille);
router.post('/grilles/dupliquer', ...exiger('grille'), c.dupliquerAnnee);
router.put('/grilles/:id', ...exiger('grille'), c.modifierGrille);
router.delete('/grilles/:id', ...exiger('grille'), c.supprimerGrille);

// Droits de la personne connectée (pour adapter le menu de l'application)
router.get('/droits', authMiddleware, c.getDroits);

// Étudiants, encaissement, caisse
router.get('/etudiants', ...exiger('etudiants'), c.getEtudiants);
router.get('/etudiants/:id', ...exiger('etudiants'), c.getEtudiantDetail);
router.post('/versements', ...exiger('encaisser'), c.encaisser);
router.get('/versements', ...exiger('journal'), c.getVersements);
router.get('/caisse/jour', ...exiger('caisse'), c.getCaisseJour);
router.post('/caisse/cloture', ...exiger('caisse'), c.cloturerCaisse);
router.get('/caisse/journal', ...exiger('journal', 'caisse', 'depenses'), c.getJournalCaisse);
router.post('/caisse/operations', ...exiger('caisse', 'depenses'), c.creerOperationCaisse);
router.get('/caisse/clotures', ...exiger('clotures'), c.getClotures);

// Actions sensibles
router.get('/budgets', ...exiger('depenses', 'grille'), c.getBudgets);
router.put('/budgets', ...exiger('grille'), c.enregistrerBudgets);
router.get('/parametres', ...exiger('etudiants', 'encaisser', 'caisse', 'journal', 'recu', 'grille', 'grille_lecture', 'remises', 'annuler', 'blocage', 'relances', 'depenses', 'rapport', 'inscrire'), c.getParametres);
router.put('/parametres', ...exiger('grille'), c.enregistrerParametres);
router.post('/parametres/reinitialiser', ...exiger('grille'), c.reinitialiserParametres);
router.get('/parametres/historique', ...exiger('grille', 'grille_lecture'), c.getHistoriqueParametres);
router.post('/parametres/blocage-auto', ...exiger('blocage'), c.appliquerBlocageAuto);
router.get('/personnel', ...exiger('personnel'), pe.getPersonnel);
router.post('/personnel/importer', ...exiger('personnel'), pe.importerComptes);
router.post('/personnel', ...exiger('personnel'), pe.creerEmploye);
router.put('/personnel/:id', ...exiger('personnel'), pe.modifierEmploye);
router.delete('/personnel/:id', ...exiger('personnel'), pe.supprimerEmploye);
router.get('/personnel/:id/salaires', ...exiger('personnel'), pe.getSalairesEmploye);
router.get('/salaires/:mois', ...exiger('personnel'), pe.getSalairesMois);
router.put('/salaires/:mois', ...exiger('personnel'), pe.enregistrerSalaires);
router.post('/salaires/:mois/verser', ...exiger('personnel'), pe.verserSalaires);

// Personnel : avances, congés, évaluations
router.get('/rh/avances', ...exiger('personnel'), rh.getAvances);
router.post('/rh/avances', ...exiger('personnel'), rh.creerAvance);
router.delete('/rh/avances/:id', ...exiger('personnel'), rh.annulerAvance);
router.get('/rh/conges', ...exiger('personnel'), rh.getConges);
router.post('/rh/conges', ...exiger('personnel'), rh.creerConge);
router.delete('/rh/conges/:id', ...exiger('personnel'), rh.annulerConge);
router.get('/rh/evaluations', ...exiger('personnel'), rh.getEvaluations);
router.post('/rh/evaluations', ...exiger('personnel'), rh.creerEvaluation);
router.delete('/rh/evaluations/:id', ...exiger('personnel'), rh.supprimerEvaluation);
router.get('/recus/resume', ...exiger('recu', 'rapport', 'journal'), c.getRecusResume);
router.post('/rapports/log', ...exiger('recu', 'rapport', 'journal'), c.noterRapport);
router.get('/encaissements', ...exiger('encaisser', 'clotures', 'journal'), c.getEncaissements);
router.post('/versements/:id/verifier', ...exiger('clotures'), c.verifierVersement);
router.post('/versements/:id/annuler', ...exiger('annuler'), c.annulerVersement);
router.post('/remises', ...exiger('remises'), c.ajouterRemise);
router.delete('/remises/:id', ...exiger('remises'), c.supprimerRemise);
router.post('/blocage', ...exiger('blocage'), c.definirBlocage);
router.post('/relances', ...exiger('relances'), c.relancer);
router.get('/relances/resume', ...exiger('relances'), c.getRelancesResume);

// Dépenses et rapports
router.get('/depenses', ...exiger('depenses'), c.getDepenses);
router.post('/depenses', ...exiger('depenses'), c.creerDepense);
router.post('/depenses/justificatif', ...exiger('depenses'), upload.single('file'), uploadToCloudinary('scolarhub/justificatifs-depenses'), c.televerserJustificatif);
router.delete('/depenses/:id', ...exiger('depenses'), c.supprimerDepense);
router.get('/rapport', ...exiger('rapport'), c.getRapport);

// Planificateur quotidien (blocage / rappels / relances automatiques)
require('../services/finance.planificateur').demarrer();

module.exports = router;
