// Card payments via BML Connect, against a fake BML server (never the real one).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { startServer } = require('./helpers');

const KEY = 'test-bml-key';
const txns = new Map();
let bmlServer;
let srv;
let boss;
const sent = [];

function startFakeBml() {
  return new Promise((resolve) => {
    bmlServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.headers.authorization !== KEY) {
          res.statusCode = 401;
          return res.end(JSON.stringify({ message: 'bad key' }));
        }
        if (req.method === 'POST' && req.url === '/v2/transactions') {
          const b = JSON.parse(body);
          sent.push(b);
          const id = `txn_${txns.size + 1}`;
          const t = { id, amount: b.amount, currency: b.currency, state: 'INITIATED', url: `https://pay.example/${id}` };
          txns.set(id, t);
          return res.end(JSON.stringify(t));
        }
        const m = req.url.match(/^\/v2\/transactions\/(.+)$/);
        if (req.method === 'GET' && m && txns.has(m[1])) return res.end(JSON.stringify(txns.get(m[1])));
        res.statusCode = 404;
        res.end('{}');
      });
    });
    bmlServer.listen(0, () => resolve(bmlServer.address().port));
  });
}

test.before(async () => {
  const port = await startFakeBml();
  srv = await startServer(0, { BML_API_KEY: KEY, BML_BASE_URL: `http://localhost:${port}`, PUBLIC_API_URL: 'https://api.example.test', SHOP_ORIGIN: 'https://shop.example.test' });
  boss = await srv.login('boss@test.com', 'Test12345');
});
test.after(() => {
  srv.stop();
  bmlServer.close();
});

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Indian/Maldives' }).format(new Date());
const post = (p, b, t) => srv.api('POST', p, b, t);

