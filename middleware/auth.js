const jwt = require('jsonwebtoken');
const db = require('../db');

function authRequired(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Avtorizatsiya talab qilinadi (token yo\'q)' });
  }
  const token = header.split(' ')[1];
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET || 'dev_secret_change_me');

    // Make sure this user still exists (handles stale tokens after a DB reset,
    // and picks up role changes without requiring the user to log out/in).
    const user = db.prepare('SELECT id, email, role, status FROM users WHERE id = ?').get(payload.id);
    if (!user) {
      return res.status(401).json({ error: 'Sessiyangiz eskirgan. Iltimos, qaytadan kiring.' });
    }

    req.user = user; // { id, email, role, status }
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Token yaroqsiz yoki muddati tugagan' });
  }
}

function adminRequired(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Faqat administratorlar uchun' });
  }
  next();
}

module.exports = { authRequired, adminRequired };
