const mongoose = require('mongoose');

// One amount put into a savings goal, or taken out of it. Kept apart from the business ledger:
// a savings goal never changes cash on hand or any other dashboard figure.
const savingsEntrySchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['DEPOSIT', 'WITHDRAWAL'],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    // An India day, YYYY-MM-DD (see services/schedule), so a deposit never moves to another day by time zone
    date: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    note: {
      type: String,
      trim: true,
      maxlength: 200,
    },
  },
  { timestamps: true }
);

// An amount the admin is saving up to, reached in steps (milestones): e.g. ₹10,000, then ₹50,000, then ₹80,000,
// then ₹1,00,000. How much is saved, and which milestones are reached, are worked out from the entries
// (see services/savings), so they can't drift from them.
const savingsGoalSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Please add a name'],
      trim: true,
      maxlength: [60, 'Name is too long'],
    },
    targetAmount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    // Ascending, each different, the last one equal to the target
    milestones: {
      type: [Number],
      default: [],
    },
    entries: {
      type: [savingsEntrySchema],
      default: [],
    },
  },
  // Two changes saved at once from the same version: the second is refused (VersionError) rather than lost,
  // so a withdrawal can't pass the "enough saved" check on money another request just took out
  { timestamps: true, optimisticConcurrency: true }
);

module.exports = mongoose.model('SavingsGoal', savingsGoalSchema);