function webhookHeaders(good = true) {
  const nonce = crypto.randomBytes(8).toString('hex');
  const timestamp = String(Date.now());
  const sig = crypto.createHash('sha256').update(nonce + timestamp + (good ? KEY : 'wrong')).digest('hex');
  return { 'x-signature-nonce': nonce, 'x-signature-timestamp': timestamp, 'x-signature': sig };
}
async function callWebhook(body, headers) {
  const res = await fetch(`${srv.base}/webhooks/bml`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return res.status;
}

async function makeInvoice(status = 'sent', unit = 250.5) {
  const client = (await post('/clients', { name: `Pay Client ${Math.random()}`, email: 'c@pay.test' }, boss)).data.client;
  const inv = (await post('/invoices', { client_id: client.id, issue_date: today(), due_date: today(), items: [{ description: 'Thing', quantity: 1, unit_price: unit }] }, boss)).data.invoice;
  const d = srv.db();
  d.prepare('UPDATE invoices SET status = ? WHERE id = ?').run(status, inv.id);
  d.close();
  return inv;
}

test('config reports the gateway as on', async () => {
  assert.equal((await srv.api('GET', '/public/pay/config')).data.enabled, true);
});

test('an invoice is paid by card: laari amount, webhook + return confirm, booked once', async () => {
  const inv = await makeInvoice();
  const start = await post(`/public/pay/invoice/${inv.public_token}`, {});
  assert.equal(start.status, 200);
  assert.match(start.data.url, /^https:\/\/pay\.example\/txn_/);
  const b = sent.at(-1);
  assert.equal(b.amount, 25050); // laari
  assert.equal(b.currency, 'MVR');
  assert.equal(b.webhook, 'https://api.example.test/api/webhooks/bml');
  assert.match(b.redirectUrl, /\/pay\/return\?p=[0-9a-f]{32}$/);

  // Not paid yet: nothing booked.
  const early = await post(`/public/pay/return/${start.data.token}`, {});
  assert.equal(early.data.paid, false);
  assert.equal((await srv.api('GET', `/invoices/${inv.id}`, null, boss)).data.invoice.amount_paid, 0);

  // Bad signature is refused, and nothing changes.
  const txnId = [...txns.keys()].at(-1);
  txns.get(txnId).state = 'CONFIRMED';
  assert.equal(await callWebhook({ data: { transactionId: txnId } }, webhookHeaders(false)), 401);
  assert.equal((await srv.api('GET', `/invoices/${inv.id}`, null, boss)).data.invoice.amount_paid, 0);

  // Valid webhook books it; the customer's return afterwards must not book it again.
  assert.equal(await callWebhook({ eventType: 'x', data: { transactionId: txnId, state: 'CONFIRMED' } }, webhookHeaders()), 200);
  assert.equal(await callWebhook({ data: { transactionId: txnId } }, webhookHeaders()), 200);
  const back = await post(`/public/pay/return/${start.data.token}`, {});
  assert.equal(back.data.paid, true);
  assert.equal(back.data.link, `/i/${inv.public_token}`);

  const after = (await srv.api('GET', `/invoices/${inv.id}`, null, boss)).data;
  assert.equal(after.invoice.amount_paid, 250.5);
  assert.equal(after.invoice.status, 'paid');
  const d = srv.db();
  const pays = d.prepare('SELECT * FROM payments WHERE invoice_id = ?').all(inv.id);
  d.close();
  assert.equal(pays.length, 1);
  assert.equal(pays[0].method, 'card');
  assert.equal(pays[0].reference, txnId);

  // A paid invoice cannot start another payment.
  assert.equal((await post(`/public/pay/invoice/${inv.public_token}`, {})).status, 409);
});

test('the webhook alone is enough, and a forged "confirmed" body is not trusted', async () => {
  const inv = await makeInvoice('sent', 100);
  const start = await post(`/public/pay/invoice/${inv.public_token}`, {});
  const txnId = [...txns.keys()].at(-1);
  // Valid signature but BML itself still says INITIATED -> nothing booked.
  assert.equal(await callWebhook({ data: { transactionId: txnId, state: 'CONFIRMED' } }, webhookHeaders()), 200);
  assert.equal((await srv.api('GET', `/invoices/${inv.id}`, null, boss)).data.invoice.amount_paid, 0);
  txns.get(txnId).state = 'CONFIRMED';
  await callWebhook({ data: { transactionId: txnId } }, webhookHeaders());
  assert.equal((await srv.api('GET', `/invoices/${inv.id}`, null, boss)).data.invoice.status, 'paid');
  assert.ok(start.data.token);
});

test('partial amounts, over-payment, drafts and voids', async () => {
  const inv = await makeInvoice('sent', 100);
  assert.equal((await post(`/public/pay/invoice/${inv.public_token}`, { amount: 150 })).status, 400);
  assert.equal((await post(`/public/pay/invoice/${inv.public_token}`, { amount: 0.5 })).status, 400);
  const part = await post(`/public/pay/invoice/${inv.public_token}`, { amount: 40 });
  assert.equal(part.status, 200);
  assert.equal(sent.at(-1).amount, 4000);
  txns.get([...txns.keys()].at(-1)).state = 'CONFIRMED';
  await post(`/public/pay/return/${part.data.token}`, {});
  const mid = (await srv.api('GET', `/invoices/${inv.id}`, null, boss)).data.invoice;
  assert.equal(mid.amount_paid, 40);
  assert.equal(mid.status, 'sent');

  const draft = await makeInvoice('draft');
  assert.equal((await post(`/public/pay/invoice/${draft.public_token}`, {})).status, 409);
  const voided = await makeInvoice('void');
  assert.equal((await post(`/public/pay/invoice/${voided.public_token}`, {})).status, 409);
  assert.equal((await post('/public/pay/invoice/nope', {})).status, 404);
});

test('a confirmed amount that differs from ours is not booked', async () => {
  const inv = await makeInvoice('sent', 80);
  const start = await post(`/public/pay/invoice/${inv.public_token}`, {});
  const t = txns.get([...txns.keys()].at(-1));
  t.state = 'CONFIRMED';
  t.amount = 1; // BML says a different amount
  const r = await post(`/public/pay/return/${start.data.token}`, {});
  assert.equal(r.data.paid, false);
  assert.equal((await srv.api('GET', `/invoices/${inv.id}`, null, boss)).data.invoice.amount_paid, 0);
});

test('shop: card orders pay online and are marked paid by the webhook', async () => {
  await post('/shop/load-starter', {}, boss);
  const cfg = (await srv.api('GET', '/public/shop/config')).data;
  assert.equal(cfg.settings.card_online, false); // staff have not enabled card yet
  await srv.api('PUT', '/shop/settings', { ...(await srv.api('GET', '/shop/settings', null, boss)).data.settings, card_enabled: true }, boss);
  assert.equal((await srv.api('GET', '/public/shop/config')).data.settings.card_online, true);

  const p = (await srv.api('GET', '/public/shop/products')).data.products[0];
  const order = await post('/public/shop/orders', { name: 'Ali', phone: '7771234', island: 'Maafushi', payment_method: 'card', items: [{ product_id: p.id, quantity: 1 }], t: Date.now() - 10000 });
  assert.equal(order.status, 200);
  assert.equal(order.data.pay_online, true);

  const start = await post(`/public/pay/shop/${order.data.token}`, {});
  assert.equal(start.status, 200);
  assert.equal(sent.at(-1).amount, Math.round(order.data.total * 100));
  assert.match(sent.at(-1).redirectUrl, /^https:\/\/shop\.example\.test\/pay\/return\?p=/);

  const view = (await srv.api('GET', `/public/shop/orders/${order.data.token}`)).data.order;
  assert.equal(view.pay_online, true);

  const txnId = [...txns.keys()].at(-1);
  txns.get(txnId).state = 'CONFIRMED';
  assert.equal(await callWebhook({ data: { transactionId: txnId } }, webhookHeaders()), 200);
  const paid = (await srv.api('GET', `/public/shop/orders/${order.data.token}`)).data.order;
  assert.equal(paid.payment_status, 'paid');
  assert.equal(paid.status, 'confirmed');
  assert.equal(paid.pay_online, false);
  assert.equal((await post(`/public/pay/shop/${order.data.token}`, {})).status, 409);

  // Bank-transfer orders can't use this route.
  const bt = await post('/public/shop/orders', { name: 'Bo', phone: '7771234', island: 'Male', payment_method: 'bank_transfer', items: [{ product_id: p.id, quantity: 1 }], t: Date.now() - 10000 });
  assert.equal((await post(`/public/pay/shop/${bt.data.token}`, {})).status, 409);
});
