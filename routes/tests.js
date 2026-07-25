const express = require('express');
const db = require('../db');
const { authRequired, adminRequired } = require('../middleware/auth');

const router = express.Router();

const TIER_RANK = { regular: 0, pro: 1, vip: 2 };

// ---------- PUBLIC: list categories ----------
router.get('/categories', (req, res) => {
  const categories = db
    .prepare(
      `SELECT c.id, c.name, c.description, c.time_limit_seconds, c.pass_percentage, c.required_tier,
              (SELECT COUNT(*) FROM questions q WHERE q.category_id = c.id) AS question_count
       FROM categories c ORDER BY c.id`
    )
    .all();
  res.json(categories);
});

// ---------- AUTH: start a new test session ----------
router.post('/sessions', authRequired, (req, res) => {
  const { category_id } = req.body;
  const category = db.prepare('SELECT * FROM categories WHERE id = ?').get(category_id);
  if (!category) return res.status(404).json({ error: 'Kategoriya topilmadi' });

  const requiredTier = category.required_tier || 'regular';
  const userTier = req.user.status || 'regular';
  if ((TIER_RANK[userTier] ?? 0) < (TIER_RANK[requiredTier] ?? 0)) {
    return res.status(403).json({
      error: `Bu kategoriya faqat ${requiredTier.toUpperCase()} tarifidagi foydalanuvchilar uchun ochiq. Tarifingizni profilingizdan yangilang.`,
      required_tier: requiredTier,
    });
  }

  const questions = db
    .prepare('SELECT id, text, image_url FROM questions WHERE category_id = ? ORDER BY RANDOM()')
    .all(category_id);

  if (questions.length === 0) {
    return res.status(400).json({ error: 'Bu kategoriyada savollar mavjud emas' });
  }

  const sessionInfo = db
    .prepare('INSERT INTO test_sessions (user_id, category_id, total_questions) VALUES (?, ?, ?)')
    .run(req.user.id, category_id, questions.length);

  const questionIds = questions.map((q) => q.id);
  const placeholders = questionIds.map(() => '?').join(',');
  const options = db
    .prepare(
      `SELECT id, question_id, text FROM options WHERE question_id IN (${placeholders}) ORDER BY RANDOM()`
    )
    .all(...questionIds);

  const questionsWithOptions = questions.map((q) => ({
    ...q,
    options: options.filter((o) => o.question_id === q.id).map((o) => ({ id: o.id, text: o.text })),
  }));

  res.status(201).json({
    session_id: sessionInfo.lastInsertRowid,
    category: {
      id: category.id,
      name: category.name,
      time_limit_seconds: category.time_limit_seconds,
      pass_percentage: category.pass_percentage,
    },
    questions: questionsWithOptions,
  });
});

// ---------- AUTH: check a single answer instantly (for live feedback) ----------
router.post('/questions/:id/check-answer', authRequired, (req, res) => {
  const { option_id } = req.body;
  const questionId = req.params.id;

  const question = db.prepare('SELECT id FROM questions WHERE id = ?').get(questionId);
  if (!question) return res.status(404).json({ error: 'Savol topilmadi' });

  const correctOption = db
    .prepare('SELECT id, text FROM options WHERE question_id = ? AND is_correct = 1')
    .get(questionId);

  let isCorrect = false;
  if (option_id) {
    const opt = db.prepare('SELECT is_correct FROM options WHERE id = ? AND question_id = ?').get(option_id, questionId);
    isCorrect = !!(opt && opt.is_correct);
  }

  res.json({ is_correct: isCorrect, correct_option: correctOption });
});

