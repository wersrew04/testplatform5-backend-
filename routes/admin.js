const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { sendTelegramMessage, forwardTelegramMessage } = require('../utils/telegram');
const { authRequired, adminRequired } = require('../middleware/auth');
const upload = require('../middleware/upload');

const router = express.Router();

// All routes here require a logged-in admin
router.use(authRequired, adminRequired);

// ---------- DASHBOARD OVERVIEW ----------
router.get('/overview', (req, res) => {
  const totals = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM categories) AS total_categories,
         (SELECT COUNT(*) FROM questions) AS total_questions,
         (SELECT COUNT(*) FROM users) AS total_users,
         (SELECT COUNT(*) FROM users WHERE telegram_id IS NOT NULL) AS total_telegram_users,
         (SELECT COUNT(*) FROM users WHERE status = 'pro') AS total_pro_users,
         (SELECT COUNT(*) FROM users WHERE status = 'vip') AS total_vip_users,
         (SELECT COUNT(*) FROM payment_requests WHERE status = 'pending') AS total_pending_payments,
         (SELECT COUNT(*) FROM test_sessions WHERE finished_at IS NOT NULL) AS total_attempts,
         (SELECT COUNT(*) FROM test_sessions WHERE finished_at IS NOT NULL AND passed = 1) AS total_passed
      `
    )
    .get();

  const recentAttempts = db
    .prepare(
      `SELECT u.full_name, c.name AS category_name, s.score, s.total_questions, s.passed, s.finished_at
       FROM test_sessions s
       JOIN users u ON u.id = s.user_id
       JOIN categories c ON c.id = s.category_id
       WHERE s.finished_at IS NOT NULL
       ORDER BY s.finished_at DESC
       LIMIT 8`
    )
    .all();

  res.json({ ...totals, recent_attempts: recentAttempts });
});

// ---------- CATEGORIES ----------

// List all categories (admin view, with question counts)
router.get('/categories', (req, res) => {
  const categories = db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM questions q WHERE q.category_id = c.id) AS question_count
       FROM categories c ORDER BY c.id DESC`
    )
    .all();
  res.json(categories);
});

// Create category
router.post('/categories', (req, res) => {
  const { name, description, time_limit_seconds, pass_percentage, required_tier } = req.body;
  if (!name) return res.status(400).json({ error: 'Nomi kerak' });
  if (required_tier && !['regular', 'pro', 'vip'].includes(required_tier)) {
    return res.status(400).json({ error: "Talab qilinadigan tarif noto'g'ri" });
  }

  const info = db
    .prepare(
      'INSERT INTO categories (name, description, time_limit_seconds, pass_percentage, required_tier) VALUES (?, ?, ?, ?, ?)'
    )
    .run(name, description || '', time_limit_seconds || 600, pass_percentage || 70, required_tier || 'regular');
  res.status(201).json({ id: info.lastInsertRowid });
});

// Update category
router.put('/categories/:id', (req, res) => {
  const { name, description, time_limit_seconds, pass_percentage, required_tier } = req.body;
  const existing = db.prepare('SELECT * FROM categories WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Kategoriya topilmadi' });
  if (required_tier && !['regular', 'pro', 'vip'].includes(required_tier)) {
    return res.status(400).json({ error: "Talab qilinadigan tarif noto'g'ri" });
  }

  db.prepare(
    `UPDATE categories SET name = ?, description = ?, time_limit_seconds = ?, pass_percentage = ?, required_tier = ? WHERE id = ?`
  ).run(
    name ?? existing.name,
    description ?? existing.description,
    time_limit_seconds ?? existing.time_limit_seconds,
    pass_percentage ?? existing.pass_percentage,
    required_tier ?? existing.required_tier,
    req.params.id
  );
  res.json({ ok: true });
});

// Delete category (cascades to its questions/options via FK)
router.delete('/categories/:id', (req, res) => {
  const info = db.prepare('DELETE FROM categories WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Kategoriya topilmadi' });
  res.json({ ok: true });
});

// ---------- QUESTIONS ----------

