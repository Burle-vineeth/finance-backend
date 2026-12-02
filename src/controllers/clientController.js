const mongoose = require('mongoose');
const Client = require('../models/Client');
const Loan = require('../models/Loan');
const Transaction = require('../models/Transaction');
const { scoreClients } = require('../services/clientScore');
const { todayKey } = require('../services/schedule');
const { HttpError, sendError } = require('../utils/httpError');

// A text field from the request: trimmed, or undefined when left out or blank
const textField = (value, label, max) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be text`);
  const text = value.trim();
  if (text.length > max) throw new HttpError(400, `${label} can be at most ${max} characters`);
  return text || undefined;
};

// @desc    Get all clients
// @route   GET /api/clients
// @access  Admin
const getClients = async (req, res) => {
  try {
    const clients = await Client.find().sort({ createdAt: -1 });
    res.status(200).json({ success: true, data: clients });
  } catch (error) {
    sendError(res, error, 'Get Clients Error:');
  }
};

// @desc    Add a new client. Only the client's details are taken from the request: a new client always starts
//          ACTIVE, and ids and timestamps are the server's.
// @route   POST /api/clients
// @access  Admin
const addClient = async (req, res) => {
  try {
    const body = req.body || {};
    const client = await Client.create({
      name: textField(body.name, 'Name', 100),
      phone: textField(body.phone, 'Phone', 20),
      address: textField(body.address, 'Address', 300),
      idProof: textField(body.idProof, 'ID proof', 100),
    });
    res.status(201).json({ success: true, data: client });
  } catch (error) {
    sendError(res, error, 'Add Client Error:');
  }
};

// @desc    Work out one client's credit score again and store it, with when it was worked out. Scores are never
//          worked out on their own: only this refresh changes them. Answers with the client, score included.
// @route   POST /api/clients/:id/credit-score
// @access  Admin
const refreshCreditScore = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'Client not found');
    if (!(await Client.exists({ _id: req.params.id }))) throw new HttpError(404, 'Client not found');

    const loans = await Loan.find({ client: req.params.id })
      .select('client status principalAmount expectedReturnAmount expectedDailyMonthlyPayment installmentIsCustom '
        + 'customInstallments paymentFrequency durationDays startDate collectionStartDate lateFees totalRepaid pendingAmount resolvedAt')
      .lean();
    const repayments = loans.length
      ? await Transaction.find({ type: 'REPAYMENT', loan: { $in: loans.map((l) => l._id) } }).select('loan amount date').lean()
      : [];
    const calculatedAt = new Date();
    const score = scoreClients([req.params.id], loans, repayments, todayKey(calculatedAt)).get(String(req.params.id));

    const client = await Client.findByIdAndUpdate(req.params.id, { $set: { creditScore: { ...score, calculatedAt } } }, { new: true });
    if (!client) throw new HttpError(404, 'Client not found');
    res.json({ success: true, data: client });
  } catch (error) {
    sendError(res, error, 'Refresh Credit Score Error:');
  }
};

module.exports = {
  getClients,
  addClient,
  refreshCreditScore,
};