// ---------- AUTH: submit answers & finish session ----------
router.post('/sessions/:id/submit', authRequired, (req, res) => {
  const sessionId = req.params.id;
  const { answers } = req.body; // [{ question_id, option_id }]

  const session = db.prepare('SELECT * FROM test_sessions WHERE id = ? AND user_id = ?').get(sessionId, req.user.id);
  if (!session) return res.status(404).json({ error: 'Sessiya topilmadi' });
  if (session.finished_at) return res.status(400).json({ error: 'Bu sessiya allaqachon yakunlangan' });

  const insertAnswer = db.prepare(
    'INSERT INTO test_answers (session_id, question_id, option_id, is_correct) VALUES (?, ?, ?, ?)'
  );

  let correctCount = 0;
  const detailedResults = [];

  const saveAll = db.transaction((answersList) => {
    for (const a of answersList) {
      let isCorrect = 0;
      if (a.option_id) {
        const opt = db.prepare('SELECT is_correct FROM options WHERE id = ? AND question_id = ?').get(a.option_id, a.question_id);
        isCorrect = opt && opt.is_correct ? 1 : 0;
      }
      if (isCorrect) correctCount++;
      insertAnswer.run(sessionId, a.question_id, a.option_id || null, isCorrect);

      const correctOption = db
        .prepare('SELECT id, text FROM options WHERE question_id = ? AND is_correct = 1')
        .get(a.question_id);

      detailedResults.push({
        question_id: a.question_id,
        selected_option_id: a.option_id || null,
        is_correct: !!isCorrect,
        correct_option: correctOption,
      });
    }
  });

  saveAll(answers || []);

  const category = db.prepare('SELECT * FROM categories WHERE id = ?').get(session.category_id);
  const percentage = Math.round((correctCount / session.total_questions) * 100);
  const passed = percentage >= category.pass_percentage ? 1 : 0;

  db.prepare(
    `UPDATE test_sessions SET finished_at = datetime('now'), score = ?, passed = ? WHERE id = ?`
  ).run(correctCount, passed, sessionId);

  res.json({
    session_id: Number(sessionId),
    score: correctCount,
    total_questions: session.total_questions,
    percentage,
    passed: !!passed,
    pass_percentage: category.pass_percentage,
    results: detailedResults,
  });
});

// ---------- AUTH: get my test history ----------
router.get('/history', authRequired, (req, res) => {
  const history = db
    .prepare(
      `SELECT s.id, s.started_at, s.finished_at, s.score, s.total_questions, s.passed, c.name AS category_name
       FROM test_sessions s
       JOIN categories c ON c.id = s.category_id
       WHERE s.user_id = ? AND s.finished_at IS NOT NULL
       ORDER BY s.finished_at DESC`
    )
    .all(req.user.id);
  res.json(history);
});

// ---------- ADMIN: create category ----------
router.post('/categories', authRequired, adminRequired, (req, res) => {
  const { name, description, time_limit_seconds, pass_percentage } = req.body;
  if (!name) return res.status(400).json({ error: 'Nomi kerak' });
  const info = db
    .prepare(
      'INSERT INTO categories (name, description, time_limit_seconds, pass_percentage) VALUES (?, ?, ?, ?)'
    )
    .run(name, description || '', time_limit_seconds || 600, pass_percentage || 70);
  res.status(201).json({ id: info.lastInsertRowid });
});

// ---------- ADMIN: add question with options ----------
router.post('/categories/:categoryId/questions', authRequired, adminRequired, (req, res) => {
  const { categoryId } = req.params;
  const { text, options } = req.body; // options: [{text, is_correct}]

  if (!text || !Array.isArray(options) || options.length < 2) {
    return res.status(400).json({ error: 'Savol matni va kamida 2 ta variant kerak' });
  }
  if (!options.some((o) => o.is_correct)) {
    return res.status(400).json({ error: 'Kamida bitta to\'g\'ri javob belgilang' });
  }

  const qInfo = db.prepare('INSERT INTO questions (category_id, text) VALUES (?, ?)').run(categoryId, text);
  const questionId = qInfo.lastInsertRowid;

  const insertOption = db.prepare('INSERT INTO options (question_id, text, is_correct) VALUES (?, ?, ?)');
  const insertAll = db.transaction((opts) => {
    for (const o of opts) insertOption.run(questionId, o.text, o.is_correct ? 1 : 0);
  });
  insertAll(options);

  res.status(201).json({ id: questionId });
});

module.exports = router;
