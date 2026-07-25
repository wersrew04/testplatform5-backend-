import os
import sys
import json
import time
import html
import sqlite3
import urllib.request
import urllib.parse

# Load environment variables
TOKEN = os.environ.get("BOT_TOKEN")
WEBAPP_URL = os.environ.get("WEBAPP_URL", "http://localhost:4000")
ADMIN_ID = os.environ.get("ADMIN_TELEGRAM_ID")
DB_PATH = os.path.join(os.path.dirname(__file__), "testplatform.db")

if not TOKEN:
    print("WARNING: Telegram BOT_TOKEN is not defined in environment variables. Python bot exiting.")
    sys.exit(0)

print(f"Python Telegram Bot initialization started... DB_PATH={DB_PATH}")

TIER_LABELS = {"regular": "🆓 Oddiy", "pro": "⭐ PRO", "vip": "💎 VIP"}
MEDALS = ["🥇", "🥈", "🥉"]


def esc(text):
    """Escapes user-supplied text for Telegram's HTML parse mode.
    Without this, a name or email containing '<', '>' or '&' would break
    message formatting and Telegram would silently reject the send."""
    return html.escape(str(text), quote=False)


# ---------- DATABASE HELPERS ----------

def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def ensure_bot_state_table():
    conn = get_db()
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS bot_state (key TEXT PRIMARY KEY, value TEXT)")
        conn.commit()
    finally:
        conn.close()


