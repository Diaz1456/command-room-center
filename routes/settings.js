const express = require('express');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const { getSystemSettings, updateSystemSettings, getCameraSettings, updateCameraSettings } = require('../services/settingsService');
const { getRetentionConfig } = require('../services/retentionService');
const RetentionRun = require('../models/RetentionRun');

const router = express.Router();

// GET /api/settings/system
router.get('/system', requireAuth, async (req, res) => {
  const s = await getSystemSettings();
  const retentionCfg = getRetentionConfig();
  res.json({
    key: s.key,
    siteName: s.siteName,
    relayTriggerSource: s.relayTriggerSource,
    relayDebounceMs: s.relayDebounceMs,
    retentionDays: s.retentionDays,
    retentionEnabledDb: s.retentionEnabled,
    retentionDryRunDefault: s.retentionDryRunDefault,
    retentionEnv: retentionCfg,
    lastRelayTriggerAt: s.lastRelayTriggerAt,
    lastRelayTriggerBy: s.lastRelayTriggerBy
  });
});

// PUT /api/sites/:id/relay-source (single-site; :id accepted as "default")
router.put('/sites/:id/relay-source', requireAuth, requireCsrf, async (req, res) => {
  const source = String((req.body && req.body.relaySource) || '').toLowerCase();
  const allowed = ['esp32', 'mobile', 'both', 'none'];
  if (!allowed.includes(source)) {
    return res.status(400).json({ error: 'relaySource must be one of: esp32, mobile, both, none' });
  }
  const s = await updateSystemSettings({ relayTriggerSource: source });
  res.json({ ok: true, relayTriggerSource: s.relayTriggerSource, siteId: s.key });
});

// PATCH /api/settings/system
router.patch('/system', requireAuth, requireCsrf, async (req, res) => {
  const patch = {};
  if (req.body.relayTriggerSource !== undefined) {
    const source = String(req.body.relayTriggerSource).toLowerCase();
    if (!['esp32', 'mobile', 'both', 'none'].includes(source)) return res.status(400).json({ error: 'Invalid relayTriggerSource' });
    patch.relayTriggerSource = source;
  }
  if (req.body.relayDebounceMs !== undefined) patch.relayDebounceMs = Math.min(Math.max(Number(req.body.relayDebounceMs) || 3000, 250), 60000);
  if (req.body.retentionDays !== undefined) {
    const days = Number(req.body.retentionDays);
    if (!Number.isFinite(days) || days < 0 || days > 3650) return res.status(400).json({ error: 'retentionDays must be 0-3650' });
    patch.retentionDays = days;
  }
  if (req.body.retentionEnabled !== undefined) patch.retentionEnabled = !!req.body.retentionEnabled;
  if (req.body.retentionDryRunDefault !== undefined) patch.retentionDryRunDefault = !!req.body.retentionDryRunDefault;
  if (req.body.siteName !== undefined) patch.siteName = String(req.body.siteName).slice(0, 80);
  const s = await updateSystemSettings(patch);
  res.json({ ok: true, settings: s });
});

// GET /api/settings/cameras/:deviceId
router.get('/cameras/:deviceId', requireAuth, async (req, res) => {
  const s = await getCameraSettings(req.params.deviceId);
  res.json(s);
});

// PATCH /api/settings/cameras/:deviceId
router.patch('/cameras/:deviceId', requireAuth, requireCsrf, async (req, res) => {
  const body = req.body || {};
  const patch = {};
  if (body.resolution !== undefined) patch.resolution = body.resolution;
  if (body.jpegQuality !== undefined) patch.jpegQuality = body.jpegQuality;
  if (body.motionDetection !== undefined) patch.motionDetection = body.motionDetection;
  const s = await updateCameraSettings(req.params.deviceId, patch);
  res.json({ ok: true, settings: s });
});

module.exports = router;
