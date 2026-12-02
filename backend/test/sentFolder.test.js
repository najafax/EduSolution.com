const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Throwaway database before anything opens src/db (each test file is its own process).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edu-sent-'));
process.env.DB_PATH = path.join(dir, 'test.sqlite3');
process.env.SMTP_FROM = 'Edu <info@edusolutionsmv.com>';
process.env.GMAIL_CLIENT_ID = 'id';
process.env.GMAIL_CLIENT_SECRET = 'secret';
process.env.GMAIL_REFRESH_TOKEN = 'refresh';
process.env.TELEGRAM_BOT_TOKEN = 'tg-token';
process.env.TELEGRAM_ALLOWED_USER_IDS = '111,222';
process.env.CLIENT_ORIGIN = 'https://www.example.test';

const db = require('../src/db');
const mailer = require('../src/lib/mailer');
const { recordAutoSent } = require('../src/lib/sentRecorder');
const { logEmail } = require('../src/lib/emailLog');
const { notifyIncoming } = require('../src/lib/inboxNotify');

const telegram = [];
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('api.telegram.org')) {
    telegram.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
  }
  if (u.includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
  return { ok: true, json: async () => ({ id: 'gm1' }) };
};

test('every email the app sends lands in the Sent folder, then gets its proper name and link', async () => {
  mailer.setSendRecorder(recordAutoSent);
  const subject = 'Invoice INV-2026-0001 from Edu';
  await mailer.sendMail({
    to: 'client@example.com, second@example.com',
    subject,
    html: '<p>Hello <b>there</b></p><p>Pay &amp; relax</p>',
    attachments: [{ filename: 'INV-2026-0001.pdf', content: Buffer.from('%PDF-1.4 test') }],
  });
  let row = db.prepare('SELECT * FROM sent_emails').get();
  assert.equal(row.kind, 'auto');
  assert.equal(row.to_emails, 'client@example.com');
  assert.equal(row.cc_emails, 'second@example.com');
  assert.match(row.text_body, /Hello there/);
  assert.match(row.text_body, /Pay & relax/);
  assert.equal(row.gmail_id, 'gm1');
  const files = db.prepare('SELECT filename, size FROM sent_email_files WHERE sent_email_id = ?').all(row.id);
  assert.equal(files.length, 1);
  assert.equal(files[0].filename, 'INV-2026-0001.pdf');

  // The caller's own log entry names it and ties it to the document.
  logEmail({ type: 'invoice_send', to: 'client@example.com, second@example.com', subject, sentByName: 'Sam', entityType: 'invoice', entityId: 5, entityLabel: 'INV-2026-0001' });
  row = db.prepare('SELECT * FROM sent_emails WHERE id = ?').get(row.id);
  assert.equal(row.kind, 'invoice_send');
  assert.equal(row.sent_by_name, 'Sam');
  const link = db.prepare("SELECT * FROM email_links WHERE direction = 'out' AND email_id = ? AND entity_type = 'invoice'").get(row.id);
  assert.equal(link.entity_id, 5);

  // Mail the Inbox records itself is not recorded twice.
  await mailer.sendMail({ to: 'x@example.com', subject: 'typed in the inbox', html: '<p>x</p>', record: false });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sent_emails WHERE subject = 'typed in the inbox'").get().n, 0);

  // A failure to record never breaks sending.
  mailer.setSendRecorder(() => {
    throw new Error('boom');
  });
  await mailer.sendMail({ to: 'y@example.com', subject: 'still sent', html: '<p>y</p>' });
  mailer.setSendRecorder(recordAutoSent);
});

test('old automatic emails from the log were copied into Sent once', () => {
  assert.ok(db.prepare("SELECT 1 FROM app_migrations WHERE name = 'sent_from_email_log'").get());
});

test('a new incoming email sends a Telegram notice to every allowed chat, with a burst cap', () => {
  const info = db
    .prepare(
      `INSERT INTO inbound_emails (resend_email_id, from_email, from_name, to_emails, subject, text_body, body_loaded)
       VALUES ('r1', 'parent@school.test', 'A Parent', 'info@edusolutionsmv.com', 'Need a quote', 'Hello, can we get a quote for 200 students please?', 1)`,
    )
    .run();
  const id = Number(info.lastInsertRowid);
  telegram.length = 0;
  notifyIncoming(id);
  assert.equal(telegram.length, 2);
  assert.deepEqual(telegram.map((t) => t.chat_id).sort(), ['111', '222']);
  assert.match(telegram[0].text, /New email/);
  assert.match(telegram[0].text, /A Parent <parent@school.test>/);
  assert.match(telegram[0].text, /Need a quote/);
  assert.match(telegram[0].text, /quote for 200 students/);
  assert.match(telegram[0].text, /https:\/\/www\.example\.test\/inbox\?open=in:/);

  // Trashed / spam mail is silent.
  const t = db.prepare("INSERT INTO inbound_emails (resend_email_id, from_email, subject, trashed) VALUES ('r2', 'junk@x.test', 'junk', 1)").run();
  telegram.length = 0;
  notifyIncoming(Number(t.lastInsertRowid));
  assert.equal(telegram.length, 0);

  // 30 notices per 10 minutes, then quiet.
  telegram.length = 0;
  for (let i = 0; i < 40; i++) notifyIncoming(id);
  assert.ok(telegram.length <= 2 * 30, 'burst capped');
});