// List questions for a category, including correct answers (admin only)
router.get('/categories/:categoryId/questions', (req, res) => {
  const questions = db
    .prepare('SELECT * FROM questions WHERE category_id = ? ORDER BY id DESC')
    .all(req.params.categoryId);

  const questionIds = questions.map((q) => q.id);
  let options = [];
  if (questionIds.length) {
    const placeholders = questionIds.map(() => '?').join(',');
    options = db
      .prepare(`SELECT * FROM options WHERE question_id IN (${placeholders})`)
      .all(...questionIds);
  }

  res.json(
    questions.map((q) => ({
      ...q,
      options: options.filter((o) => o.question_id === q.id),
    }))
  );
});

// Upload an image for a question (returns a URL to use as image_url)
router.post('/upload-image', upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Rasm fayli kerak' });
  res.status(201).json({ url: `/uploads/${req.file.filename}` });
});

// Create question with options
router.post('/categories/:categoryId/questions', (req, res) => {
  const { text, image_url, options } = req.body;
  if (!text || !Array.isArray(options) || options.length < 2) {
    return res.status(400).json({ error: "Savol matni va kamida 2 ta variant kerak" });
  }
  if (!options.some((o) => o.is_correct)) {
    return res.status(400).json({ error: "Kamida bitta to'g'ri javob belgilang" });
  }

  const qInfo = db
    .prepare('INSERT INTO questions (category_id, text, image_url) VALUES (?, ?, ?)')
    .run(req.params.categoryId, text, image_url || null);
  const questionId = qInfo.lastInsertRowid;

  const insertOption = db.prepare('INSERT INTO options (question_id, text, is_correct) VALUES (?, ?, ?)');
  const insertAll = db.transaction((opts) => {
    for (const o of opts) insertOption.run(questionId, o.text, o.is_correct ? 1 : 0);
  });
  insertAll(options);

  res.status(201).json({ id: questionId });
});

// Update question (replaces text/image and all options)
router.put('/questions/:id', (req, res) => {
  const { text, image_url, options } = req.body;
  const existing = db.prepare('SELECT * FROM questions WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Savol topilmadi' });

  if (!options.some((o) => o.is_correct)) {
    return res.status(400).json({ error: "Kamida bitta to'g'ri javob belgilang" });
  }

  const update = db.transaction(() => {
    db.prepare('UPDATE questions SET text = ?, image_url = ? WHERE id = ?').run(
      text ?? existing.text,
      image_url !== undefined ? image_url : existing.image_url,
      req.params.id
    );
    db.prepare('DELETE FROM options WHERE question_id = ?').run(req.params.id);
    const insertOption = db.prepare('INSERT INTO options (question_id, text, is_correct) VALUES (?, ?, ?)');
    for (const o of options) insertOption.run(req.params.id, o.text, o.is_correct ? 1 : 0);
  });
  update();

  res.json({ ok: true });
});

// Delete question
router.delete('/questions/:id', (req, res) => {
  const info = db.prepare('DELETE FROM questions WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Savol topilmadi' });
  res.json({ ok: true });
});

