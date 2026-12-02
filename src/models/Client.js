const mongoose = require('mongoose');

const clientSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Please add a name'],
      trim: true,
    },
    phone: {
      type: String,
      required: [true, 'Please add a phone number'],
    },
    address: {
      type: String,
    },
    idProof: {
      type: String, // E.g., Aadhar, SSN, Passport number
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE', 'DEFAULTER'],
      default: 'ACTIVE',
    },
    // The client's credit score (see services/clientScore), stored when the admin refreshes scores; left unset
    // until the first refresh. score is null when there was nothing to score yet (reason says why).
    creditScore: {
      type: {
        _id: false,
        score: { type: Number, default: null },
        band: { type: String, default: null },
        reason: { type: String, default: null },
        factors: [{ _id: false, key: String, name: String, weight: Number, score: Number, summary: String }],
        calculatedAt: { type: Date, required: true },
      },
      default: undefined,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Client', clientSchema);
