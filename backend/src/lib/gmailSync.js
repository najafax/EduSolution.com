const { simpleParser } = require('mailparser');
const db = require('../db');
const mailer = require('./mailer');
const { matchClientId, htmlToText } = require('./inbox');
const { splitEmails } = require('./emails');
const linker = require('./emailLinker');

// Two-way view of the Gmail mailbox behind info@: Inbox and Sent mail are
// copied into the app (read-only — nothing is changed in Gmail), so mail
// written in Gmail or on a phone shows up here too, and the linking and reply
// tools work on it.
//
// Polling, not push: one mailbox every couple of minutes does not justify a
// Google Cloud Pub/Sub topic (Google itself recommends polling as the
// fallback). Needs the Gmail refresh token to include the gmail.readonly
// scope; without it the sync reports "reconnect Gmail" instead of failing.

const FIRST_SYNC_DAYS = 30;
const MARGIN_SECONDS = 15 * 60; // re-look a little before the last run; dedupe makes it free
const MAX_NEW_PER_RUN = 60;
const MAX_LIST_PAGES = 6;
const MAX_FILE_BYTES = 3 * 1024 * 1024;

let running = false;

const norm = (v) => String(v || '').trim().replace(/^<|>$/g, '').toLowerCase();
const addrList = (field) => (field && field.value ? field.value.map((a) => String(a.address || '').toLowerCase()).filter(Boolean) : []);
const sqlTime = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 19).replace('T', ' ') : null);

function ownAddresses() {
  return require('./outbox').ownAddresses();
}

async function gmailGet(path, retry = true) {
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    headers: { Authorization: `Bearer ${await mailer.gmailAccessToken()}` },
  });
  if (res.status === 401 && retry) {
    mailer.resetGmailToken();
    return gmailGet(path, false);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (data.error && data.error.message) || `Gmail returned ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    err.code = res.status === 403 && /scope|insufficient/i.test(message) ? 'GMAIL_SCOPE' : 'GMAIL_ERROR';
    throw err;
  }
  return data;
}

async function listIds(label, afterEpoch) {
  const ids = [];
  let pageToken = '';
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const q = new URLSearchParams({ labelIds: label, q: `after:${afterEpoch}`, maxResults: '100' });
    if (pageToken) q.set('pageToken', pageToken);
    const data = await gmailGet(`messages?${q}`);
    for (const m of data.messages || []) ids.push(m.id);
    pageToken = data.nextPageToken || '';
    if (!pageToken) break;
  }
  return ids;
}

async function fetchParsed(gmailId) {
  const msg = await gmailGet(`messages/${encodeURIComponent(gmailId)}?format=raw`);
  const parsed = await simpleParser(Buffer.from(msg.raw, 'base64url'));
  return { parsed, labels: msg.labelIds || [], internalDate: msg.internalDate ? new Date(Number(msg.internalDate)) : null };
}

// ---- inbound ---------------------------------------------------------------
function storeInbound(gmailId, { parsed, labels, internalDate }) {
  const key = `gmail:${gmailId}`;
  if (db.prepare('SELECT 1 FROM inbound_emails WHERE resend_email_id = ?').get(key)) return false;
  const messageId = norm(parsed.messageId);
  // The same mail can also arrive through Resend; keep one copy.
  if (messageId && db.prepare("SELECT 1 FROM inbound_emails WHERE lower(trim(message_id, '<> ')) = ?").get(messageId)) return false;

  const from = parsed.from && parsed.from.value && parsed.from.value[0] ? parsed.from.value[0] : {};
  const fromEmail = String(from.address || '').toLowerCase();
  if (fromEmail && ownAddresses().has(fromEmail)) return false; // our own mail is a Sent item

  const html = typeof parsed.html === 'string' ? parsed.html : '';
  const text = parsed.text || htmlToText(html);
  const attachments = (parsed.attachments || []).map((a, i) => ({
    id: String(i),
    filename: a.filename || `attachment-${i + 1}`,
    content_type: a.contentType || '',
    size: a.size || (a.content ? a.content.length : 0),
  }));
  const refs = Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : [];
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO inbound_emails
         (resend_email_id, source, from_email, from_name, to_emails, cc_emails, subject, text_body, html_body,
          message_id, references_hdr, attachments, client_id, body_loaded, is_read, received_at)
       VALUES (?, 'gmail', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, COALESCE(?, datetime('now')))`,
    )
    .run(
      key,
      fromEmail,
      String(from.name || ''),
      addrList(parsed.to).join(', '),
      addrList(parsed.cc).join(', '),
      String(parsed.subject || ''),
      text,
      html,
      parsed.messageId || '',
      refs.join(' '),
      JSON.stringify(attachments),
      matchClientId(fromEmail),
      labels.includes('UNREAD') ? 0 : 1,
      sqlTime(parsed.date) || sqlTime(internalDate),
    );
  if (!info.changes) return false;
  linker.linkInbound(Number(info.lastInsertRowid));
  return true;
}

