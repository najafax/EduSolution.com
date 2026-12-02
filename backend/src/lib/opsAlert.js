// Fire-and-forget operator alert via the Telegram bot already used for ops
// monitoring (same TELEGRAM_BOT_TOKEN / TELEGRAM_ALLOWED_USER_IDS env vars).
// Never throws and never blocks the caller. Each `key` is throttled to one
// alert per hour so a failing mail run doesn't flood the chat. No-op when
// Telegram isn't configured. Messages must never contain secrets.
const THROTTLE_MS = 60 * 60 * 1000;
const lastSent = new Map();

function sendOpsAlert(text, key = 'default') {
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const ids = (process.env.TELEGRAM_ALLOWED_USER_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!token || ids.length === 0) return;
    const now = Date.now();
    if (now - (lastSent.get(key) || 0) < THROTTLE_MS) return;
    lastSent.set(key, now);
    for (const chat_id of ids) {
      fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, text: String(text).slice(0, 3500) }),
      }).catch(() => {});
    }
  } catch {
    // alerting must never break the caller
  }
}

// For notices that are wanted every time (a new email arrived), not alarms. No
// per-key throttle, but a burst cap (30 per 10 minutes) so a flood of junk mail
// can't turn the chat into noise or hit Telegram's rate limits.
const BURST_WINDOW_MS = 10 * 60 * 1000;
const BURST_MAX = 30;
let burst = [];

function sendTelegramNotice(text) {
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const ids = (process.env.TELEGRAM_ALLOWED_USER_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!token || ids.length === 0) return false;
    const now = Date.now();
    burst = burst.filter((t) => now - t < BURST_WINDOW_MS);
    if (burst.length >= BURST_MAX) return false;
    burst.push(now);
    for (const chat_id of ids) {
      fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, text: String(text).slice(0, 3500), disable_web_page_preview: true }),
      }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = { sendOpsAlert, sendTelegramNotice };
