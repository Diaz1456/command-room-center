const mongoose = require('mongoose');

const AutomationRuleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    trigger: {
      eventType: { type: String, enum: ['INFO', 'WARN', 'CRITICAL'], default: 'CRITICAL' },
      category: { type: String, default: 'ANY' } // ANY or specific category
    },
    action: {
      type: { type: String, enum: ['RELAY_ON', 'RELAY_OFF', 'RELAY_PULSE'], default: 'RELAY_PULSE' },
      target: { type: String, default: 'relay1' },
      durationMs: { type: Number, default: 10000 } // used for PULSE/auto-off
    },
    cooldownMs: { type: Number, default: 30000 },
    lastTriggeredAt: { type: Date, default: null },
    createdBy: { type: String, default: 'system' }
  },
  { timestamps: true }
);

module.exports = mongoose.model('AutomationRule', AutomationRuleSchema);
