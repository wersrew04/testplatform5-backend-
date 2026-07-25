const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../db');
const { rateLimit } = require('../middleware/rateLimit');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 8,
  message: "Juda ko'p urinish qildingiz. Iltimos, 10 daqiqadan so'ng qayta urinib ko'ring.",
  keyFn: (req) => (req.body && req.body.email ? req.body.email.toLowerCase() : req.ip),
});
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  message: "Juda ko'p ro'yxatdan o'tish urinishi. Iltimos, birozdan so'ng qayta urinib ko'ring.",
  keyFn: (req) => (req.body && req.body.email ? req.body.email.toLowerCase() : req.ip),
});

// ---------- REGISTER ----------
router.post('/register', registerLimiter, (req, res) => {
  const { full_name, email, password, telegram_id } = req.body;

  if (!full_name || !email || !password) {
    return res.status(400).json({ error: 'Barcha maydonlarni to\'ldiring' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Parol kamida 6 ta belgidan iborat bo\'lishi kerak' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    return res.status(409).json({ error: 'Bu email allaqachon ro\'yxatdan o\'tgan' });
  }

  const password_hash = bcrypt.hashSync(password, 10);

  // The very first person to register becomes admin automatically
  const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  const role = userCount === 0 ? 'admin' : 'user';

  // If a telegram_id is provided, unlink it from any other user to prevent conflicts
  if (telegram_id) {
    db.prepare('UPDATE users SET telegram_id = NULL WHERE telegram_id = ?').run(String(telegram_id));
  }

  const info = db
    .prepare('INSERT INTO users (full_name, email, password_hash, role, telegram_id, status) VALUES (?, ?, ?, ?, ?, ?)')
    .run(full_name, email, password_hash, role, telegram_id ? String(telegram_id) : null, 'regular');

  const user = { id: info.lastInsertRowid, full_name, email, role, telegram_id, status: 'regular', gender: null, age: null, phone_number: null };
  const token = jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET || 'dev_secret_change_me',
    { expiresIn: '7d' }
  );

  res.status(201).json({ token, user });
});

// ---------- LOGIN ----------
router.post('/login', loginLimiter, (req, res) => {
  const { email, password, telegram_id } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email va parolni kiriting' });
  }

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Email yoki parol noto\'g\'ri' });
  }

  // Link telegram_id if provided
  if (telegram_id) {
    // Unlink from other accounts
    db.prepare('UPDATE users SET telegram_id = NULL WHERE telegram_id = ?').run(String(telegram_id));
    db.prepare('UPDATE users SET telegram_id = ? WHERE id = ?').run(String(telegram_id), user.id);
    user.telegram_id = String(telegram_id);
  }

  const token = jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET || 'dev_secret_change_me',
    { expiresIn: '7d' }
  );

  res.json({
    token,
    user: {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      role: user.role,
      telegram_id: user.telegram_id || null,
      status: user.status || 'regular',
      gender: user.gender || null,
      age: user.age || null,
      phone_number: user.phone_number || null
    },
  });
});

// ---------- TELEGRAM WEB APP AUTO-LOGIN ----------
router.post('/telegram-login', (req, res) => {
  const { initData } = req.body;
  if (!initData) {
    return res.status(400).json({ error: 'initData yuborilishi shart' });
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  const userString = params.get('user');

  if (!hash || !userString) {
    return res.status(400).json({ error: 'Noto\'g\'ri initData formati' });
  }

  const botToken = process.env.BOT_TOKEN;
  if (botToken) {
    // Verify Telegram Hash
    const keys = Array.from(params.keys()).filter(k => k !== 'hash').sort();
    const dataCheckString = keys.map(k => `${k}=${params.get(k)}`).join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    if (calculatedHash !== hash) {
      return res.status(401).json({ error: 'Telegram tekshiruvi muvaffaqiyatsiz tugadi (hash mos kelmadi)' });
    }
  }

  let tgUser;
  try {
    tgUser = JSON.parse(userString);
  } catch (e) {
    return res.status(400).json({ error: 'User ma\'lumotlari noto\'g\'ri JSON formatda' });
  }

  const telegramId = String(tgUser.id);
  const user = db.prepare('SELECT id, full_name, email, role, telegram_id, status, gender, age, phone_number FROM users WHERE telegram_id = ?').get(telegramId);

  if (user) {
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      process.env.JWT_SECRET || 'dev_secret_change_me',
      { expiresIn: '7d' }
    );
    res.json({ token, user });
  } else {
    res.status(404).json({ error: 'Hisob topilmadi', telegram_id: telegramId, first_name: tgUser.first_name, last_name: tgUser.last_name });
  }
});

module.exports = router;
