const express = require('express');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const { runRetention, getRetentionConfig } = require('../services/retentionService');
const RetentionRun = require('../models/RetentionRun');
const { getSystemSettings, updateSystemSettings } = require('../services/settingsService');

const router = express.Router();

// GET /api/admin/retention/status
router.get('/status', requireAuth, async (req, res) => {
  const settings = await getSystemSettings();
  const cfg = getRetentionConfig();
  const lastRuns = await RetentionRun.find().sort({ startedAt: -1 }).limit(10).lean();
  res.json({
    settings: {
      retentionDays: settings.retentionDays,
      retentionEnabledDb: settings.retentionEnabled,
      retentionDryRunDefault: settings.retentionDryRunDefault,
      siteName: settings.siteName,
      siteKey: settings.key
    },
    env: cfg,
    lastRuns
  });
});

// POST /api/admin/retention/run  { dryRun?: boolean }
router.post('/run', requireAuth, requireCsrf, async (req, res) => {
  const dryRun = req.body && typeof req.body.dryRun === 'boolean' ? req.body.dryRun : undefined;
  const result = await runRetention({ dryRun, triggeredBy: req.user?.username || 'admin' });
  res.status(result.ok ? 200 : 500).json(result);
});

// PATCH /api/admin/retention/settings
router.patch('/settings', requireAuth, requireCsrf, async (req, res) => {
  const patch = {};
  if (req.body.retentionDays !== undefined) {
    const days = Number(req.body.retentionDays);
    if (!Number.isFinite(days) || days < 0 || days > 3650) return res.status(400).json({ error: 'retentionDays must be 0-3650 (0 = keep forever)' });
    patch.retentionDays = days;
  }
  if (req.body.retentionDryRunDefault !== undefined) patch.retentionDryRunDefault = !!req.body.retentionDryRunDefault;
  if (req.body.retentionEnabled !== undefined) patch.retentionEnabled = !!req.body.retentionEnabled;
  const s = await updateSystemSettings(patch);
  res.json({ ok: true, settings: s });
});

module.exports = router;