def set_bot_state(pairs):
    conn = get_db()
    try:
        for key, value in pairs.items():
            conn.execute(
                "INSERT INTO bot_state (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
        conn.commit()
    finally:
        conn.close()


def find_user_by_telegram_id(telegram_id):
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT id, full_name, email, status, created_at FROM users WHERE telegram_id = ?",
            (str(telegram_id),),
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def get_user_stats(user_id):
    conn = get_db()
    try:
        row = conn.execute(
            """
            SELECT
              COUNT(*) AS total_tests,
              SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS total_passed,
              ROUND(AVG(CASE WHEN total_questions > 0 THEN (score * 100.0 / total_questions) END)) AS avg_percentage
            FROM test_sessions
            WHERE user_id = ? AND finished_at IS NOT NULL
            """,
            (user_id,),
        ).fetchone()
        return dict(row)
    finally:
        conn.close()


def get_leaderboard(limit=5):
    conn = get_db()
    try:
        rows = conn.execute(
            """
            SELECT u.full_name, u.status,
                   COUNT(*) AS total_tests,
                   SUM(CASE WHEN s.passed = 1 THEN 1 ELSE 0 END) AS total_passed,
                   ROUND(AVG(CASE WHEN s.total_questions > 0 THEN (s.score * 100.0 / s.total_questions) END)) AS avg_percentage
            FROM test_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.finished_at IS NOT NULL
            GROUP BY s.user_id
            HAVING total_tests >= 1
            ORDER BY avg_percentage DESC, total_passed DESC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def get_categories(limit=12):
    conn = get_db()
    try:
        rows = conn.execute(
            """
            SELECT c.name, c.required_tier, c.pass_percentage, c.time_limit_seconds,
                   (SELECT COUNT(*) FROM questions q WHERE q.category_id = c.id) AS question_count
            FROM categories c
            ORDER BY c.id
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


# ---------- TELEGRAM API HELPERS ----------

def _call_telegram(method, payload):
    url = f"https://api.telegram.org/bot{TOKEN}/{method}"
    data = json.dumps(payload).encode('utf-8')
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as res:
            res_body = res.read().decode('utf-8')
            res_json = json.loads(res_body)
            if not res_json.get("ok"):
                print(f"[Telegram] {method} failed: {res_body}")
            return res_json
    except Exception as e:
        print(f"[Telegram] Error calling {method}: {e}")
        return None


def send_message(chat_id, text, reply_markup=None):
    payload = {
        "chat_id": chat_id,
        "text": text,
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
    }
    if reply_markup:
        payload["reply_markup"] = reply_markup

    result = _call_telegram("sendMessage", payload)

    # Fallback: if HTML formatting somehow still fails (e.g. an unescaped edge
    # case), retry once as plain text rather than silently dropping the message.
    if result is None or not result.get("ok"):
        plain_payload = dict(payload)
        plain_payload.pop("parse_mode", None)
        _call_telegram("sendMessage", plain_payload)


def main_reply_keyboard():
    """Persistent menu shown under the message box — the primary navigation for the bot."""
    return {
        "keyboard": [
            [{"text": "📝 Testlar"}, {"text": "👤 Profilim"}],
            [{"text": "🏆 Reyting"}, {"text": "💎 Tariflar"}],
            [{"text": "ℹ️ Yordam"}],
        ],
        "resize_keyboard": True,
        "is_persistent": True,
    }


def webapp_keyboard(*buttons):
    """buttons: list of (label, path) tuples -> inline WebApp buttons, two per row."""
    rows = []
    row = []
    for label, path in buttons:
        row.append({"text": label, "web_app": {"url": f"{WEBAPP_URL}/{path}"}})
        if len(row) == 2:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    return {"inline_keyboard": rows}


# ---------- MESSAGE BUILDERS ----------

def build_start_message(first_name, linked_user):
    if linked_user:
        tier = TIER_LABELS.get(linked_user["status"], "🆓 Oddiy")
        return (
            f"👋 <b>Xush kelibsiz, {esc(linked_user['full_name'])}!</b>\n\n"
            f"Hisobingiz ulangan ✅  •  Tarif: <b>{tier}</b>\n\n"
            f"Quyidagi menyudan foydalaning yoki to'g'ridan-to'g'ri veb-ilovani oching 👇"
        )
    return (
        f"✦ <b>Assalomu alaykum, {esc(first_name)}!</b>\n\n"
        f"<b>TestPlatform</b> — bilimingizni sinab ko'rish uchun onlayn test tizimi botiga xush kelibsiz! 🎓\n\n"
        f"Bu yerda siz:\n"
        f"📝  Turli mavzularda testlar yechasiz\n"
        f"📊  Natijalaringiz tarixini kuzatasiz\n"
        f"🏆  Boshqa foydalanuvchilar bilan reytingda bellashasiz\n"
        f"⭐  PRO/VIP tariflar orqali qo'shimcha imkoniyatlar olasiz\n\n"
        f"Boshlash uchun <b>tizimga kiring</b> yoki <b>ro'yxatdan o'ting</b> 👇"
    )


def build_profile_message(user):
    stats = get_user_stats(user["id"])
    tier = TIER_LABELS.get(user["status"], "🆓 Oddiy")
    total_tests = stats["total_tests"] or 0
    total_passed = stats["total_passed"] or 0
    avg = stats["avg_percentage"] or 0
    joined = user["created_at"].split(" ")[0] if user.get("created_at") else "—"

    return (
        f"👤 <b>{esc(user['full_name'])}</b>\n"
        f"📧 {esc(user['email'])}\n"
        f"🎖 Tarif: <b>{tier}</b>\n"
        f"📅 Ro'yxatdan o'tgan: {esc(joined)}\n\n"
        f"📊 <b>Statistika</b>\n"
        f"• Jami testlar: <b>{total_tests}</b>\n"
        f"• Muvaffaqiyatli o'tilgan: <b>{total_passed}</b>\n"
        f"• O'rtacha natija: <b>{avg}%</b>\n"
    )


def build_leaderboard_message():
    rows = get_leaderboard(5)
    if not rows:
        return "🏆 <b>Reyting</b>\n\nHozircha hech kim test topshirmagan. Birinchi bo'ling! 🚀"

    lines = ["🏆 <b>TOP-5 Reyting</b>\n"]
    for idx, r in enumerate(rows):
        rank = MEDALS[idx] if idx < 3 else f"{idx + 1}."
        tier_icon = "💎" if r["status"] == "vip" else ("⭐" if r["status"] == "pro" else "")
        lines.append(
            f"{rank} <b>{esc(r['full_name'])}</b> {tier_icon}\n"
            f"     {r['total_passed']}/{r['total_tests']} test • o'rtacha {r['avg_percentage']}%"
        )
    return "\n".join(lines)


def build_categories_message():
    cats = get_categories()
    if not cats:
        return "📝 <b>Testlar</b>\n\nHozircha kategoriya qo'shilmagan."

    lines = ["📝 <b>Mavjud test kategoriyalari</b>\n"]
    for c in cats:
        tier_icon = "💎 " if c["required_tier"] == "vip" else ("⭐ " if c["required_tier"] == "pro" else "")
        minutes = round((c["time_limit_seconds"] or 0) / 60)
        lines.append(f"• {tier_icon}<b>{esc(c['name'])}</b> — {c['question_count']} savol, {minutes} daqiqa")
    lines.append("\nTo'liq ro'yxatni ko'rish va testni boshlash uchun quyidagi tugmani bosing 👇")
    return "\n".join(lines)


HELP_MESSAGE = (
    "ℹ️ <b>Yordam</b>\n\n"
    "<b>📝 Testlar</b> — mavjud test kategoriyalarini ko'rish va veb-ilovada testni boshlash\n"
    "<b>👤 Profilim</b> — hisobingiz va statistikangizni ko'rish\n"
    "<b>🏆 Reyting</b> — eng yaxshi natijali foydalanuvchilar reytingi\n"
    "<b>💎 Tariflar</b> — PRO va VIP tariflar haqida ma'lumot\n\n"
    "Savol yoki muammo bo'lsa, administratorga murojaat qiling."
)


# ---------- UPDATE HANDLER ----------

def handle_update(update):
    if "message" not in update:
        return

    msg = update["message"]
    chat_id = msg["chat"]["id"]
    sender_id = msg["from"]["id"]
    first_name = msg["from"].get("first_name", "Foydalanuvchi")

    # ---- Admin forwarding a message to the bot: capture it for later broadcast ----
    is_forwarded = any(k in msg for k in ("forward_date", "forward_from", "forward_from_chat", "forward_sender_name"))
    if is_forwarded and ADMIN_ID and str(sender_id) == str(ADMIN_ID):
        from_name = (
            msg.get("forward_from", {}).get("first_name")
            or msg.get("forward_from_chat", {}).get("title")
            or msg.get("forward_sender_name")
            or "Noma'lum manba"
        )
        preview = (msg.get("text") or msg.get("caption") or "[media/fayl]")[:120]
        set_bot_state({
            "pending_forward_chat_id": str(chat_id),
            "pending_forward_message_id": str(msg["message_id"]),
            "pending_forward_from_name": from_name,
            "pending_forward_preview": preview,
            "pending_forward_captured_at": str(int(time.time())),
        })
        send_message(
            chat_id,
            "✅ Xabar qabul qilindi!\n\n"
            f"<i>\"{esc(preview)}\"</i>\n\n"
            "Endi admin panelning <b>\"📢 Xabar yuborish\"</b> bo'limidan bu xabarni "
            "barcha foydalanuvchilarga forward qilishingiz mumkin.",
        )
        return

    if "text" not in msg:
        return

    text = msg["text"].strip()
    telegram_id = sender_id
    linked_user = find_user_by_telegram_id(telegram_id)

    if text.startswith("/start"):
        reply_markup = webapp_keyboard(
            ("🔑 Tizimga kirish", "login.html"),
            ("📝 Ro'yxatdan o'tish", "register.html"),
        )
        send_message(chat_id, build_start_message(first_name, linked_user), reply_markup)
        # Show the persistent menu right after, so it's visible immediately
        send_message(chat_id, "Quyidagi menyu doim ochiq turadi 👇", main_reply_keyboard())
        return

    if text in ("📝 Testlar", "/testlar"):
        reply_markup = webapp_keyboard(("📝 Testlarni ochish", "index.html"))
        send_message(chat_id, build_categories_message(), reply_markup)
        return

    if text in ("👤 Profilim", "/profile"):
        if not linked_user:
            reply_markup = webapp_keyboard(
                ("🔑 Tizimga kirish", "login.html"),
                ("📝 Ro'yxatdan o'tish", "register.html"),
            )
            send_message(
                chat_id,
                "❗️ Hisobingiz hali Telegramga ulanmagan.\n\n"
                "Tizimga kiring yoki ro'yxatdan o'ting — Profil sahifasida hisobingiz avtomatik ulanadi.",
                reply_markup,
            )
            return
        reply_markup = webapp_keyboard(("👤 Profilni ochish", "profile.html"))
        send_message(chat_id, build_profile_message(linked_user), reply_markup)
        return

    if text in ("🏆 Reyting", "/reyting"):
        reply_markup = webapp_keyboard(("🏆 To'liq reytingni ko'rish", "leaderboard.html"))
        send_message(chat_id, build_leaderboard_message(), reply_markup)
        return

    if text in ("💎 Tariflar", "/tariflar"):
        conn = get_db()
        try:
            pro = conn.execute("SELECT value FROM settings WHERE key = 'price_pro'").fetchone()
            vip = conn.execute("SELECT value FROM settings WHERE key = 'price_vip'").fetchone()
        finally:
            conn.close()
        pro_price = esc(pro["value"]) if pro else "—"
        vip_price = esc(vip["value"]) if vip else "—"
        message = (
            "💎 <b>Tarif rejalari</b>\n\n"
            f"⭐ <b>PRO</b> — {pro_price}\n"
            "   Barcha test toifalariga kirish, reklamasiz interfeys\n\n"
            f"💎 <b>VIP</b> — {vip_price}\n"
            "   Barcha imkoniyatlar + eksklyuziv VIP testlar\n\n"
            "Tarifga o'tish uchun Profil sahifasidan so'rov yuboring."
        )
        reply_markup = webapp_keyboard(("💎 Tarifga o'tish", "profile.html"))
        send_message(chat_id, message, reply_markup)
        return

    if text in ("ℹ️ Yordam", "/help"):
        send_message(chat_id, HELP_MESSAGE, main_reply_keyboard())
        return

    # Unknown input — gently point back to the menu instead of staying silent
    send_message(
        chat_id,
        "🤔 Buni tushunmadim. Quyidagi menyudan foydalaning yoki /help buyrug'ini yuboring.",
        main_reply_keyboard(),
    )


def poll():
    ensure_bot_state_table()
    offset = 0
    while True:
        url = f"https://api.telegram.org/bot{TOKEN}/getUpdates?offset={offset}&timeout=20"
        try:
            req = urllib.request.Request(url)
            with urllib.request.urlopen(req, timeout=25) as res:
                if res.status == 200:
                    data = json.loads(res.read().decode('utf-8'))
                    if data.get("ok") and data.get("result"):
                        for update in data["result"]:
                            offset = update["update_id"] + 1
                            handle_update(update)
                else:
                    print(f"Telegram bot API returned status code {res.status}")
            time.sleep(1)
        except Exception as e:
            # Sleep longer on connection errors
            time.sleep(5)


if __name__ == "__main__":
    poll()
