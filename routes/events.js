const express = require('express');
const SecurityEvent = require('../models/SecurityEvent');
const { createEvent } = require('../services/eventService');
const { evaluateRules } = require('../services/automationService');

const router = express.Router();

// GET /api/events - list/filter events
router.get('/', async (req, res) => {
  const { type, category, acknowledged, limit = 100, before } = req.query;
  const q = {};
  if (type) q.type = type;
  if (category) q.category = category;
  if (acknowledged !== undefined) q.acknowledged = acknowledged === 'true';
  if (before) q.timestamp = { $lt: new Date(before) };

  const events = await SecurityEvent.find(q)
    .sort({ timestamp: -1 })
    .limit(Math.min(Number(limit) || 100, 200));
  res.json(events);
});

// GET /api/events/stats/summary - counters for dashboard
router.get('/stats/summary', async (req, res) => {
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const since1h = new Date(Date.now() - 60 * 60 * 1000);

  const [total, last24h, last1h, unacknowledged, criticalUnacked, byType, byCategory, relayActivations] = await Promise.all([
    SecurityEvent.countDocuments(),
    SecurityEvent.countDocuments({ timestamp: { $gte: since24h } }),
    SecurityEvent.countDocuments({ timestamp: { $gte: since1h } }),
    SecurityEvent.countDocuments({ acknowledged: false }),
    SecurityEvent.countDocuments({ acknowledged: false, type: 'CRITICAL' }),
    SecurityEvent.aggregate([{ $group: { _id: '$type', count: { $sum: 1 } } }]),
    SecurityEvent.aggregate([{ $group: { _id: '$category', count: { $sum: 1 } } }]),
    SecurityEvent.countDocuments({ category: 'RELAY', timestamp: { $gte: since24h } })
  ]);

  res.json({
    total,
    last24h,
    last1h,
    unacknowledged,
    criticalUnacked,
    relayActivations24h: relayActivations,
    byType: Object.fromEntries(byType.map(x => [x._id, x.count])),
    byCategory: Object.fromEntries(byCategory.map(x => [x._id, x.count]))
  });
});

// GET /api/events/stats/hourly - events per hour for last 24h
router.get('/stats/hourly', async (req, res) => {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await SecurityEvent.aggregate([
    { $match: { timestamp: { $gte: since } } },
    {
      $group: {
        _id: {
          y: { $year: '$timestamp' },
          m: { $month: '$timestamp' },
          d: { $dayOfMonth: '$timestamp' },
          h: { $hour: '$timestamp' },
          type: '$type'
        },
        count: { $sum: 1 }
      }
    },
    { $sort: { '_id.y': 1, '_id.m': 1, '_id.d': 1, '_id.h': 1 } }
  ]);

  // Build 24 hourly buckets
  const buckets = [];
  const now = new Date();
  for (let i = 23; i >= 0; i--) {
    const t = new Date(now.getTime() - i * 60 * 60 * 1000);
    t.setMinutes(0, 0, 0);
    const key = `${t.getUTCFullYear()}-${t.getUTCMonth() + 1}-${t.getUTCDate()}-${t.getUTCHours()}`;
    buckets.push({
      key,
      label: t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      hour: t.toISOString(),
      INFO: 0,
      WARN: 0,
      CRITICAL: 0,
      total: 0
    });
  }
  const bucketMap = new Map(buckets.map(b => [b.key, b]));

  for (const row of rows) {
    const key = `${row._id.y}-${row._id.m}-${row._id.d}-${row._id.h}`;
    const b = bucketMap.get(key);
    if (b) {
      b[row._id.type] = (b[row._id.type] || 0) + row.count;
      b.total += row.count;
    }
  }

  res.json(buckets);
});

// POST /api/events - create event (used by backend/internal tools; also allows manual test)
router.post('/', async (req, res) => {
  const { type, category, message, source, deviceId, snapshotUrl, metadata } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message is required' });
  const event = await createEvent(req, {
    type: type || 'INFO',
    category: category || 'SYSTEM',
    message,
    source: source || 'operator',
    deviceId: deviceId || 'esp32-cam-01',
    snapshotUrl: snapshotUrl || '',
    metadata: metadata || {}
  });

  // Evaluate automation rules asynchronously (don't block response too long)
  evaluateRules(req, event).catch(err => console.error('[Automation] eval error:', err.message));

  res.status(201).json(event);
});

// PATCH /api/events/:id/ack - acknowledge
router.patch('/:id/ack', async (req, res) => {
  const { acknowledgedBy } = req.body || {};
  const event = await SecurityEvent.findByIdAndUpdate(
    req.params.id,
    { $set: { acknowledged: true, acknowledgedAt: new Date(), acknowledgedBy: acknowledgedBy || 'operator' } },
    { new: true }
  );
  if (!event) return res.status(404).json({ error: 'Event not found' });
  req.app.get('io')?.emit('event:update', event);
  res.json(event);
});

// POST /api/events/ack-all - acknowledge all
router.post('/ack-all', async (req, res) => {
  const { acknowledgedBy } = req.body || {};
  const result = await SecurityEvent.updateMany(
    { acknowledged: false },
    { $set: { acknowledged: true, acknowledgedAt: new Date(), acknowledgedBy: acknowledgedBy || 'operator' } }
  );
  req.app.get('io')?.emit('events:bulk-ack', { modified: result.modifiedCount });
  res.json({ ok: true, modified: result.modifiedCount });
});

module.exports = router;
