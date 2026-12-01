// Public endpoints for paying by card (BML Connect) plus BML's webhook.
// Nothing here needs a login: an unguessable public token (invoice / shop order)
// is what authorises the person to start a payment for that one document.
const { Router } = require('express');
const db = require('../db');
const bml = require('../lib/bml');
const cards = require('../lib/cardPayments');
const { cardPayLimiter, cardReturnLimiter } = require('../middleware/rateLimit');

const publicRouter = Router();

function fail(res, err) {
  if (err instanceof cards.CardError) return res.status(err.status).json({ error: err.message });
  console.error('[card] error:', err.message);
  return res.status(502).json({ error: 'We could not start the card payment. Please try again in a moment.' });
}

publicRouter.get('/config', (req, res) => res.json({ enabled: bml.isConfigured() }));

// Pay an invoice from its public link (/i/:token). Body: { amount? } (default: the full balance).
publicRouter.post('/invoice/:token', cardPayLimiter, async (req, res) => {
  const inv = db.prepare('SELECT id FROM invoices WHERE public_token = ?').get(String(req.params.token || ''));
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  try {
    const { token, url } = await cards.startInvoice(inv.id, req.body && req.body.amount);
    res.json({ url, token });
  } catch (err) {
    fail(res, err);
  }
});

// Pay a shop order from its tracking link (/order/:token).
publicRouter.post('/shop/:token', cardPayLimiter, async (req, res) => {
  const order = db.prepare('SELECT id FROM shop_orders WHERE public_token = ?').get(String(req.params.token || ''));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  try {
    const { token, url } = await cards.startShopOrder(order.id);
    res.json({ url, token });
  } catch (err) {
    fail(res, err);
  }
});

// The customer comes back from BML's page. Asks BML what really happened.
publicRouter.post('/return/:token', cardReturnLimiter, async (req, res) => {
  const row = cards.byToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'Payment not found' });
  try {
    const out = await cards.confirm(row);
    let link = '/';
    if (row.kind === 'invoice') {
      const inv = db.prepare('SELECT public_token FROM invoices WHERE id = ?').get(row.entity_id);
      link = inv ? `/i/${inv.public_token}` : '/';
    } else {
      const order = db.prepare('SELECT public_token FROM shop_orders WHERE id = ?').get(row.entity_id);
      link = order ? `/order/${order.public_token}` : '/';
    }
    res.json({ kind: row.kind, amount: row.amount, currency: row.currency, state: out.state, paid: Boolean(out.settled), failed: Boolean(out.failed), link });
  } catch (err) {
    console.error('[card] return check failed:', err.message);
    // BML unreachable: the webhook will still book it. Tell the page to keep waiting.
    res.json({ kind: row.kind, amount: row.amount, currency: row.currency, state: row.state, paid: false, failed: false, pending: true, link: '/' });
  }
});

// BML calls this when a payment changes state. Verified by signature, then the
// transaction is re-read from BML before anything is booked. Always answers 200
// for a valid call so BML stops retrying; 401 for a bad signature.
async function webhook(req, res) {
  if (!bml.webhookSignatureOk(req.headers)) return res.status(401).send('invalid signature');
  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const id = data.transactionId || data.id;
  const row = id ? cards.byBmlId(id) : null;
  if (row) {
    try {
      await cards.confirm(row);
    } catch (err) {
      console.error('[card] webhook confirm failed:', err.message);
      return res.status(500).send('retry'); // let BML retry; nothing was booked
    }
  }
  res.status(200).send('ok');
}

module.exports = { publicRouter, webhook };
