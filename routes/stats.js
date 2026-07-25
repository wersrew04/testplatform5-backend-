const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { authRequired } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { notifyAdmin } = require('../utils/telegram');

const router = express.Router();

// ---------- MY PROFILE STATS ----------
router.get('/profile/stats', authRequired, (req, res) => {
  const userId = req.user.id;

  const overview = db
    .prepare(
      `SELECT
         COUNT(*) AS total_tests,
         SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS total_passed,
         ROUND(AVG(CASE WHEN total_questions > 0 THEN (score * 100.0 / total_questions) END)) AS avg_percentage
       FROM test_sessions
       WHERE user_id = ? AND finished_at IS NOT NULL`
    )
    .get(userId);

  const byCategory = db
    .prepare(
      `SELECT c.name AS category_name,
              COUNT(*) AS attempts,
              SUM(CASE WHEN s.passed = 1 THEN 1 ELSE 0 END) AS passed_count,
              ROUND(AVG(CASE WHEN s.total_questions > 0 THEN (s.score * 100.0 / s.total_questions) END)) AS avg_percentage
       FROM test_sessions s
       JOIN categories c ON c.id = s.category_id
       WHERE s.user_id = ? AND s.finished_at IS NOT NULL
       GROUP BY s.category_id
       ORDER BY attempts DESC`
    )
    .all(userId);

  res.json({
    total_tests: overview.total_tests || 0,
    total_passed: overview.total_passed || 0,
    avg_percentage: overview.avg_percentage || 0,
    by_category: byCategory,
  });
});

// ---------- LEADERBOARD (public to logged-in users) ----------
router.get('/leaderboard', authRequired, (req, res) => {
  const leaderboard = db
    .prepare(
      `SELECT u.full_name, u.status,
              COUNT(*) AS total_tests,
              SUM(CASE WHEN s.passed = 1 THEN 1 ELSE 0 END) AS total_passed,
              ROUND(AVG(CASE WHEN s.total_questions > 0 THEN (s.score * 100.0 / s.total_questions) END)) AS avg_percentage
       FROM test_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.finished_at IS NOT NULL
       GROUP BY s.user_id
       HAVING total_tests >= 1
       ORDER BY avg_percentage DESC, total_passed DESC
       LIMIT 20`
    )
    .all();

  res.json(leaderboard);
});

