const db = require('../db');
const { splitEmails } = require('./emails');

// Finds which documents an email is about and records it in email_links.
//   1. Same conversation as an email that is already linked (thread)
//   2. A document number in the subject/body: INV-2026-0012, Q-2026-0003,
//      S-2026-0007 (number)
//   3. A purchase-order number we hold on an invoice or shop order (po)
//   4. The sender / recipient is a client (address) — links the client only
// Links are suggestions staff can remove; nothing here ever changes a
// document. Never throws into a caller's flow.

const NUMBER_RE = /\b(INV|Q|S)-\d{4}-\d{3,6}\b/gi;
const TEXT_LIMIT = 12000;

const normId = (v) => String(v || '').trim().replace(/^<|>$/g, '').toLowerCase();
const idsIn = (v) => (String(v || '').match(/<[^>]+>|[^\s,]+@[^\s,]+/g) || []).map(normId).filter(Boolean);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function add(direction, emailId, type, id, method) {
  db.prepare(
    'INSERT OR IGNORE INTO email_links (direction, email_id, entity_type, entity_id, method) VALUES (?, ?, ?, ?, ?)',
  ).run(direction, emailId, type, id, method);
}

// Document numbers and PO numbers mentioned in a piece of text.
function entitiesInText(text) {
  const hits = [];
  const seen = new Set();
  const push = (type, id, method) => {
    const k = `${type}:${id}`;
    if (seen.has(k)) return;
    seen.add(k);
    hits.push({ type, id, method });
  };
  const body = String(text || '').slice(0, TEXT_LIMIT);

  for (const m of body.matchAll(NUMBER_RE)) {
    const num = m[0].toUpperCase();
    const prefix = m[1].toUpperCase();
    if (prefix === 'INV') {
      const r = db.prepare('SELECT id FROM invoices WHERE number = ?').get(num);
      if (r) push('invoice', r.id, 'number');
    } else if (prefix === 'Q') {
      const r = db.prepare('SELECT id FROM quotes WHERE number = ?').get(num);
      if (r) push('quote', r.id, 'number');
    } else {
      const r = db.prepare('SELECT id FROM shop_orders WHERE number = ?').get(num);
      if (r) push('shop_order', r.id, 'number');
    }
  }

  // PO numbers: only ones we actually hold, matched as a whole token.
  const pos = [
    ...db.prepare("SELECT id, po_number AS po, 'invoice' AS type FROM invoices WHERE po_number != ''").all(),
    ...db.prepare("SELECT id, po_number AS po, 'shop_order' AS type FROM shop_orders WHERE po_number != ''").all(),
  ];
  for (const p of pos) {
    const po = String(p.po).trim();
    if (po.length < 3) continue;
    if (new RegExp(`(?<![A-Za-z0-9])${escapeRe(po)}(?![A-Za-z0-9])`, 'i').test(body)) push(p.type, p.id, 'po');
  }
  return hits;
}

function clientOf(type, id) {
  const table = { invoice: 'invoices', quote: 'quotes', shop_order: null }[type];
  if (!table) return null;
  const r = db.prepare(`SELECT client_id FROM ${table} WHERE id = ?`).get(id);
  return r ? r.client_id : null;
}

// Links of other emails that share a Message-ID with this one's references.
function threadLinks(refIds) {
  if (!refIds.length) return [];
  const out = [];
  for (const ref of new Set(refIds)) {
    const inbound = db.prepare("SELECT id FROM inbound_emails WHERE lower(trim(message_id, '<> ')) = ?").all(ref);
    const sent = db.prepare("SELECT id FROM sent_emails WHERE lower(trim(message_id, '<> ')) = ?").all(ref);
    for (const r of inbound) out.push(...db.prepare("SELECT entity_type, entity_id FROM email_links WHERE direction = 'in' AND email_id = ? AND entity_type != 'client'").all(r.id));
    for (const r of sent) out.push(...db.prepare("SELECT entity_type, entity_id FROM email_links WHERE direction = 'out' AND email_id = ? AND entity_type != 'client'").all(r.id));
  }
  return out.map((l) => ({ type: l.entity_type, id: l.entity_id, method: 'thread' }));
}

