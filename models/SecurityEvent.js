const mongoose = require('mongoose');

const SecurityEventSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['INFO', 'WARN', 'CRITICAL'],
      default: 'INFO',
      index: true
    },
    category: {
      type: String,
      enum: ['SYSTEM', 'MOTION', 'FACE', 'RELAY', 'ALARM', 'ACCESS', 'CAMERA', 'AUTOMATION'],
      default: 'SYSTEM',
      index: true
    },
    message: { type: String, required: true },
    source: { type: String, default: 'system' }, // e.g. 'esp32', 'operator', 'automation'
    deviceId: { type: String, default: 'esp32-cam-01', index: true },
    snapshotUrl: { type: String, default: '' },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    acknowledged: { type: Boolean, default: false, index: true },
    acknowledgedAt: { type: Date, default: null },
    acknowledgedBy: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now, index: true }
  },
  { timestamps: true }
);

SecurityEventSchema.index({ timestamp: -1 });

module.exports = mongoose.model('SecurityEvent', SecurityEventSchema);
