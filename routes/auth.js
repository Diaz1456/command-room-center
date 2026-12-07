const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const User = require('../models/User');
const { issueCsrfCookie, COOKIE_NAME } = require('../middleware/auth');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20, // per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again later.' }
});

function signSession(user) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return jwt.sign(
    { sub: String(user._id), tv: user.tokenVersion || 0, type: 'session', username: user.username, role: user.role },
    secret,
    { expiresIn: process.env.JWT_EXPIRES_IN || '12h' }
  );
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 12 * 60 * 60 * 1000
  });
}

function passwordPolicyError(password, username) {
  if (typeof password !== 'string') return 'Password is required.';
  if (password.length < 12) return 'Password must be at least 12 characters.';
  if (username && password.toLowerCase().includes(String(username).toLowerCase())) {
    return 'Password must not contain the username.';
  }
  // basic complexity check
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(r => r.test(password)).length;
  if (classes < 3) return 'Password must include at least 3 of: lowercase, uppercase, number, symbol.';
  return null;
}

async function ensureAdminUser() {
  const username = (process.env.ADMIN_USERNAME || 'admin').toLowerCase().trim();
  const existing = await User.findOne({ username });
  if (existing) return existing;

  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    console.warn('[AUTH] No admin user exists and ADMIN_PASSWORD not set. Create one via env or /setup flow.');
    return null;
  }
  const hash = await bcrypt.hash(password, 12);
  const user = await User.create({
    username,
    email: (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
    passwordHash: hash,
    role: 'admin'
  });
  console.log(`[AUTH] Admin user created: ${username}`);
  return user;
}

function safeAuthError(res) {
  // Do not leak whether account exists
  return res.status(401).json({ error: 'Invalid username or password.' });
}

router.post('/login', loginLimiter, async (req, res) => {
  try {
    const username = String((req.body && req.body.username) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');

    if (!username || !password) return safeAuthError(res);

    // Per-account attempt tracking
    const user = await User.findOne({ username });
    if (!user) {
      // do dummy compare to reduce timing leak
      await bcrypt.compare(password, '$2a$12$invalidinvalidinvalidinvalidinvAliiiiiiiiiiiiiiiiiiiiiii');
      return safeAuthError(res);
    }

    if (user.isLocked()) {
      return res.status(429).json({ error: 'Account temporarily locked. Try again later.' });
    }

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) {
      user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
      if (user.failedLoginAttempts >= 10) {
        user.lockUntil = new Date(Date.now() + 15 * 60 * 1000);
        user.failedLoginAttempts = 0;
      }
      await user.save();
      console.warn(`[AUTH] Failed login for username="${username}" ip=${req.ip}`);
      return safeAuthError(res);
    }

    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    user.lastLoginAt = new Date();
    await user.save();

    const token = signSession(user);
    setSessionCookie(res, token);
    const csrf = issueCsrfCookie(res);

    res.json({ ok: true, user: user.toSafeJSON(), csrfToken: csrf });
  } catch (err) {
    console.error('[AUTH] Login error:', err.message);
    res.status(500).json({ error: 'Login failed.' });
  }
});

router.post('/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.clearCookie('aegis_csrf', { path: '/' });
  res.json({ ok: true });
});

router.get('/me', async (req, res) => {
  // Lightweight session check for frontend
  try {
    const token = req.cookies && req.cookies[COOKIE_NAME];
    if (!token) return res.status(401).json({ error: 'Not authenticated' });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type !== 'session') return res.status(401).json({ error: 'Not authenticated' });
    const user = await User.findById(payload.sub);
    if (!user || (payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      return res.status(401).json({ error: 'Not authenticated' });
    }
    const csrf = req.cookies.aegis_csrf || issueCsrfCookie(res);
    res.json({ ok: true, user: user.toSafeJSON(), csrfToken: csrf });
  } catch (_) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
});

router.post('/change-password', async (req, res) => {
  try {
    const token = req.cookies && req.cookies[COOKIE_NAME];
    if (!token) return res.status(401).json({ error: 'Authentication required' });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type !== 'session') return res.status(401).json({ error: 'Authentication required' });
    const user = await User.findById(payload.sub);
    if (!user || (payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const currentPassword = String((req.body && req.body.currentPassword) || '');
    const newPassword = String((req.body && req.body.newPassword) || '');
    const confirmPassword = String((req.body && req.body.confirmPassword) || '');

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ error: 'All password fields are required.' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'New password and confirmation do not match.' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ error: 'New password must be different from current password.' });
    }

    const policyErr = passwordPolicyError(newPassword, user.username);
    if (policyErr) return res.status(400).json({ error: policyErr });

    const ok = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!ok) {
      // generic message, but do not leak account existence
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 12);
    user.passwordChangedAt = new Date();
    user.tokenVersion = (user.tokenVersion || 0) + 1; // invalidate other sessions
    await user.save();

    // Issue fresh session for this browser
    const newToken = signSession(user);
    setSessionCookie(res, newToken);
    const csrf = issueCsrfCookie(res);

    res.json({ ok: true, message: 'Password changed successfully.', csrfToken: csrf });
  } catch (err) {
    console.error('[AUTH] Change password error:', err.message);
    return res.status(500).json({ error: 'Could not change password.' });
  }
});

module.exports = { router, ensureAdminUser, passwordPolicyError };
