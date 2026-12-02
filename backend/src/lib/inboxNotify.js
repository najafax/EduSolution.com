// Telegram heads-up when a new email lands in the Inbox. Uses the same bot and
// allow-list as the ops alerts (TELEGRAM_BOT_TOKEN / TELEGRAM_ALLOWED_USER_IDS).
// Best-effort and silent when Telegram isn't configured; never throws.
const db = require('../db');
const { sendTelegramNotice } = require('./opsAlert');

function notifyIncoming(id) {
  try {
    const m = db
      .prepare(
        `SELECT m.*, c.name AS client_name FROM inbound_emails m LEFT JOIN clients c ON c.id = m.client_id WHERE m.id = ?`,
      )
      .get(id);
    if (!m || m.trashed || m.spam) return;
    const who = m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email;
    const snippet = String(m.text_body || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);
    const origin = String(process.env.CLIENT_ORIGIN || '').replace(/\/+$/, '');
    const lines = [
      '📧 New email',
      `From: ${who}${m.client_name ? ` (${m.client_name})` : ''}`,
      `Subject: ${m.subject || '(no subject)'}`,
    ];
    if (snippet) lines.push('', snippet + (String(m.text_body || '').length > 220 ? '…' : ''));
    if (origin) lines.push('', `${origin}/inbox?open=in:${m.id}`);
    sendTelegramNotice(lines.join('\n'));
  } catch (err) {
    console.error('telegram inbox notice failed:', err.message);
  }
}

module.exports = { notifyIncoming };
