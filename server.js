require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const authRoutes = require('./routes/auth');
const testRoutes = require('./routes/tests');
const adminRoutes = require('./routes/admin');
const statsRoutes = require('./routes/stats');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json());

app.use('/api/auth', authRoutes);
app.use('/api', testRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', statsRoutes);

// Serve uploaded question images (middleware/upload.js saves files to backend/uploads)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Serve frontend (static files) so the whole project can run from one server
app.use(express.static(path.join(__dirname, '..', 'frontend')));

app.get('/health', (req, res) => res.json({ status: 'ok' }));

// Centralized error handler (catches multer errors like "file too large", bad file type, etc.)
app.use((err, req, res, next) => {
  if (err) {
    console.error(err.message);
    return res.status(400).json({ error: err.message || 'Kutilmagan xatolik yuz berdi' });
  }
  next();
});

app.listen(PORT, () => {
  console.log(`Server http://localhost:${PORT} manzilida ishga tushdi`);
  
  // Spawn the Python Telegram Bot as a child process
  const botProcess = spawn('python3', [path.join(__dirname, 'bot.py')], {
    env: { ...process.env }
  });
  
  botProcess.stdout.on('data', (data) => {
    console.log(`[Python Bot] ${data.toString().trim()}`);
  });
  
  botProcess.stderr.on('data', (data) => {
    console.error(`[Python Bot Error] ${data.toString().trim()}`);
  });
});
