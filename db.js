const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'testplatform.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ---------- SCHEMA ----------
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user', -- 'user' | 'admin'
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT,
  time_limit_seconds INTEGER NOT NULL DEFAULT 600, -- default 10 min
  pass_percentage INTEGER NOT NULL DEFAULT 70,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  image_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS options (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  is_correct INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS test_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  score INTEGER,
  total_questions INTEGER,
  passed INTEGER
);

CREATE TABLE IF NOT EXISTS test_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES test_sessions(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  option_id INTEGER REFERENCES options(id),
  is_correct INTEGER NOT NULL DEFAULT 0
);
`);

// ---------- SEED DATA (only if empty) ----------
const categoryCount = db.prepare('SELECT COUNT(*) AS c FROM categories').get().c;

if (categoryCount === 0) {
  const insertCategory = db.prepare(
    `INSERT INTO categories (name, description, time_limit_seconds, pass_percentage) VALUES (?, ?, ?, ?)`
  );
  const insertQuestion = db.prepare(
    `INSERT INTO questions (category_id, text) VALUES (?, ?)`
  );
  const insertOption = db.prepare(
    `INSERT INTO options (question_id, text, is_correct) VALUES (?, ?, ?)`
  );

  const seed = [
    {
      name: 'Yo\'l harakati qoidalari (YHXB)',
      description: 'Haydovchilik guvohnomasi olish uchun yo\'l harakati qoidalari bo\'yicha testlar',
      time_limit_seconds: 600,
      pass_percentage: 80,
      questions: [
        {
          text: 'Svetofordagi sariq chiroq nimani anglatadi?',
          options: [
            ['Harakatlanish mumkin', 0],
            ['To\'xtashga tayyorlaning', 1],
            ['Tezlikni oshiring', 0],
            ['Faqat chapga burilish mumkin', 0],
          ],
        },
        {
          text: 'Piyodalar o\'tish joyida piyoda ko\'ringanda haydovchi nima qilishi kerak?',
          options: [
            ['Signal berib o\'tib ketadi', 0],
            ['To\'xtab, piyodaga yo\'l beradi', 1],
            ['Tezlikni oshiradi', 0],
            ['E\'tibor bermaydi', 0],
          ],
        },
        {
          text: 'Aholi punktida ruxsat etilgan maksimal tezlik qancha?',
          options: [
            ['40 km/soat', 0],
            ['60 km/soat', 1],
            ['90 km/soat', 0],
            ['100 km/soat', 0],
          ],
        },
      ],
    },
    {
      name: 'Umumiy bilimlar',
      description: 'Turli mavzulardagi umumiy savollar',
      time_limit_seconds: 300,
      pass_percentage: 60,
      questions: [
        {
          text: 'O\'zbekiston poytaxti qaysi shahar?',
          options: [
            ['Samarqand', 0],
            ['Buxoro', 0],
            ['Toshkent', 1],
            ['Andijon', 0],
          ],
        },
        {
          text: 'Quyoshga eng yaqin sayyora qaysi?',
          options: [
            ['Yer', 0],
            ['Merkuriy', 1],
            ['Mars', 0],
            ['Venera', 0],
          ],
        },
      ],
    },
  ];

  const insertAll = db.transaction((cats) => {
    for (const cat of cats) {
      const catInfo = insertCategory.run(cat.name, cat.description, cat.time_limit_seconds, cat.pass_percentage);
      const categoryId = catInfo.lastInsertRowid;
      for (const q of cat.questions) {
        const qInfo = insertQuestion.run(categoryId, q.text);
        const questionId = qInfo.lastInsertRowid;
        for (const [text, isCorrect] of q.options) {
          insertOption.run(questionId, text, isCorrect);
        }
      }
    }
  });

  insertAll(seed);
  console.log('Seed data inserted.');
}

// ---------- TELEGRAM MIGRATIONS ----------
try {
  db.exec(`ALTER TABLE users ADD COLUMN telegram_id TEXT DEFAULT NULL`);
} catch (e) {
  // Column already exists
}
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_id ON users(telegram_id)`);
} catch (e) {
  // Index already exists or error
}
try {
  db.exec(`ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'regular'`);
} catch (e) {
  // Column already exists
}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
  db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('price_pro', '30,000 UZS/oy')`).run();
  db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('price_vip', '75,000 UZS/oy')`).run();
} catch (e) {
  console.error("Error running settings migrations:", e);
}

// ---------- NEW MIGRATIONS FOR PHASE 2 ----------
try {
  db.exec(`ALTER TABLE users ADD COLUMN gender TEXT DEFAULT NULL`);
} catch (e) {}
try {
  db.exec(`ALTER TABLE users ADD COLUMN age INTEGER DEFAULT NULL`);
} catch (e) {}
try {
  db.exec(`ALTER TABLE users ADD COLUMN phone_number TEXT DEFAULT NULL`);
} catch (e) {}

try {
  db.exec(`ALTER TABLE categories ADD COLUMN required_tier TEXT NOT NULL DEFAULT 'regular'`);
} catch (e) {}

try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tariff TEXT NOT NULL,
      amount TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT
    )
  `);
} catch (e) {
  console.error("Error creating payment_requests table:", e);
}

try {
  db.exec(`ALTER TABLE payment_requests ADD COLUMN receipt_url TEXT DEFAULT NULL`);
} catch (e) {}

try {
  db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('payment_card_number', '8600 0000 0000 0000')`).run();
  db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('payment_card_owner', 'F.I.O. kiritilmagan')`).run();
} catch (e) {
  console.error("Error setting default payment card info:", e);
}

try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_state (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
} catch (e) {
  console.error("Error creating bot_state table:", e);
}

module.exports = db;