function linkInbound(id) {
  try {
    const row = db.prepare('SELECT * FROM inbound_emails WHERE id = ?').get(id);
    if (!row) return;
    const hits = [
      ...threadLinks(idsIn(row.references_hdr)),
      ...entitiesInText(`${row.subject}\n${row.text_body}`),
    ];
    let clientId = row.client_id;
    for (const h of hits) {
      add('in', id, h.type, h.id, h.method);
      if (!clientId) clientId = clientOf(h.type, h.id);
    }
    if (clientId && clientId !== row.client_id) db.prepare('UPDATE inbound_emails SET client_id = ? WHERE id = ?').run(clientId, id);
    if (clientId) add('in', id, 'client', clientId, 'address');
  } catch (err) {
    console.error('[email-link] inbound failed:', err.message);
  }
}

// `explicit`: links the app already knows (e.g. sent from an invoice page).
function linkSent(id, explicit = []) {
  try {
    const row = db.prepare('SELECT * FROM sent_emails WHERE id = ?').get(id);
    if (!row) return;
    for (const e of explicit) add('out', id, e.type, e.id, 'app');
    // A reply inherits the links of the message it answers.
    if (row.in_reply_to_id) {
      for (const l of db.prepare("SELECT entity_type, entity_id FROM email_links WHERE direction = 'in' AND email_id = ? AND entity_type != 'client'").all(row.in_reply_to_id)) {
        add('out', id, l.entity_type, l.entity_id, 'thread');
      }
    }
    const hits = entitiesInText(`${row.subject}\n${row.text_body}`);
    let clientId = row.client_id;
    for (const h of hits) {
      add('out', id, h.type, h.id, h.method);
      if (!clientId) clientId = clientOf(h.type, h.id);
    }
    if (!clientId) {
      const first = splitEmails(row.to_emails)[0];
      if (first) clientId = require('./inbox').matchClientId(first.toLowerCase());
    }
    if (clientId && clientId !== row.client_id) db.prepare('UPDATE sent_emails SET client_id = ? WHERE id = ?').run(clientId, id);
    if (clientId) add('out', id, 'client', clientId, 'address');
  } catch (err) {
    console.error('[email-link] sent failed:', err.message);
  }
}

// Re-runs the matcher over recent mail (used once after the feature ships).
function relinkRecent(days = 120) {
  const since = `-${Number(days)} days`;
  for (const r of db.prepare("SELECT id FROM inbound_emails WHERE received_at > datetime('now', ?)").all(since)) linkInbound(r.id);
  for (const r of db.prepare("SELECT id FROM sent_emails WHERE created_at > datetime('now', ?)").all(since)) linkSent(r.id);
}

// ---- reading links back ----------------------------------------------------
function describe(type, id) {
  if (type === 'invoice') {
    const r = db
      .prepare(
        `SELECT i.id, i.number, i.status, i.total, i.amount_paid, i.due_date, i.po_number, c.name AS client_name
           FROM invoices i JOIN clients c ON c.id = i.client_id WHERE i.id = ?`,
      )
      .get(id);
    return r && { ...r, label: r.number, path: `/invoices/${r.id}`, balance_due: Math.round((r.total - r.amount_paid) * 100) / 100 };
  }
  if (type === 'quote') {
    const r = db.prepare('SELECT q.id, q.number, q.status, q.total, q.expiry_date, c.name AS client_name FROM quotes q JOIN clients c ON c.id = q.client_id WHERE q.id = ?').get(id);
    return r && { ...r, label: r.number, path: `/quotes/${r.id}` };
  }
  if (type === 'shop_order') {
    const r = db.prepare('SELECT id, number, status, payment_status, total, po_number, customer_name AS client_name FROM shop_orders WHERE id = ?').get(id);
    return r && { ...r, label: r.number, path: '/shop-admin' };
  }
  if (type === 'client') {
    const r = db.prepare('SELECT id, name FROM clients WHERE id = ?').get(id);
    return r && { id: r.id, label: r.name, client_name: r.name, path: '/clients' };
  }
  return null;
}

function linksFor(direction, emailId) {
  return db
    .prepare('SELECT id, entity_type, entity_id, method FROM email_links WHERE direction = ? AND email_id = ? ORDER BY id')
    .all(direction, emailId)
    .map((l) => ({ link_id: l.id, type: l.entity_type, method: l.method, ...(describe(l.entity_type, l.entity_id) || { id: l.entity_id, label: '(deleted)', missing: true }) }));
}

module.exports = { entitiesInText, linkInbound, linkSent, relinkRecent, linksFor, describe, add };
