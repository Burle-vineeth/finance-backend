const express = require('express');
const router = express.Router();
const { listGoals, getGoal, createGoal, updateGoal, deleteGoal, addEntry, removeEntry } = require('../controllers/savingsController');

router.route('/').get(listGoals).post(createGoal);
router.route('/:id').get(getGoal).patch(updateGoal).delete(deleteGoal);
router.post('/:id/entries', addEntry);
router.delete('/:id/entries/:entryId', removeEntry);

module.exports = router;
