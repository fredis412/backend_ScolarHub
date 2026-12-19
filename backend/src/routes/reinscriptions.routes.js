const express = require('express');
const router = express.Router();
const { authMiddleware, requireRole } = require('../middleware/auth.middleware');
const c = require('../controllers/reinscriptions.controller');

const { exiger } = require('../middleware/finance.access');

const admin = requireRole('admin', 'direction');

// Étudiant
router.get('/mon-statut', authMiddleware, c.monStatut);
router.post('/demander', authMiddleware, c.demander);

// Administration
router.get('/frais', authMiddleware, admin, c.listerFrais);
router.put('/frais', ...exiger('grille'), c.enregistrerFrais); // les frais se règlent côté Finance
router.get('/admin', authMiddleware, admin, c.listerAdmin);
router.patch('/admin/:id/valider', ...exiger('inscrire'), c.valider); // la validation se fait côté Finance (paiement)
router.patch('/admin/:id/refuser', ...exiger('inscrire'), c.refuser);

module.exports = router;
