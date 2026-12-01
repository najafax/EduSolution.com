// Card payments through BML Connect, for client invoices and shop orders.
//
//   start*()   creates a BML transaction and returns the hosted page's URL.
//   confirm()  asks BML for the transaction's real state and, the first time it
//              sees CONFIRMED, books the money. The webhook and the customer's
//              return both call it, in any order, any number of times: an atomic
//              `settled 0 -> 1` update makes sure the money is booked once.
//
// We never trust the webhook body or the redirect for "was it paid"; only a
// fresh GET of the transaction from BML counts, and its amount must match.
const crypto = require('crypto');
const db = require('../db');
const bml = require('./bml');
const { todayStr } = require('./businessDate');
const { round2 } = require('./validate');
const { sendOpsAlert } = require('./opsAlert');

const MIN_AMOUNT = 1;

class CardError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const stripSlash = (s) => String(s).replace(/\/+$/, '');
const origin = (kind) =>
  stripSlash(kind === 'shop_order' ? process.env.SHOP_ORIGIN || 'https://shop.edusolutionsmv.com' : process.env.CLIENT_ORIGIN || 'http://localhost:5173');
const webhookUrl = () => `${stripSlash(process.env.PUBLIC_API_URL || 'https://api.edusolutionsmv.com')}/api/webhooks/bml`;

function requireGateway() {
  if (!bml.isConfigured()) throw new CardError('Card payment is not available right now.', 503);
}

async function begin(kind, entityId, amount, label) {
  requireGateway();
  const token = crypto.randomBytes(16).toString('hex');
  const info = db
    .prepare('INSERT INTO card_payments (token, kind, entity_id, amount, currency) VALUES (?, ?, ?, ?, ?)')
    .run(token, kind, entityId, amount, bml.currency());
  const id = info.lastInsertRowid;
  try {
    const txn = await bml.createTransaction({
      amount,
      localId: `cp${id}`,
      customerReference: label,
      redirectUrl: `${origin(kind)}/pay/return?p=${token}`,
      webhook: webhookUrl(),
    });
    if (!txn || !txn.id || !txn.url) throw new Error('unexpected response from BML');
    db.prepare('UPDATE card_payments SET bml_id = ?, url = ?, state = ? WHERE id = ?').run(String(txn.id), txn.url, txn.state || 'INITIATED', id);
    return { token, url: txn.url };
  } catch (err) {
    db.prepare("UPDATE card_payments SET state = 'ERROR' WHERE id = ?").run(id);
    console.error('[card] create transaction failed:', err.message);
    throw err instanceof CardError ? err : new CardError('We could not start the card payment. Please try again in a moment.', 502);
  }
}

// Pay (part of) a client invoice by card. `invoiceId` is the row id; the caller
// has already decided this person may pay this invoice (token / portal login).
async function startInvoice(invoiceId, requestedAmount) {
  const { getInvoiceWithItems } = require('../routes/invoices');
  const data = getInvoiceWithItems(invoiceId);
  if (!data) throw new CardError('Invoice not found', 404);
  const inv = data.invoice;
  if (inv.status !== 'sent') throw new CardError('This invoice cannot be paid online.', 409);
  const balance = round2(inv.balance_due);
  if (!(balance > 0)) throw new CardError('This invoice has nothing left to pay.', 409);
  let amount = balance;
  if (requestedAmount !== undefined && requestedAmount !== null && requestedAmount !== '') {
    amount = round2(requestedAmount);
    if (!Number.isFinite(amount) || amount < Math.min(MIN_AMOUNT, balance)) throw new CardError(`The smallest card payment is ${MIN_AMOUNT}.`);
    if (amount > balance + 0.001) throw new CardError('That is more than the balance due.');
  }
  return begin('invoice', inv.id, amount, `Invoice ${inv.number}`);
}

async function startShopOrder(orderId) {
  const order = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(orderId);
  if (!order) throw new CardError('Order not found', 404);
  if (order.payment_method !== 'card') throw new CardError('This order is not set to pay by card.', 409);
  if (order.payment_status !== 'unpaid' || order.status === 'cancelled') throw new CardError('This order cannot be paid online.', 409);
  return begin('shop_order', order.id, round2(order.total), `Order ${order.number}`);
}

const FINAL_FAILURES = new Set(['CANCELLED', 'FAILED', 'EXPIRED', 'DECLINED']);

