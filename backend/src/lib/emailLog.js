const db = require('../db');

// Records every client-facing email this app actually sends — the Email
// Center's "Sent log" (routes/emailCenter.js) reads this table. Distinct
// from lib/activity.js's activity_log: that's a general "who did what"
// audit trail and doesn't capture recipient/subject, and it already logs a
// separate "sent"/"sent reminder for" entry per action — this is additive,
// not a replacement. Called after a successful sendMail() only, from each
// manual send route (routes/quotes.js, routes/invoices.js) and from the
// automated overdue-reminder job (lib/scheduler.js), so a failed send is
// never recorded as sent.
function logEmail({ type, to, subject, sentByName = '', entityType = null, entityId = null, entityLabel = '' }) {
  db.prepare(
    `INSERT INTO email_log (type, to_email, subject, sent_by_name, entity_type, entity_id, entity_label)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(type, to, subject, sentByName, entityType, entityId, entityLabel);
  tagSentCopy({ type, to, subject, sentByName, entityType, entityId });
}

// lib/sentRecorder.js saved the message just sent (kind 'auto'); now that the
// caller has told us what it was and who sent it, name it properly and tie it to
// its document. Best-effort: matched on subject + first recipient, newest first.
// Inbox mail (inbox_*) is recorded by lib/outbox.js, so nothing matches here.
function tagSentCopy({ type, to, subject, sentByName, entityType, entityId }) {
  try {
    const first = String(to || '').split(',')[0].trim();
    if (!first) return;
    const row = db
      .prepare("SELECT id FROM sent_emails WHERE kind = 'auto' AND subject = ? AND to_emails LIKE ? ORDER BY id DESC LIMIT 1")
      .get(subject, `${first}%`);
    if (!row) return;
    db.prepare('UPDATE sent_emails SET kind = ?, sent_by_name = ?, client_id = COALESCE(client_id, ?) WHERE id = ?').run(
      type,
      sentByName || 'Automated',
      entityType === 'client' ? entityId : null,
      row.id,
    );
    if (['invoice', 'quote', 'shop_order', 'client'].includes(entityType) && entityId) {
      db.prepare("INSERT OR IGNORE INTO email_links (direction, email_id, entity_type, entity_id, method) VALUES ('out', ?, ?, ?, 'app')").run(
        row.id,
        entityType,
        entityId,
      );
    }
  } catch (err) {
    console.error('could not tag sent copy:', err.message);
  }
}

module.exports = { logEmail };
