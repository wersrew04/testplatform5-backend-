// Small helper for sending Telegram notifications from the backend.
// Uses Node's built-in fetch (Node 18+) — no extra dependency needed.
// Every call is best-effort: it never throws and never blocks the caller,
// since a notification failure should never break the actual request.

async function sendTelegramMessage(chatId, text) {
  const token = process.env.BOT_TOKEN;
  if (!token || !chatId) return; // Notifications are optional — silently skip if not configured

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
      }),
    });
  } catch (err) {
    console.error('[Telegram] Xabar yuborishda xatolik:', err.message);
  }
}

// Forwards an existing Telegram message (identified by its origin chat + message id)
// to a target chat. Returns true/false so callers can tally sent/failed counts.
async function forwardTelegramMessage(toChatId, fromChatId, messageId) {
  const token = process.env.BOT_TOKEN;
  if (!token) return false;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/forwardMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: toChatId,
        from_chat_id: fromChatId,
        message_id: messageId,
      }),
    });
    const data = await res.json().catch(() => ({}));
    return !!data.ok;
  } catch (err) {
    console.error('[Telegram] Xabarni forward qilishda xatolik:', err.message);
    return false;
  }
}

function notifyAdmin(text) {
  return sendTelegramMessage(process.env.ADMIN_TELEGRAM_ID, text);
}

module.exports = { sendTelegramMessage, notifyAdmin, forwardTelegramMessage };
