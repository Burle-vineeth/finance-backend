const express = require('express');
const router = express.Router();
const { getClients, addClient, refreshCreditScore } = require('../controllers/clientController');

router.route('/').get(getClients).post(addClient);
router.post('/:id/credit-score', refreshCreditScore);

module.exports = router;
