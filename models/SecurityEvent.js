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
    // Legacy single media field (kept for backward compat)
    snapshotUrl: { type: String, default: '' },
    // Shared motion/media contract (ESP32 + mobile)
    imagePath: { type: String, default: '' },      // local file path (uploads/...)
    imageUrl: { type: String, default: '' },       // public URL (/uploads/...)
    thumbnailPath: { type: String, default: '' },
    thumbnailUrl: { type: String, default: '' },
    clipPath: { type: String, default: '' },
    clipUrl: { type: String, default: '' },
    motionScore: { type: Number, default: null },
    status: { type: String, enum: ['recorded', 'recording', 'deleted'], default: 'recorded', index: true },
    deletedAt: { type: Date, default: null, index: true },
    deleteReason: { type: String, default: '' },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    acknowledged: { type: Boolean, default: false, index: true },
    acknowledgedAt: { type: Date, default: null },
    acknowledgedBy: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now, index: true }
  },
  { timestamps: true }
);

SecurityEventSchema.index({ timestamp: -1 });
SecurityEventSchema.index({ deletedAt: 1, timestamp: -1 });
SecurityEventSchema.index({ deviceId: 1, timestamp: -1 });

module.exports = mongoose.model('SecurityEvent', SecurityEventSchema);
