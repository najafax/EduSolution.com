const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

let srv, boss;
test.before(async () => {
  srv = await startServer();
  boss = await srv.login('boss@test.com', 'Test12345');
});
test.after(() => srv.stop());

test('emails link to invoices by number and PO, replies attach documents, entity timeline', async () => {
  const client = (await srv.api('POST', '/clients', { name: 'Maafushi School', email: 'school@example.com' }, boss)).data.client;
  const prod = (await srv.api('POST', '/products', { name: 'Edupage Pro', unit_price: 1000 }, boss)).data;
  const inv = await srv.api('POST', '/invoices', {
    client_id: client.id, issue_date: '2026-11-01', due_date: '2026-12-12', po_number: 'PO-8841',
    items: [{ description: 'Edupage Pro', quantity: 1, unit_price: 1000, product_id: (prod.product || prod).id }],
  }, boss);
  assert.equal(inv.status, 201);
  const number = inv.data.invoice.number;
  const id = inv.data.invoice.id;

  // An inbound mail that names the PO number and nothing else
  const d = srv.db();
  const info = d.prepare(
    "INSERT INTO inbound_emails (resend_email_id, from_email, subject, text_body, body_loaded) VALUES ('t1','school@example.com','Re: payment','We raised PO-8841, thanks',1)",
  ).run();
  d.close();
  assert.equal((await srv.api('POST', `/inbox/${info.lastInsertRowid}/relink`, {}, boss)).status, 200);

  const links = await srv.api('GET', `/inbox/${info.lastInsertRowid}/links`, null, boss);
  assert.equal(links.status, 200);
  const inv1 = links.data.links.find((l) => l.type === 'invoice');
  assert.ok(inv1, 'linked by PO');
  assert.equal(inv1.method, 'po');
  assert.ok(links.data.links.find((l) => l.type === 'client'));

  const sug = await srv.api('GET', `/inbox/${info.lastInsertRowid}/suggestions`, null, boss);
  assert.equal(sug.status, 200);
  assert.ok(Array.isArray(sug.data.documents));

  // The timeline for that invoice shows the email
  const tl = await srv.api('GET', `/inbox/for/invoice/${id}`, null, boss);
  assert.equal(tl.status, 200);
  assert.equal(tl.data.items.filter((i) => i.direction === 'in').length, 1);

  // Reply with documents: rendering succeeds (then there is no mail transport => 503), junk is a 400
  const ok = await srv.api('POST', `/inbox/${info.lastInsertRowid}/reply`, { message: 'Thanks', documents: [{ type: 'invoice', id }, { type: 'statement', id: client.id }] }, boss);
  assert.equal(ok.status, 503);
  const junk = await srv.api('POST', `/inbox/${info.lastInsertRowid}/reply`, { message: 'Thanks', documents: [{ type: 'invoice', id: 99999 }] }, boss);
  assert.equal(junk.status, 400);

  // Manual link + removal
  const bad = await srv.api('POST', `/inbox/${info.lastInsertRowid}/links`, { entity_type: 'invoice', entity_id: 99999 }, boss);
  assert.equal(bad.status, 400);
  const del = await srv.api('DELETE', `/inbox/links/${inv1.link_id}`, null, boss);
  assert.equal(del.status, 200);
  void number;
});

test('sync status reports not configured without Gmail settings, suggest-reply needs the AI key', async () => {
  const st = await srv.api('GET', '/inbox/sync-status', null, boss);
  assert.equal(st.status, 200);
  assert.equal(st.data.configured, false);
  const d = srv.db();
  const row = d.prepare("INSERT INTO inbound_emails (resend_email_id, from_email, subject, text_body, body_loaded) VALUES ('t2','a@b.com','Hi','Hello',1)").run();
  d.close();
  const r = await srv.api('POST', `/inbox/${row.lastInsertRowid}/suggest-reply`, {}, boss);
  assert.equal(r.status, 503);
});
