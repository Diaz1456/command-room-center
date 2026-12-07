const jwt = require('jsonwebtoken');
const User = require('../models/User');

const COOKIE_NAME = 'aegis_session';

function getTokenFromReq(req) {
  const cookieToken = req.cookies && req.cookies[COOKIE_NAME];
  if (cookieToken) return cookieToken;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return null;
}

async function requireAuth(req, res, next) {
  try {
    const token = getTokenFromReq(req);
    if (!token) return res.status(401).json({ error: 'Authentication required' });

    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type !== 'session') return res.status(401).json({ error: 'Invalid session' });

    const user = await User.findById(payload.sub);
    if (!user) return res.status(401).json({ error: 'Invalid session' });
    if ((payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      return res.status(401).json({ error: 'Session expired' });
    }

    req.user = user;
    req.auth = payload;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Authentication required' });
  }
}

async function requireAuthPage(req, res, next) {
  try {
    const token = getTokenFromReq(req);
    if (!token) return res.redirect('/login.html');
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type !== 'session') return res.redirect('/login.html');
    const user = await User.findById(payload.sub);
    if (!user || (payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      res.clearCookie(COOKIE_NAME);
      return res.redirect('/login.html');
    }
    req.user = user;
    req.auth = payload;
    next();
  } catch (_) {
    res.clearCookie(COOKIE_NAME);
    return res.redirect('/login.html');
  }
}

// CSRF: double-submit cookie pattern for browser state-changing requests.
// Safe methods are ignored. Requests authenticated via Bearer are treated as API clients.
function requireCsrf(req, res, next) {
  const method = req.method.toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return next();

  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return next(); // non-cookie API auth

  const cookie = req.cookies && req.cookies.aegis_csrf;
  const header = req.headers['x-csrf-token'];
  if (!cookie || !header || cookie !== header) {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }
  next();
}

function issueCsrfCookie(res) {
  const token = require('crypto').randomBytes(24).toString('hex');
  res.cookie('aegis_csrf', token, {
    httpOnly: false, // must be readable by JS to send as header
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/'
  });
  return token;
}

module.exports = { requireAuth, requireAuthPage, requireCsrf, issueCsrfCookie, COOKIE_NAME };