// ---- sent ------------------------------------------------------------------
function storeSent(gmailId, { parsed, internalDate }) {
  if (db.prepare('SELECT 1 FROM sent_emails WHERE gmail_id = ?').get(gmailId)) return false;
  const to = addrList(parsed.to);
  const cc = addrList(parsed.cc);
  const bcc = addrList(parsed.bcc);
  const when = sqlTime(parsed.date) || sqlTime(internalDate);
  const subject = String(parsed.subject || '');

  // Sent by the app before this id was recorded: same subject and recipient
  // within a few minutes is the same message.
  if (to[0] && when) {
    const dup = db
      .prepare(
        `SELECT id FROM sent_emails
          WHERE gmail_id IS NULL AND source = 'app' AND subject = ?
            AND lower(to_emails) LIKE ? AND abs(strftime('%s', created_at) - strftime('%s', ?)) < 600 LIMIT 1`,
      )
      .get(subject, `%${to[0]}%`, when);
    if (dup) {
      db.prepare('UPDATE sent_emails SET gmail_id = ?, message_id = ? WHERE id = ?').run(gmailId, parsed.messageId || '', dup.id);
      return false;
    }
  }

  const text = parsed.text || htmlToText(typeof parsed.html === 'string' ? parsed.html : '');
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO sent_emails
         (kind, to_emails, cc_emails, bcc_emails, subject, text_body, client_id, sent_by_name, created_at, gmail_id, message_id, source)
       VALUES ('gmail', ?, ?, ?, ?, ?, ?, 'Gmail', COALESCE(?, datetime('now')), ?, ?, 'gmail')`,
    )
    .run(to.join(', '), cc.join(', '), bcc.join(', '), subject, text, to[0] ? matchClientId(to[0]) : null, when, gmailId, parsed.messageId || '');
  if (!info.changes) return false;
  const id = Number(info.lastInsertRowid);
  const insertFile = db.prepare('INSERT INTO sent_email_files (sent_email_id, filename, content_type, size, data) VALUES (?, ?, ?, ?, ?)');
  for (const a of parsed.attachments || []) {
    if (a.content && a.content.length <= MAX_FILE_BYTES) {
      insertFile.run(id, a.filename || 'attachment', a.contentType || 'application/octet-stream', a.content.length, a.content);
    }
  }
  linker.linkSent(id);
  return true;
}

// App-sent rows learn their Message-ID (needed for thread linking) lazily.
async function fillMessageIds() {
  const rows = db.prepare("SELECT id, gmail_id FROM sent_emails WHERE gmail_id IS NOT NULL AND message_id = '' ORDER BY id DESC LIMIT 20").all();
  for (const r of rows) {
    try {
      const m = await gmailGet(`messages/${encodeURIComponent(r.gmail_id)}?format=metadata&metadataHeaders=Message-ID`);
      const h = ((m.payload && m.payload.headers) || []).find((x) => x.name.toLowerCase() === 'message-id');
      db.prepare('UPDATE sent_emails SET message_id = ? WHERE id = ?').run(h ? h.value : '-', r.id);
    } catch {
      db.prepare("UPDATE sent_emails SET message_id = '-' WHERE id = ?").run(r.id);
    }
  }
}

function setState(fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE gmail_sync_state SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).run(...keys.map((k) => fields[k]));
}

function getState() {
  return db.prepare('SELECT * FROM gmail_sync_state WHERE id = 1').get();
}

// One sync pass. Never throws; the outcome is stored for the Inbox banner.
async function syncGmail() {
  if (!mailer.gmailConfigured()) return { skipped: 'not configured' };
  if (running) return { skipped: 'already running' };
  running = true;
  const startedAt = Math.floor(Date.now() / 1000);
  try {
    const state = getState();
    const after = state.cursor_epoch ? state.cursor_epoch - MARGIN_SECONDS : startedAt - FIRST_SYNC_DAYS * 86400;
    let added = 0;
    let complete = true;

    for (const label of ['INBOX', 'SENT']) {
      const ids = await listIds(label, after);
      for (const id of ids) {
        const stored =
          label === 'INBOX'
            ? db.prepare('SELECT 1 FROM inbound_emails WHERE resend_email_id = ?').get(`gmail:${id}`)
            : db.prepare('SELECT 1 FROM sent_emails WHERE gmail_id = ?').get(id);
        if (stored) continue;
        if (added >= MAX_NEW_PER_RUN) {
          complete = false;
          break;
        }
        const full = await fetchParsed(id);
        if (label === 'INBOX' ? storeInbound(id, full) : storeSent(id, full)) added += 1;
      }
    }
    await fillMessageIds();
    if (!state.relinked) {
      linker.relinkRecent();
      setState({ relinked: 1 });
    }
    setState({
      last_sync_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      cursor_epoch: complete ? startedAt : state.cursor_epoch,
      status: 'ok',
      error: '',
    });
    return { added };
  } catch (err) {
    setState({ status: err.code === 'GMAIL_SCOPE' ? 'needs_reconnect' : 'error', error: String(err.message).slice(0, 300) });
    return { error: err.message, code: err.code };
  } finally {
    running = false;
  }
}

function syncStatus() {
  const s = getState();
  return {
    configured: mailer.gmailConfigured(),
    status: s.status,
    error: s.error,
    last_sync_at: s.last_sync_at,
  };
}

// An attachment of a synced message: re-read the message and pick the nth part.
async function fetchGmailAttachment(row, attachmentId) {
  const gmailId = String(row.resend_email_id).replace(/^gmail:/, '');
  const { parsed } = await fetchParsed(gmailId);
  const a = (parsed.attachments || [])[Number(attachmentId)];
  if (!a || !a.content) {
    const err = new Error('Attachment not found');
    err.status = 404;
    throw err;
  }
  return { buffer: a.content, filename: a.filename || 'attachment', contentType: a.contentType || 'application/octet-stream' };
}

module.exports = { syncGmail, syncStatus, fetchGmailAttachment, splitEmails };
