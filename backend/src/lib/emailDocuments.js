const db = require('../db');
const { hasPermission } = require('./permissions');

// Renders the documents staff can attach to an email: invoice, quote, receipt
// and client statement PDFs, using the same renderers as the PDF download
// routes. Permission is checked per document type here, so attaching a PDF
// never reveals anything the person could not already open.

const slug = (s) => String(s || '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'client';

function settings() {
  return db.prepare('SELECT * FROM business_settings WHERE id = 1').get();
}

async function renderOne(doc, user) {
  const type = String(doc && doc.type);
  const id = Number(doc && doc.id);
  if (!Number.isInteger(id) || id <= 0) return { error: 'Invalid document' };

  if (type === 'invoice' || type === 'receipt') {
    if (!hasPermission(user, 'invoices', 'view')) return { error: 'You cannot view invoices' };
    const { getInvoiceWithItems } = require('../routes/invoices');
    const data = getInvoiceWithItems(id);
    if (!data) return { error: 'Invoice not found' };
    const { renderInvoicePdf, renderReceiptPdf } = require('./pdf');
    if (type === 'invoice') {
      if (data.invoice.status === 'void') return { error: `${data.invoice.number} is void` };
      const buffer = await renderInvoicePdf({ invoice: data.invoice, client: data.client, items: data.items, settings: settings(), payments: data.payments });
      return { filename: `${data.invoice.number}.pdf`, contentType: 'application/pdf', buffer, entity: { type: 'invoice', id } };
    }
    const payment = db.prepare('SELECT * FROM payments WHERE id = ? AND invoice_id = ?').get(Number(doc.payment_id), id);
    if (!payment || payment.amount <= 0) return { error: 'Receipt not found' };
    const buffer = await renderReceiptPdf({ payment, invoice: data.invoice, client: data.client, settings: settings() });
    return { filename: `${payment.receipt_number}.pdf`, contentType: 'application/pdf', buffer, entity: { type: 'invoice', id } };
  }

  if (type === 'quote') {
    if (!hasPermission(user, 'quotes', 'view')) return { error: 'You cannot view quotes' };
    const { getQuoteWithItems } = require('../routes/quotes');
    const data = getQuoteWithItems(id);
    if (!data) return { error: 'Quote not found' };
    if (data.quote.status === 'void') return { error: `${data.quote.number} is void` };
    const { renderQuotePdf } = require('./pdf');
    const buffer = await renderQuotePdf({ quote: data.quote, client: data.client, items: data.items, settings: settings() });
    return { filename: `${data.quote.number}.pdf`, contentType: 'application/pdf', buffer, entity: { type: 'quote', id } };
  }

  if (type === 'statement') {
    if (!hasPermission(user, 'clients', 'view') || !hasPermission(user, 'invoices', 'view')) return { error: 'You cannot view client statements' };
    const { computeStatement } = require('./clientStatement');
    const { todayStr, businessYear } = require('./businessDate');
    const to = todayStr();
    const statement = computeStatement(id, `${businessYear()}-01-01`, to);
    if (!statement) return { error: 'Client not found' };
    const { renderClientStatementPdf } = require('./reportPdf');
    const buffer = await renderClientStatementPdf({ statement, settings: settings() });
    return { filename: `statement-${slug(statement.client.name)}-${to}.pdf`, contentType: 'application/pdf', buffer, entity: { type: 'client', id } };
  }
  return { error: 'Unknown document type' };
}

// -> { ok, files, links } | { ok:false, message }
async function renderMany(list, user) {
  if (list === undefined || list === null) return { ok: true, files: [], links: [] };
  if (!Array.isArray(list)) return { ok: false, message: 'Documents must be a list' };
  if (list.length > 6) return { ok: false, message: 'At most 6 documents per message' };
  const files = [];
  const links = [];
  for (const doc of list) {
    const r = await renderOne(doc, user);
    if (r.error) return { ok: false, message: r.error };
    files.push({ filename: r.filename, contentType: r.contentType, buffer: r.buffer });
    links.push(r.entity);
  }
  return { ok: true, files, links };
}

// What could be attached, given the documents an email is linked to.
function suggestFor(links) {
  const out = [];
  const seen = new Set();
  const push = (d) => {
    const k = `${d.type}:${d.id}:${d.payment_id || ''}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(d);
    }
  };
  for (const l of links) {
    if (l.missing) continue;
    if (l.type === 'invoice' && l.status !== 'void' && l.status !== 'draft') {
      push({ type: 'invoice', id: l.id, label: `Invoice ${l.number}`, filename: `${l.number}.pdf` });
      const pays = db.prepare('SELECT id, receipt_number FROM payments WHERE invoice_id = ? AND amount > 0 ORDER BY paid_at DESC LIMIT 1').get(l.id);
      if (pays) push({ type: 'receipt', id: l.id, payment_id: pays.id, label: `Receipt ${pays.receipt_number}`, filename: `${pays.receipt_number}.pdf` });
    } else if (l.type === 'quote' && l.status !== 'void') {
      push({ type: 'quote', id: l.id, label: `Quote ${l.number}`, filename: `${l.number}.pdf` });
    }
  }
  const client = links.find((l) => l.type === 'client' && !l.missing) || links.find((l) => l.client_id);
  if (client) push({ type: 'statement', id: client.id, label: `Statement — ${client.label}`, filename: 'statement.pdf' });
  return out;
}

module.exports = { renderMany, suggestFor };