// Books a confirmed payment. Returns { settled, ... } — settled only the first time.
function settle(row, txn) {
  return db.transaction(() => {
    const claimed = db
      .prepare("UPDATE card_payments SET settled = 1, state = 'CONFIRMED', settled_at = datetime('now') WHERE id = ? AND settled = 0")
      .run(row.id);
    if (claimed.changes !== 1) return { settled: false };

    if (row.kind === 'invoice') {
      const invoices = require('../routes/invoices');
      const data = invoices.getInvoiceWithItems(row.entity_id);
      if (!data) return { settled: true, problem: 'invoice no longer exists' };
      const balance = round2(data.invoice.balance_due);
      const bookable = Math.min(round2(row.amount), balance);
      if (data.invoice.status === 'void' || !(bookable > 0)) {
        return { settled: true, problem: `no balance left on ${data.invoice.number}`, invoice: data.invoice };
      }
      const { payment } = invoices.recordPayment(
        data,
        row.entity_id,
        { amountNum: bookable, method: 'card', reference: String(txn.id || row.bml_id), notes: 'Paid online by card (BML)', paidAt: todayStr() },
        'Online payment',
      );
      db.prepare('UPDATE card_payments SET payment_id = ? WHERE id = ?').run(payment.id, row.id);
      const excess = round2(row.amount - bookable);
      return { settled: true, payment, data, problem: excess > 0.001 ? `${excess} more than the balance was taken on ${data.invoice.number}` : null };
    }

    const order = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(row.entity_id);
    if (!order) return { settled: true, problem: 'order no longer exists' };
    db.prepare(
      `UPDATE shop_orders SET payment_status = 'paid', status = CASE WHEN status = 'new' THEN 'confirmed' ELSE status END,
         payment_link = '', updated_at = datetime('now') WHERE id = ?`,
    ).run(order.id);
    return { settled: true, order: db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(order.id) };
  })();
}

// Re-reads the transaction from BML and acts on it. Safe to call repeatedly.
async function confirm(row) {
  if (row.settled) return { state: 'CONFIRMED', settled: true };
  if (!row.bml_id) return { state: row.state, settled: false };
  const txn = await bml.getTransaction(row.bml_id);
  const state = String((txn && txn.state) || '').toUpperCase();
  if (state === 'CONFIRMED') {
    if (bml.toLaari(row.amount) !== Number(txn.amount)) {
      sendOpsAlert(`⚠️ Card payment ${row.token.slice(0, 8)}: BML confirmed ${txn.amount} laari but we expected ${bml.toLaari(row.amount)}. Not booked — check it in the BML dashboard.`, `card-mismatch-${row.id}`);
      return { state: 'MISMATCH', settled: false };
    }
    const result = settle(row, txn);
    if (result.settled) afterSettle(row, result).catch((err) => console.error('[card] follow-up failed:', err.message));
    return { state: 'CONFIRMED', settled: true };
  }
  if (state && state !== row.state) db.prepare('UPDATE card_payments SET state = ? WHERE id = ?').run(state, row.id);
  return { state: state || row.state, settled: false, failed: FINAL_FAILURES.has(state) };
}

// Email follow-ups after the money is safely booked. Never throws into the caller.
async function afterSettle(row, result) {
  const { sendMail, isEmailConfigured, escapeHtml } = require('./mailer');
  if (result.problem) {
    sendOpsAlert(`⚠️ Card payment needs attention (${row.kind} ${row.entity_id}): ${result.problem}. Check it in the BML dashboard.`, `card-problem-${row.id}`);
  }
  if (!isEmailConfigured()) return;
  if (row.kind === 'invoice' && result.payment && result.data) {
    const { renderReceiptPdf } = require('./pdf');
    const { receiptSendEmail } = require('./emailTemplates');
    const { textToHtml } = require('./mailer');
    const { logEmail } = require('./emailLog');
    const settings = db.prepare('SELECT * FROM business_settings WHERE id = 1').get();
    const { client, invoice } = result.data;
    if (!client.email) return;
    const defaults = receiptSendEmail({ payment: result.payment, client, settings });
    const buffer = await renderReceiptPdf({ payment: result.payment, invoice: { ...invoice }, client, settings });
    await sendMail({
      to: client.email,
      subject: defaults.subject,
      html: textToHtml(defaults.message),
      attachments: [{ filename: `${result.payment.receipt_number}.pdf`, content: buffer }],
    });
    logEmail({ type: 'receipt_send', to: client.email, subject: defaults.subject, sentByName: 'Online payment', entityType: 'invoice', entityId: invoice.id, entityLabel: result.payment.receipt_number });
  } else if (row.kind === 'shop_order' && result.order) {
    const { staffRecipients, money } = require('./shopNotify');
    const settings = db.prepare('SELECT * FROM shop_settings WHERE id = 1').get() || {};
    const shop = settings.shop_name || 'Edu Solutions Shop';
    const o = result.order;
    const trackUrl = `${origin('shop_order')}/order/${o.public_token}`;
    if (o.email) {
      await sendMail({
        to: o.email,
        subject: `Payment received for order ${o.number}`,
        html: `<p>Hello ${escapeHtml(o.customer_name)},</p><p>We received your card payment of <b>${money(o.total)}</b> for order <b>${escapeHtml(o.number)}</b>. Thank you! We will arrange delivery to ${escapeHtml(o.island)}.</p><p><a href="${trackUrl}">Track your order</a></p><p>— ${escapeHtml(shop)}</p>`,
      });
    }
    for (const to of staffRecipients(settings)) {
      await sendMail({ to, subject: `Card payment received — order ${o.number}`, html: `<p>Order <b>${escapeHtml(o.number)}</b> (${escapeHtml(o.customer_name)}) was paid by card: <b>${money(o.total)}</b>.</p>` }).catch(() => {});
    }
  }
}

const byToken = (token) => db.prepare('SELECT * FROM card_payments WHERE token = ?').get(String(token || ''));
const byBmlId = (id) => db.prepare('SELECT * FROM card_payments WHERE bml_id = ?').get(String(id || ''));

module.exports = { CardError, startInvoice, startShopOrder, confirm, byToken, byBmlId };
