const mongoose = require('mongoose');

const RetentionRunSchema = new mongoose.Schema(
  {
    startedAt: { type: Date, default: Date.now, index: true },
    finishedAt: { type: Date, default: null },
    scanned: { type: Number, default: 0 },
    deleted: { type: Number, default: 0 },
    freedBytes: { type: Number, default: 0 },
    errors: { type: Number, default: 0 },
    errorDetails: { type: [String], default: [] },
    dryRun: { type: Boolean, default: true },
    triggeredBy: { type: String, default: 'scheduler' }, // scheduler | admin
    status: { type: String, enum: ['running', 'completed', 'failed'], default: 'running' },
    siteKey: { type: String, default: 'default' },
    retentionDays: { type: Number, default: 30 }
  },
  { timestamps: true }
);

module.exports = mongoose.model('RetentionRun', RetentionRunSchema);
