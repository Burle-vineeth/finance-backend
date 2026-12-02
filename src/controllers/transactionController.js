const Transaction = require('../models/Transaction');
const Loan = require('../models/Loan');
const CollectionEntry = require('../models/CollectionEntry');
const { applyRepayment } = require('../services/repayments');
const { currentCash, lockCash } = require('../services/cash');
const { withTransaction } = require('../utils/withTransaction');
const { HttpError, sendError } = require('../utils/httpError');

const EPSILON = 0.005;
const CASH_HOLDERS = ['ADMIN', 'STAFF'];
// Entries that only move money in or out of the business, with no loan
const CAPITAL_TYPES = ['CAPITAL_INJECTION', 'CAPITAL_WITHDRAWAL', 'BUSINESS_EXPENSE'];
const round2 = (value) => Math.round(value * 100) / 100;
const rupees = (amount) => `₹${Math.max(0, amount).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const parseAmount = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new HttpError(400, 'Amount must be a number greater than zero');
  }
  return round2(value);
};

// The entry's date: as given, or now when left out
const parseDate = (value) => {
  if (value === undefined || value === null || value === '') return new Date();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new HttpError(400, 'A valid date is required');
  return date;
};

// @desc    Get all transactions (Ledger)
// @route   GET /api/transactions
// @access  Admin
const getTransactions = async (req, res) => {
  try {
    // The app only shows the client's name and groups by loan id, so populate just those
    // fields instead of embedding the full client and loan record in every transaction
    const transactions = await Transaction.find()
      .populate('client', 'name')
      .populate('loan', '_id')
      .populate('collectedBy', 'name')
      .sort({ date: -1, createdAt: -1 })
      .lean();
    res.status(200).json({ success: true, data: transactions });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Server Error' });
  }
};

// @desc    Where the business's cash is: in the admin's hand, and with staff
// @route   GET /api/transactions/cash
// @access  Admin
const getCashSplit = async (req, res) => {
  try {
    res.json({ success: true, data: await currentCash() });
  } catch (error) {
    sendError(res, error, 'Cash Split Error:');
  }
};

// @desc    Log a new transaction (Repayment, Capital Injection, etc)
// @route   POST /api/transactions
// @access  Admin
// A repayment says whose hand the money went to (cashWith: STAFF or ADMIN; left out, as older app versions do, it
// is the admin's). A CASH_TRANSFER moves cash between hands: cashWith ADMIN is received from staff, STAFF is moved
// to staff; it can't take more than the hand it leaves holds.
const addTransaction = async (req, res) => {
  try {
    const { type, amount, client, loan, notes, date, cashWith } = req.body;
    if (cashWith !== undefined && !CASH_HOLDERS.includes(cashWith)) {
      throw new HttpError(400, 'cashWith must be ADMIN or STAFF');
    }

    if (type === 'REPAYMENT') {
      if (!loan) {
        return res.status(400).json({ success: false, error: 'Loan ID is required for a repayment' });
      }
      // The loan update and the ledger entry are saved together, or not at all
      const transaction = await withTransaction((session) =>
        applyRepayment({ loanId: loan, amount, date, notes, client, extra: { cashWith: cashWith || 'ADMIN' } }, session)
      );
      return res.status(201).json({ success: true, data: transaction });
    }

    if (type === 'CASH_TRANSFER') {
      if (!cashWith) throw new HttpError(400, 'Say where the cash moved to: ADMIN (received from staff) or STAFF (moved to staff)');
      const value = parseAmount(amount);
      const when = parseDate(date);
      const transaction = await withTransaction(async (session) => {
        await lockCash(session);
        const { withStaff, inHand } = await currentCash(session);
        const available = cashWith === 'ADMIN' ? withStaff : inHand;
        if (value > available + EPSILON) {
          throw new HttpError(400, cashWith === 'ADMIN' ? `Staff have only ${rupees(available)}` : `You have only ${rupees(available)}`);
        }
        const [created] = await Transaction.create([{
          type, amount: value, cashWith, date: when, notes,
        }], { session });
        return created;
      });
      return res.status(201).json({ success: true, data: transaction });
    }

    // Disbursements are made by giving a loan (POST /api/loans), so the loan and its ledger entry stay together
    if (!CAPITAL_TYPES.includes(type)) {
      throw new HttpError(400, 'Type must be REPAYMENT, CASH_TRANSFER, CAPITAL_INJECTION, CAPITAL_WITHDRAWAL or BUSINESS_EXPENSE');
    }
    if (notes !== undefined && notes !== null && typeof notes !== 'string') throw new HttpError(400, 'Note must be text');
    const transaction = await Transaction.create({
      type,
      amount: parseAmount(amount),
      date: parseDate(date),
      notes: notes?.trim() || undefined,
    });

    res.status(201).json({ success: true, data: transaction });
  } catch (error) {
    sendError(res, error, 'Add Transaction Error:');
  }
};

// @desc    Delete/Undo a transaction
// @route   DELETE /api/transactions/:id
// @access  Admin
const deleteTransaction = async (req, res) => {
  try {
    await withTransaction(async (session) => {
      const transaction = await Transaction.findById(req.params.id).session(session);
      if (!transaction) {
        throw new HttpError(404, 'Transaction not found');
      }

      // Undoing money that went to staff can't leave them holding less than nothing: what they have since handed
      // over has to be undone first
      const leftStaff = transaction.cashWith === 'STAFF' && ['REPAYMENT', 'CASH_TRANSFER'].includes(transaction.type);
      if (leftStaff) await lockCash(session);
      if (leftStaff && (await currentCash(session)).withStaff - transaction.amount < -EPSILON) {
        throw new HttpError(409, 'Staff have already given you this money. Undo the "Staff gave me" entry first.');
      }

      // Undoing a disbursement undoes the loan it gave: the loan goes too, so it no longer counts as money lent out
      // or shows up to collect. Only a loan nothing has happened on yet can go: its repayments, and staff
      // collections waiting for approval, have to be undone or rejected first.
      if (transaction.type === 'DISBURSEMENT' && transaction.loan) {
        const [repayments, waiting] = await Promise.all([
          Transaction.countDocuments({ type: 'REPAYMENT', loan: transaction.loan }).session(session),
          CollectionEntry.countDocuments({ loan: transaction.loan, status: 'PENDING' }).session(session),
        ]);
        if (repayments) {
          throw new HttpError(409, `This loan has ${repayments} ${repayments === 1 ? 'repayment' : 'repayments'}. Undo ${repayments === 1 ? 'it' : 'them'} first.`);
        }
        if (waiting) {
          throw new HttpError(409, `Staff collections for this loan are waiting for approval. Reject ${waiting === 1 ? 'it' : 'them'} first.`);
        }
        await Loan.deleteOne({ _id: transaction.loan }, { session });
      }

      // Reverse loan calculations if it was a repayment
      if (transaction.type === 'REPAYMENT' && transaction.loan) {
        const activeLoan = await Loan.findById(transaction.loan).session(session);
        if (activeLoan) {
          activeLoan.totalRepaid -= transaction.amount;
          activeLoan.pendingAmount += transaction.amount;
          activeLoan.principalRecovered -= (transaction.principalPortion || 0);
          activeLoan.profitRealized -= (transaction.profitPortion || 0);

          // If the loan was marked closed but now has pending amount, reactivate it
          if (activeLoan.status === 'CLOSED' && activeLoan.pendingAmount > 0) {
            activeLoan.status = 'ACTIVE';
            activeLoan.resolvedAt = undefined;
          }

          await activeLoan.save({ session });
        }
      }

      await transaction.deleteOne({ session });

      // An approved staff collection that is undone shows as reversed to the staff member
      if (transaction.collectionEntry) {
        await CollectionEntry.updateOne(
          { _id: transaction.collectionEntry },
          { $set: { status: 'REVERSED' } },
          { session }
        );
      }
    });

    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    sendError(res, error, 'Delete Transaction Error:');
  }
};

module.exports = {
  getTransactions,
  getCashSplit,
  addTransaction,
  deleteTransaction,
};
