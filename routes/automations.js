const express = require('express');
const AutomationRule = require('../models/AutomationRule');

const router = express.Router();

// GET /api/automations
router.get('/', async (req, res) => {
  const rules = await AutomationRule.find().sort({ createdAt: -1 });
  res.json(rules);
});

// POST /api/automations
router.post('/', async (req, res) => {
  const { name, enabled, trigger, action, cooldownMs } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name is required' });
  const rule = await AutomationRule.create({
    name,
    enabled: enabled !== undefined ? !!enabled : true,
    trigger: trigger || { eventType: 'CRITICAL', category: 'ANY' },
    action: action || { type: 'RELAY_PULSE', target: 'relay1', durationMs: 10000 },
    cooldownMs: cooldownMs !== undefined ? Number(cooldownMs) : 30000,
    createdBy: 'operator'
  });
  res.status(201).json(rule);
});

// PATCH /api/automations/:id
router.patch('/:id', async (req, res) => {
  const allowed = ['name', 'enabled', 'trigger', 'action', 'cooldownMs'];
  const update = {};
  for (const k of allowed) if (req.body[k] !== undefined) update[k] = req.body[k];
  const rule = await AutomationRule.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
  if (!rule) return res.status(404).json({ error: 'Rule not found' });
  res.json(rule);
});

// DELETE /api/automations/:id
router.delete('/:id', async (req, res) => {
  const rule = await AutomationRule.findByIdAndDelete(req.params.id);
  if (!rule) return res.status(404).json({ error: 'Rule not found' });
  res.json({ ok: true });
});

// POST /api/automations/:id/toggle
router.post('/:id/toggle', async (req, res) => {
  const rule = await AutomationRule.findById(req.params.id);
  if (!rule) return res.status(404).json({ error: 'Rule not found' });
  rule.enabled = !rule.enabled;
  await rule.save();
  res.json(rule);
});

module.exports = router;