// ---------- SETTINGS (PUBLIC) ----------
router.get('/settings', (req, res) => {
  try {
    const settings = db.prepare('SELECT key, value FROM settings').all();
    const result = {};
    for (const s of settings) {
      result[s.key] = s.value;
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- PROFILE UPDATE ----------
router.post('/profile/update', authRequired, (req, res) => {
  const { full_name, telegram_id, age, gender, phone_number } = req.body;
  if (!full_name) {
    return res.status(400).json({ error: 'Ism va familiya kiritilishi shart' });
  }

  // Validate the optional extra fields, if provided
  let ageValue = null;
  if (age !== undefined && age !== null && age !== '') {
    ageValue = Number(age);
    if (!Number.isInteger(ageValue) || ageValue < 5 || ageValue > 120) {
      return res.status(400).json({ error: "Yosh 5 dan 120 gacha bo'lgan butun son bo'lishi kerak" });
    }
  }

  let genderValue = null;
  if (gender !== undefined && gender !== null && gender !== '') {
    if (!['male', 'female'].includes(gender)) {
      return res.status(400).json({ error: "Jins noto'g'ri qiymatda yuborildi" });
    }
    genderValue = gender;
  }

  let phoneValue = null;
  if (phone_number !== undefined && phone_number !== null && phone_number !== '') {
    const cleaned = String(phone_number).trim();
    if (!/^\+?[0-9]{9,15}$/.test(cleaned)) {
      return res.status(400).json({ error: "Telefon raqami noto'g'ri formatda (masalan: +998901234567)" });
    }
    phoneValue = cleaned;
  }

  try {
    if (telegram_id) {
      // Unlink telegram_id from any other user
      db.prepare('UPDATE users SET telegram_id = NULL WHERE telegram_id = ?').run(String(telegram_id));
      db.prepare(
        'UPDATE users SET full_name = ?, telegram_id = ?, age = ?, gender = ?, phone_number = ? WHERE id = ?'
      ).run(full_name, String(telegram_id), ageValue, genderValue, phoneValue, req.user.id);
    } else {
      db.prepare(
        'UPDATE users SET full_name = ?, age = ?, gender = ?, phone_number = ? WHERE id = ?'
      ).run(full_name, ageValue, genderValue, phoneValue, req.user.id);
    }

    const user = db
      .prepare('SELECT id, full_name, email, role, telegram_id, status, gender, age, phone_number FROM users WHERE id = ?')
      .get(req.user.id);
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- CHANGE PASSWORD ----------
router.post('/profile/change-password', authRequired, (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'Joriy va yangi parolni kiriting' });
  }
  if (new_password.length < 6) {
    return res.status(400).json({ error: "Yangi parol kamida 6 ta belgidan iborat bo'lishi kerak" });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user || !bcrypt.compareSync(current_password, user.password_hash)) {
      return res.status(401).json({ error: "Joriy parol noto'g'ri" });
    }
    const newHash = bcrypt.hashSync(new_password, 10);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newHash, req.user.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- UPLOAD PAYMENT RECEIPT (screenshot proof of transfer) ----------
router.post('/profile/upload-receipt', authRequired, upload.single('receipt'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Chek rasmi kerak' });
  res.status(201).json({ url: `/uploads/${req.file.filename}` });
});

// ---------- REQUEST A PRO/VIP UPGRADE (creates a pending payment request; admin must approve) ----------
router.post('/profile/request-upgrade', authRequired, (req, res) => {
  const { tariff, receipt_url } = req.body;
  if (!['pro', 'vip'].includes(tariff)) {
    return res.status(400).json({ error: "Noto'g'ri tarif turi" });
  }
  if (!receipt_url) {
    return res.status(400).json({ error: "To'lov chekining skrinshotini yuklashingiz shart" });
  }

  try {
    const existingPending = db
      .prepare("SELECT id FROM payment_requests WHERE user_id = ? AND status = 'pending'")
      .get(req.user.id);
    if (existingPending) {
      return res.status(409).json({ error: "Sizda allaqachon ko'rib chiqilayotgan so'rov mavjud" });
    }

    const settingKey = tariff === 'pro' ? 'price_pro' : 'price_vip';
    const setting = db.prepare('SELECT value FROM settings WHERE key = ?').get(settingKey);
    const amount = setting ? setting.value : "Noma'lum";

    const info = db
      .prepare('INSERT INTO payment_requests (user_id, tariff, amount, status, receipt_url) VALUES (?, ?, ?, ?, ?)')
      .run(req.user.id, tariff, amount, 'pending', receipt_url);

    const requester = db.prepare('SELECT full_name, email FROM users WHERE id = ?').get(req.user.id);
    notifyAdmin(
      `🧾 <b>Yangi to'lov so'rovi</b>\n` +
      `Foydalanuvchi: ${requester.full_name} (${requester.email})\n` +
      `Tarif: <b>${tariff.toUpperCase()}</b>\n` +
      `Summa: ${amount}\n\n` +
      `Admin panelning "To'lovlar" bo'limidan tekshirib, tasdiqlashingiz mumkin.`
    );

    res.status(201).json({ ok: true, request_id: info.lastInsertRowid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- CANCEL MY OWN PENDING UPGRADE REQUEST ----------
router.delete('/profile/upgrade-request', authRequired, (req, res) => {
  const pending = db
    .prepare("SELECT id FROM payment_requests WHERE user_id = ? AND status = 'pending'")
    .get(req.user.id);
  if (!pending) return res.status(404).json({ error: "Ko'rib chiqilayotgan so'rov topilmadi" });

  db.prepare('DELETE FROM payment_requests WHERE id = ?').run(pending.id);
  res.json({ ok: true });
});

// ---------- MY LATEST UPGRADE REQUEST STATUS ----------
router.get('/profile/upgrade-status', authRequired, (req, res) => {
  const latest = db
    .prepare('SELECT * FROM payment_requests WHERE user_id = ? ORDER BY id DESC LIMIT 1')
    .get(req.user.id);
  res.json({ request: latest || null });
});

module.exports = router;
