const mongoose = require('mongoose');
const SavingsGoal = require('../models/SavingsGoal');
const { HttpError, sendError } = require('../utils/httpError');
const {
  EPSILON, parseAmount, parseName, parseNote, parseDay, normalizeMilestones, firstOverdrawn, goalProgress, rupees,
} = require('../services/savings');

const MAX_GOALS = 50;

const findGoal = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Savings goal not found');
  const goal = await SavingsGoal.findById(id);
  if (!goal) throw new HttpError(404, 'Savings goal not found');
  return goal;
};

// Saves a changed goal; a change saved by someone else in the meantime makes this one fail instead of being undone
const saveGoal = async (goal) => {
  try {
    return await goal.save();
  } catch (error) {
    if (error.name === 'VersionError') throw new HttpError(409, 'This goal was just changed. Refresh and try again.');
    throw error;
  }
};

const send = (res, status, goal) => res.status(status).json({ success: true, data: goalProgress(goal.toObject()) });

// @desc    Every savings goal with its progress, newest first
// @route   GET /api/savings
// @access  Admin
const listGoals = async (req, res) => {
  try {
    const goals = await SavingsGoal.find().sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: goals.map(goalProgress) });
  } catch (error) {
    sendError(res, error, 'List Savings Goals Error:');
  }
};

// @desc    One savings goal with its progress, for the goal's own screen
// @route   GET /api/savings/:id
// @access  Admin
const getGoal = async (req, res) => {
  try {
    send(res, 200, await findGoal(req.params.id));
  } catch (error) {
    sendError(res, error, 'Get Savings Goal Error:');
  }
};

// @desc    Start a savings goal: { name, targetAmount, milestones: [amounts] }. The target is always the last milestone.
// @route   POST /api/savings
// @access  Admin
const createGoal = async (req, res) => {
  try {
    const name = parseName(req.body?.name);
    const targetAmount = parseAmount(req.body?.targetAmount, 'Target');
    const milestones = normalizeMilestones(req.body?.milestones, targetAmount);
    if (await SavingsGoal.countDocuments() >= MAX_GOALS) throw new HttpError(400, `You can have at most ${MAX_GOALS} savings goals`);
    const goal = await SavingsGoal.create({ name, targetAmount, milestones });
    send(res, 201, goal);
  } catch (error) {
    sendError(res, error, 'Create Savings Goal Error:');
  }
};

// @desc    Rename a goal, or change its target and milestones. Left out, the milestones before the old target are kept.
// @route   PATCH /api/savings/:id
// @access  Admin
const updateGoal = async (req, res) => {
  try {
    const goal = await findGoal(req.params.id);
    const body = req.body || {};
    if (body.name !== undefined) goal.name = parseName(body.name);
    if (body.targetAmount !== undefined || body.milestones !== undefined) {
      const target = body.targetAmount !== undefined ? parseAmount(body.targetAmount, 'Target') : goal.targetAmount;
      const milestones = body.milestones !== undefined
        ? body.milestones
        : goal.milestones.filter((amount) => Math.abs(amount - goal.targetAmount) >= EPSILON);
      goal.milestones = normalizeMilestones(milestones, target);
      goal.targetAmount = target;
    }
    send(res, 200, await saveGoal(goal));
  } catch (error) {
    sendError(res, error, 'Update Savings Goal Error:');
  }
};

// @desc    Delete a goal and its entries. Nothing in the business ledger changes.
// @route   DELETE /api/savings/:id
// @access  Admin
const deleteGoal = async (req, res) => {
  try {
    const goal = await findGoal(req.params.id);
    await goal.deleteOne();
    res.json({ success: true, data: { id: goal._id } });
  } catch (error) {
    sendError(res, error, 'Delete Savings Goal Error:');
  }
};

// @desc    Put money into a goal or take it out: { type: DEPOSIT | WITHDRAWAL, amount, date (YYYY-MM-DD), note }.
//          A withdrawal can't take more than was saved by its day, or leave a later withdrawal without cover.
// @route   POST /api/savings/:id/entries
// @access  Admin
const addEntry = async (req, res) => {
  try {
    const body = req.body || {};
    const type = body.type === undefined ? 'DEPOSIT' : body.type;
    if (!['DEPOSIT', 'WITHDRAWAL'].includes(type)) throw new HttpError(400, 'Type must be DEPOSIT or WITHDRAWAL');
    const entry = { type, amount: parseAmount(body.amount), date: parseDay(body.date), note: parseNote(body.note) };

    const goal = await findGoal(req.params.id);
    goal.entries.push(entry);
    if (type === 'WITHDRAWAL') {
      const added = goal.entries[goal.entries.length - 1];
      const overdrawn = firstOverdrawn(goal.entries.map((e) => e.toObject()));
      if (overdrawn) {
        // Overdrawn by this withdrawal itself: what was saved just before it is all it can take
        throw new HttpError(400, String(overdrawn.entry._id) === String(added._id)
          ? `Only ${rupees(Math.max(0, overdrawn.balance + entry.amount))} is saved in this goal by ${entry.date}`
          : `That leaves too little for a later withdrawal on ${overdrawn.entry.date}`);
      }
    }
    send(res, 201, await saveGoal(goal));
  } catch (error) {
    sendError(res, error, 'Add Savings Entry Error:');
  }
};

// @desc    Remove an entry made by mistake. Removing a deposit that a later withdrawal relies on is refused.
// @route   DELETE /api/savings/:id/entries/:entryId
// @access  Admin
const removeEntry = async (req, res) => {
  try {
    const goal = await findGoal(req.params.id);
    const entry = mongoose.isValidObjectId(req.params.entryId) ? goal.entries.id(req.params.entryId) : null;
    if (!entry) throw new HttpError(404, 'Entry not found');
    entry.deleteOne();
    const overdrawn = firstOverdrawn(goal.entries.map((e) => e.toObject()));
    if (overdrawn) throw new HttpError(400, `A withdrawal on ${overdrawn.entry.date} needs this deposit. Remove that withdrawal first.`);
    send(res, 200, await saveGoal(goal));
  } catch (error) {
    sendError(res, error, 'Remove Savings Entry Error:');
  }
};

module.exports = { listGoals, getGoal, createGoal, updateGoal, deleteGoal, addEntry, removeEntry };
