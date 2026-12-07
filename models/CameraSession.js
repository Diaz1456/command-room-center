const mongoose = require('mongoose');

const CameraSessionSchema = new mongoose.Schema(
  {
    jti: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    peerId: { type: String, required: true },
    site: { type: String, required: true },
    usedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, index: true },
    createdByIp: { type: String, default: '' },
    usedByIp: { type: String, default: '' },
    userAgent: { type: String, default: '' }
  },
  { timestamps: true }
);

// TTL cleanup for expired sessions (Mongo will sweep periodically)
CameraSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('CameraSession', CameraSessionSchema);
