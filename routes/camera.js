const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const CameraSession = require('../models/CameraSession');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

function getIceServers() {
  const iceServers = [];
  const stunUrls = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:global.stun.twilio.com:3478')
    .split(',').map(s => s.trim()).filter(Boolean);
  if (stunUrls.length) iceServers.push({ urls: stunUrls });

  const turnUrl = (process.env.TURN_URL || '').trim();
  const turnUser = (process.env.TURN_USERNAME || '').trim();
  const turnPass = (process.env.TURN_PASSWORD || '').trim();
  if (turnUrl) {
    const turn = { urls: turnUrl.split(',').map(s => s.trim()).filter(Boolean) };
    if (turnUser) turn.username = turnUser;
    if (turnPass) turn.credential = turnPass;
    iceServers.push(turn);
  }
  return iceServers;
}

const verifyLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification attempts. Try again later.' }
});

function getCameraSecret() {
  const secret = process.env.CAMERA_SECRET;
  if (!secret) throw new Error('CAMERA_SECRET is not configured');
  return secret;
}

function getRequestSite(req) {
  // Prefer explicit public origin (Render/custom domain) so QR works behind proxies.
  const envOrigin = (process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || '').trim();
  if (envOrigin) return envOrigin.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

function isPeerIdValid(peerId) {
  return typeof peerId === 'string' && /^[A-Za-z0-9._-]{8,128}$/.test(peerId);
}

// Mint short-lived single-use token for a mobile camera sender
const sessionCreateLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });
router.post('/session', requireAuth, require('../middleware/auth').requireCsrf, sessionCreateLimiter, async (req, res) => {
  try {
    const peerId = String((req.body && req.body.peerId) || '').trim();
    if (!isPeerIdValid(peerId)) {
      return res.status(400).json({ error: 'Invalid peerId.' });
    }
    const deviceId = String((req.body && req.body.deviceId) || '').trim();
    if (deviceId && !/^[A-Za-z0-9._:-]{4,128}$/.test(deviceId)) {
      return res.status(400).json({ error: 'Invalid deviceId.' });
    }

    const jti = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    const site = getRequestSite(req);
    const expiresInSeconds = Math.min(Math.max(Number(process.env.CAMERA_TOKEN_TTL_SECONDS) || 600, 60), 1800);
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

    await CameraSession.create({
      jti,
      userId: req.user._id,
      peerId,
      site,
      expiresAt,
      createdByIp: req.ip
    });

    const token = jwt.sign(
      {
        type: 'camera',
        sub: String(req.user._id),
        peerId,
        site,
        jti,
        ...(deviceId ? { deviceId } : {})
      },
      getCameraSecret(),
      { expiresIn: expiresInSeconds }
    );

    const cameraUrl = `${site}/camera?token=${encodeURIComponent(token)}&peer=${encodeURIComponent(peerId)}${deviceId ? `&device=${encodeURIComponent(deviceId)}` : ''}`;

    res.json({
      ok: true,
      token,
      peerId,
      ...(deviceId ? { deviceId } : {}),
      expiresAt: expiresAt.toISOString(),
      expiresInSeconds,
      cameraUrl
    });
  } catch (err) {
    console.error('[CAMERA] session mint error:', err.message);
    res.status(500).json({ error: 'Could not create camera session.' });
  }
});

// Verify token for sender page (single-use)
router.get('/verify', verifyLimiter, async (req, res) => {
  const token = String(req.query.token || '');
  const peer = String(req.query.peer || '').trim();
    const device = String(req.query.device || '').trim();
    if (!token || !peer) return res.status(400).json({ ok: false, error: 'Missing token or peer.' });

  try {
    const payload = jwt.verify(token, getCameraSecret());
    if (payload.type !== 'camera') return res.status(401).json({ ok: false, error: 'Invalid token.' });
    if (payload.peerId !== peer) return res.status(401).json({ ok: false, error: 'Token peer mismatch.' });
    if (payload.deviceId && device && payload.deviceId !== device) {
      return res.status(401).json({ ok: false, error: 'Token device mismatch.' });
    }

    const session = await CameraSession.findOne({ jti: payload.jti, peerId: payload.peerId });
    if (!session) return res.status(401).json({ ok: false, error: 'Session not found or expired.' });
    if (session.usedAt) return res.status(401).json({ ok: false, error: 'This camera link was already used.' });
    if (session.expiresAt.getTime() < Date.now()) return res.status(401).json({ ok: false, error: 'Camera link expired.' });

    // Bind to requesting site (prevents token reuse on another origin)
    const reqSite = getRequestSite(req);
    if (session.site !== reqSite) {
      return res.status(401).json({ ok: false, error: 'Token site mismatch.' });
    }

    session.usedAt = new Date();
    session.usedByIp = req.ip;
    session.userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
    await session.save();

    res.json({
      ok: true,
      peerId: session.peerId,
      ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
      site: session.site,
      expiresAt: session.expiresAt.toISOString()
    });
  } catch (err) {
    const msg = err && err.name === 'TokenExpiredError' ? 'Camera link expired.' : 'Invalid or expired token.';
    return res.status(401).json({ ok: false, error: msg });
  }
});

// Optional: allow operator to invalidate an unused session (nice hardening)
router.post('/session/:jti/revoke', requireAuth, require('../middleware/auth').requireCsrf, async (req, res) => {
  const { jti } = req.params;
  const session = await CameraSession.findOne({ jti, userId: req.user._id });
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  if (!session.usedAt) {
    session.usedAt = new Date();
    session.usedByIp = 'revoked';
    await session.save();
  }
  res.json({ ok: true });
});

module.exports = router;