// ---------- SETTINGS (ADMIN) ----------
router.post('/settings', (req, res) => {
  const { settings } = req.body;
  if (!settings || typeof settings !== 'object') {
    return res.status(400).json({ error: 'Mavjud sozlamalar noto\'g\'ri formatda' });
  }

  try {
    const updateSetting = db.prepare(`
      INSERT INTO settings (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    const transaction = db.transaction((sets) => {
      for (const [k, v] of Object.entries(sets)) {
        updateSetting.run(k, String(v));
      }
    });
    transaction(settings);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- FORWARD MESSAGE (admin forwards any Telegram message to the bot, then broadcasts it as-is) ----------

// Returns the message the admin most recently forwarded to the bot (captured by bot.py), if any
router.get('/forward/pending', (req, res) => {
  const rows = db.prepare('SELECT key, value FROM bot_state WHERE key LIKE ?').all('pending_forward_%');
  const state = {};
  rows.forEach((r) => { state[r.key] = r.value; });

  if (!state.pending_forward_message_id) {
    return res.json({ pending: null });
  }

  res.json({
    pending: {
      chat_id: state.pending_forward_chat_id,
      message_id: state.pending_forward_message_id,
      from_name: state.pending_forward_from_name || "Noma'lum",
      captured_at: state.pending_forward_captured_at,
      preview: state.pending_forward_preview || '',
    },
  });
});

// Cancels the currently captured forward without sending it
router.delete('/forward/pending', (req, res) => {
  db.prepare("DELETE FROM bot_state WHERE key LIKE 'pending_forward_%'").run();
  res.json({ ok: true });
});

// Forwards the captured message to every user who has linked their Telegram account
router.post('/forward/send', async (req, res) => {
  const rows = db.prepare('SELECT key, value FROM bot_state WHERE key LIKE ?').all('pending_forward_%');
  const state = {};
  rows.forEach((r) => { state[r.key] = r.value; });

  if (!state.pending_forward_message_id) {
    return res.status(400).json({ error: "Forward qilinadigan xabar topilmadi. Avval botga xabarni forward qiling." });
  }

  const token = process.env.BOT_TOKEN;
  if (!token) {
    return res.status(400).json({ error: 'Telegram Bot Token sozlanmagan' });
  }

  const users = db.prepare('SELECT telegram_id FROM users WHERE telegram_id IS NOT NULL').all();
  let sent = 0;
  let failed = 0;

  for (const u of users) {
    const ok = await forwardTelegramMessage(u.telegram_id, state.pending_forward_chat_id, Number(state.pending_forward_message_id));
    if (ok) sent++; else failed++;
    await new Promise((resolve) => setTimeout(resolve, 40)); // gentle pacing to stay under Telegram's rate limits
  }

  db.prepare("DELETE FROM bot_state WHERE key LIKE 'pending_forward_%'").run();

  res.json({ ok: true, sent_count: sent, failed_count: failed, total: users.length });
});

// ---------- TELEGRAM BROADCAST ----------
router.post('/broadcast', async (req, res) => {
  const { message } = req.body;
  if (!message) {
    return res.status(400).json({ error: 'Xabar matni kiritilmagan' });
  }

  const token = process.env.BOT_TOKEN;
  if (!token) {
    return res.status(400).json({ error: 'Telegram Bot Token sozlanmagan' });
  }

  try {
    const users = db.prepare('SELECT telegram_id FROM users WHERE telegram_id IS NOT NULL').all();
    if (users.length === 0) {
      return res.json({ ok: true, sent_count: 0, failed_count: 0, message: 'Telegram foydalanuvchilari topilmadi' });
    }

    const https = require('https');

    const sendMessageToUser = (tgId, text) => {
      return new Promise((resolve) => {
        const payload = JSON.stringify({
          chat_id: tgId,
          text: text,
          parse_mode: 'Markdown'
        });

        const req = https.request(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          }
        }, (res) => {
          let resData = '';
          res.on('data', chunk => resData += chunk);
          res.on('end', () => {
            resolve(res.statusCode === 200);
          });
        });

        req.on('error', () => resolve(false));
        req.write(payload);
        req.end();
      });
    };

    let sent = 0;
    let failed = 0;

    for (const u of users) {
      const ok = await sendMessageToUser(u.telegram_id, message);
      if (ok) sent++;
      else failed++;
    }

    res.json({ ok: true, sent_count: sent, failed_count: failed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- USERS ----------

// Export all users as CSV (for spreadsheets/backup)
router.get('/users/export/csv', (req, res) => {
  const users = db
    .prepare(
      `SELECT id, full_name, email, phone_number, age, gender, role, status, telegram_id, created_at
       FROM users ORDER BY id`
    )
    .all();

  const header = ['ID', "F.I.O.", 'Email', 'Telefon', 'Yosh', 'Jins', 'Rol', 'Tarif', 'Telegram ID', "Ro'yxatdan o'tgan sana"];
  const escapeCsv = (val) => {
    const str = val === null || val === undefined ? '' : String(val);
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const rows = users.map((u) =>
    [u.id, u.full_name, u.email, u.phone_number, u.age, u.gender, u.role, u.status, u.telegram_id, u.created_at]
      .map(escapeCsv)
      .join(',')
  );
  const csv = [header.join(','), ...rows].join('\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="foydalanuvchilar.csv"');
  res.send('\uFEFF' + csv); // BOM so Excel opens UTF-8 (Cyrillic/diacritics) correctly
});

// List/search users (search by id, name, email, or phone number)
router.get('/users', (req, res) => {
  const q = (req.query.q || '').trim();
  let rows;
  if (q) {
    const like = `%${q}%`;
    rows = db
      .prepare(
        `SELECT id, full_name, email, role, status, telegram_id, age, gender, phone_number, created_at
         FROM users
         WHERE CAST(id AS TEXT) = ? OR full_name LIKE ? OR email LIKE ? OR phone_number LIKE ?
         ORDER BY id DESC`
      )
      .all(q, like, like, like);
  } else {
    rows = db
      .prepare(
        `SELECT id, full_name, email, role, status, telegram_id, age, gender, phone_number, created_at
         FROM users ORDER BY id DESC`
      )
      .all();
  }
  res.json(rows);
});

// Get a single user's full profile + their test stats + payment history
router.get('/users/:id', (req, res) => {
  const user = db
    .prepare(
      `SELECT id, full_name, email, role, status, telegram_id, age, gender, phone_number, created_at
       FROM users WHERE id = ?`
    )
    .get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });

  const overview = db
    .prepare(
      `SELECT
         COUNT(*) AS total_tests,
         SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS total_passed,
         ROUND(AVG(CASE WHEN total_questions > 0 THEN (score * 100.0 / total_questions) END)) AS avg_percentage
       FROM test_sessions
       WHERE user_id = ? AND finished_at IS NOT NULL`
    )
    .get(req.params.id);

  const payments = db
    .prepare('SELECT * FROM payment_requests WHERE user_id = ? ORDER BY id DESC')
    .all(req.params.id);

  res.json({
    ...user,
    stats: {
      total_tests: overview.total_tests || 0,
      total_passed: overview.total_passed || 0,
      avg_percentage: overview.avg_percentage || 0,
    },
    payments,
  });
});

// Update a user's profile, role, or status (this is how an admin manually unlocks Pro/VIP)
router.put('/users/:id', (req, res) => {
  const targetId = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
  if (!existing) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });

  const { full_name, email, age, gender, phone_number, role, status } = req.body;

  if (role !== undefined && role !== existing.role && targetId === req.user.id) {
    return res.status(400).json({ error: "O'zingizning rolingizni bu yerdan o'zgartira olmaysiz" });
  }
  if (role !== undefined && !['user', 'admin'].includes(role)) {
    return res.status(400).json({ error: "Rol noto'g'ri qiymatda" });
  }
  if (status !== undefined && !['regular', 'pro', 'vip'].includes(status)) {
    return res.status(400).json({ error: "Status noto'g'ri qiymatda" });
  }
  if (age !== undefined && age !== null && age !== '' && (!Number.isInteger(Number(age)) || age < 5 || age > 120)) {
    return res.status(400).json({ error: "Yosh noto'g'ri qiymatda" });
  }
  if (gender !== undefined && gender !== null && gender !== '' && !['male', 'female'].includes(gender)) {
    return res.status(400).json({ error: "Jins noto'g'ri qiymatda" });
  }
  if (email !== undefined && email !== existing.email) {
    const emailTaken = db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, targetId);
    if (emailTaken) return res.status(409).json({ error: 'Bu email boshqa foydalanuvchida mavjud' });
  }

  db.prepare(
    `UPDATE users SET
       full_name = ?, email = ?, age = ?, gender = ?, phone_number = ?, role = ?, status = ?
     WHERE id = ?`
  ).run(
    full_name ?? existing.full_name,
    email ?? existing.email,
    age === undefined ? existing.age : (age === '' ? null : Number(age)),
    gender === undefined ? existing.gender : (gender === '' ? null : gender),
    phone_number === undefined ? existing.phone_number : (phone_number === '' ? null : phone_number),
    role ?? existing.role,
    status ?? existing.status,
    targetId
  );

  const updated = db
    .prepare(
      `SELECT id, full_name, email, role, status, telegram_id, age, gender, phone_number, created_at
       FROM users WHERE id = ?`
    )
    .get(targetId);
  res.json({ ok: true, user: updated });
});

// Admin resets a user's password directly (useful when a user is locked out)
router.post('/users/:id/reset-password', (req, res) => {
  const { new_password } = req.body;
  if (!new_password || new_password.length < 6) {
    return res.status(400).json({ error: "Yangi parol kamida 6 ta belgidan iborat bo'lishi kerak" });
  }
  const existing = db.prepare('SELECT id FROM users WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });

  const hash = bcrypt.hashSync(new_password, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.params.id);
  res.json({ ok: true });
});

// Delete a user account
router.delete('/users/:id', (req, res) => {
  const targetId = Number(req.params.id);
  if (targetId === req.user.id) {
    return res.status(400).json({ error: "O'zingizni o'chira olmaysiz" });
  }
  const existing = db.prepare('SELECT role FROM users WHERE id = ?').get(targetId);
  if (!existing) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });

  if (existing.role === 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;
    if (adminCount <= 1) {
      return res.status(400).json({ error: "Yagona administratorni o'chirib bo'lmaydi" });
    }
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
  res.json({ ok: true });
});

// ---------- PAYMENT REQUESTS (Pro/VIP upgrade approvals) ----------

router.get('/payments', (req, res) => {
  const status = req.query.status;
  let rows;
  if (status && ['pending', 'approved', 'rejected'].includes(status)) {
    rows = db
      .prepare(
        `SELECT p.*, u.full_name, u.email
         FROM payment_requests p JOIN users u ON u.id = p.user_id
         WHERE p.status = ?
         ORDER BY p.id DESC`
      )
      .all(status);
  } else {
    rows = db
      .prepare(
        `SELECT p.*, u.full_name, u.email
         FROM payment_requests p JOIN users u ON u.id = p.user_id
         ORDER BY p.id DESC`
      )
      .all();
  }
  res.json(rows);
});

router.post('/payments/:id/approve', (req, res) => {
  const payment = db.prepare('SELECT * FROM payment_requests WHERE id = ?').get(req.params.id);
  if (!payment) return res.status(404).json({ error: "So'rov topilmadi" });
  if (payment.status !== 'pending') return res.status(400).json({ error: "Bu so'rov allaqachon ko'rib chiqilgan" });

  const approve = db.transaction(() => {
    db.prepare("UPDATE payment_requests SET status = 'approved', updated_at = datetime('now') WHERE id = ?").run(req.params.id);
    db.prepare('UPDATE users SET status = ? WHERE id = ?').run(payment.tariff, payment.user_id);
  });
  approve();

  const user = db.prepare('SELECT telegram_id FROM users WHERE id = ?').get(payment.user_id);
  if (user && user.telegram_id) {
    sendTelegramMessage(
      user.telegram_id,
      `🎉 Tabriklaymiz! Sizning <b>${payment.tariff.toUpperCase()}</b> tarifiga o'tish so'rovingiz tasdiqlandi. Endi barcha ${payment.tariff.toUpperCase()} imkoniyatlaridan foydalanishingiz mumkin!`
    );
  }

  res.json({ ok: true });
});

router.post('/payments/:id/reject', (req, res) => {
  const payment = db.prepare('SELECT * FROM payment_requests WHERE id = ?').get(req.params.id);
  if (!payment) return res.status(404).json({ error: "So'rov topilmadi" });
  if (payment.status !== 'pending') return res.status(400).json({ error: "Bu so'rov allaqachon ko'rib chiqilgan" });

  db.prepare("UPDATE payment_requests SET status = 'rejected', updated_at = datetime('now') WHERE id = ?").run(req.params.id);

  const user = db.prepare('SELECT telegram_id FROM users WHERE id = ?').get(payment.user_id);
  if (user && user.telegram_id) {
    sendTelegramMessage(
      user.telegram_id,
      `❌ Afsuski, sizning <b>${payment.tariff.toUpperCase()}</b> tarifiga o'tish so'rovingiz rad etildi. To'lov chekini tekshirib, qaytadan urinib ko'rishingiz mumkin.`
    );
  }

  res.json({ ok: true });
});

module.exports = router;
