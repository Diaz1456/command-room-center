const mongoose = require('mongoose');

const SystemSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true, index: true },
    // Feature 2: which camera source may trigger relay
    relayTriggerSource: {
      type: String,
      enum: ['esp32', 'mobile', 'both', 'none'],
      default: 'esp32'
    },
    relayDebounceMs: { type: Number, default: 3000, min: 250, max: 60000 },
    lastRelayTriggerAt: { type: Date, default: null },
    lastRelayTriggerBy: { type: String, default: '' },

    // Feature 5: retention
    retentionDays: { type: Number, default: 30, min: 0, max: 3650 }, // 0 = keep forever
    retentionEnabled: { type: Boolean, default: false }, // DB mirror; env RETENTION_ENABLED is authoritative gate
    retentionDryRunDefault: { type: Boolean, default: true },

    // Site/group label (single-site default)
    siteName: { type: String, default: 'AEGIS-SITE-01' }
  },
  { timestamps: true }
);

module.exports = mongoose.model('SystemSettings', SystemSettingsSchema);
