// Puts every email the app sends into the Inbox's Sent folder.
//
// lib/mailer.js calls recordAutoSent() after each successful send (registered at
// boot in index.js). Before this, only mail typed in the Inbox appeared in Sent
// (lib/outbox.js records those itself); the automatic mail — quotes, invoices,
// reminders, receipts, campaigns, reports, notices — was only listed, without its
// content, in the Email Center's log. kind starts as 'auto' and lib/emailLog.js
// upgrades it to the specific type (invoice_send, receipt_send, ...) and sender a
// moment later, since it already knows both.
const db = require('../db');
const { htmlToText } = require('./inbox');

const MAX_TEXT = 20000;
const MAX_FILE_BYTES = 3 * 1024 * 1024; // bigger attachments are noted, not stored

const addrList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((a) => String(a).trim()).filter(Boolean);

function recordAutoSent({ to, cc, bcc, subject, html, attachments, gmailId }) {
  const text = htmlToText(html).slice(0, MAX_TEXT);
  const files = (attachments || [])
    .map((a) => {
      const buf = Buffer.isBuffer(a.content) ? a.content : a.content != null ? Buffer.from(a.content) : null;
      return buf ? { filename: a.filename || 'attachment', contentType: a.contentType || guessType(a.filename), buffer: buf } : null;
    })
    .filter(Boolean);

  const id = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO sent_emails (kind, to_emails, cc_emails, bcc_emails, subject, text_body, sent_by_name, gmail_id)
         VALUES ('auto', ?, ?, ?, ?, ?, 'Automated', ?)`,
      )
      .run(addrList(to).join(', '), addrList(cc).join(', '), addrList(bcc).join(', '), String(subject || ''), text, gmailId || null);
    const stmt = db.prepare('INSERT INTO sent_email_files (sent_email_id, filename, content_type, size, data) VALUES (?, ?, ?, ?, ?)');
    for (const f of files) {
      if (f.buffer.length <= MAX_FILE_BYTES) stmt.run(info.lastInsertRowid, f.filename, f.contentType, f.buffer.length, f.buffer);
    }
    return Number(info.lastInsertRowid);
  })();

  try {
    require('./emailLinker').linkSent(id);
  } catch (err) {
    console.error('email link failed', err.message);
  }
  return id;
}

function guessType(name) {
  return /\.pdf$/i.test(name || '') ? 'application/pdf' : 'application/octet-stream';
}

module.exports = { recordAutoSent };
