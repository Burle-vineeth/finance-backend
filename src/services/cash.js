const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');

// Where the business's cash is: with staff (collected by them, not yet handed over) or in the admin's hand.
//
// All cash comes in to and goes out of the admin's hand, except repayments paid to staff, which sit with staff
// until a cash transfer moves them. So the staff's share is their repayments, plus what was moved to them, less
// what they handed over; the admin's hand holds the rest of the cash.
const CASH_IN = ['CAPITAL_INJECTION', 'REPAYMENT'];
const CASH_OUT = ['CAPITAL_WITHDRAWAL', 'DISBURSEMENT', 'BUSINESS_EXPENSE'];

const round2 = (value) => Math.round(value * 100) / 100;

const cashSplit = (transactions) => {
  let total = 0;
  let withStaff = 0;
  for (const t of transactions) {
    if (CASH_IN.includes(t.type)) total += t.amount;
    else if (CASH_OUT.includes(t.type)) total -= t.amount;
    if (t.type === 'REPAYMENT' && t.cashWith === 'STAFF') withStaff += t.amount;
    else if (t.type === 'CASH_TRANSFER') withStaff += t.cashWith === 'STAFF' ? t.amount : -t.amount;
  }
  return { total: round2(total), withStaff: round2(withStaff), inHand: round2(total - withStaff) };
};

// The same split, added up by the database: one row per type and hand instead of every ledger entry.
// Pass a session to read inside a running transaction.
const currentCash = async (session = null) => {
  const groups = await Transaction.aggregate([
    { $group: { _id: { type: '$type', cashWith: '$cashWith' }, amount: { $sum: '$amount' } } },
  ]).session(session);
  return cashSplit(groups.map((g) => ({ type: g._id.type, cashWith: g._id.cashWith, amount: g.amount })));
};

// Takes the cash lock inside a running transaction. Requests that spend cash after checking there is enough of it
// (a loan, a cash transfer) each write this one document first, so two at once can't both pass the check on the
// same money: the second hits a write conflict, withTransaction runs it again, and it sees the first one's result.
const lockCash = async (session) => {
  await mongoose.connection.collection('locks').updateOne(
    { _id: 'cash' },
    { $inc: { version: 1 } },
    { upsert: true, session }
  );
};

module.exports = { cashSplit, currentCash, lockCash };
