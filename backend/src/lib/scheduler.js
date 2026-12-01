const cron = require('node-cron');
const { recordError, pruneErrorLog } = require('./errorLog');
const { purgeOldTrash } = require('./inbox');

// A whole scheduled job blew up: log it, put it in the error log, alert ops.
function jobFailed(label, err) {
  console.error(label, err);
  recordError({ source: 'job', message: `${label} ${err && err.message}`, stack: err && err.stack });
}
const { stampItemCosts } = require('./costSnapshot');
const { todayStr, addDays, addMonths, addYears, previousMonthRange } = require('./businessDate');
const crypto = require('crypto');
const db = require('../db');
const { renderInvoicePdf } = require('./pdf');
const { renderProfitLossPdf } = require('./reportPdf');
const { sendMail, textToHtml, isEmailConfigured } = require('./mailer');
const { computeTotals } = require('./totals');
const { nextInvoiceNumber } = require('./numbering');
const { runBackup, verifyLatestBackup } = require('./backup');
const { logEmail } = require('./emailLog');
const { licenseRemindEmail, overdueReminderEmail } = require('./emailTemplates');
const { runDailyEarningsReport } = require('./dailyEarningsReport');
const { generateLicenseRenewalInvoices } = require('./licenseRenewalInvoices');
const { isConfigured: isFacebookDraftingConfigured, createDraft: createFacebookDraft } = require('./facebookPostDraft');

const today = () => todayStr();

// How many days overdue an invoice needs to be before the automated
// reminder escalates to a firmer tone, then a final notice. This is a
// dunning *ladder*, not a single flat reminder repeated verbatim — a
// 3-day-overdue invoice and a 45-day-overdue one don't warrant the same
// wording, and escalating automatically means a business doesn't have to
// remember to manually chase old balances harder. Deliberately just two
// thresholds/three rungs rather than a longer configurable sequence — this
// mirrors the app's existing "don't build it until needed" calls elsewhere
// (see routes/licenses.js's own renewal-history note) rather than adding a
// settings UI for something that can be revisited if a real need for more
// granularity ever comes up.
const DUNNING_FIRM_DAYS = 14;
const DUNNING_FINAL_DAYS = 30;

function daysOverdue(dueDate) {
  const due = new Date(`${dueDate}T00:00:00`);
  const now = new Date(`${today()}T00:00:00`);
  return Math.round((now - due) / (24 * 60 * 60 * 1000));
}

// Which rung of the dunning ladder an overdue invoice is currently on.
// The actual subject/message per stage comes from
// lib/emailTemplates.js's overdueReminderEmail() — three admin-editable
// templates (overdue_reminder_soft/_firm/_final, see that file's own note)
// rather than hardcoded text here, the same way runLicenseExpiryAlerts()
// below reuses the manual "Remind" button's own licenseRemindEmail()
// template instead of writing its own copy.
function dunningStage(overdueDays) {
  if (overdueDays >= DUNNING_FINAL_DAYS) return 'final';
  if (overdueDays >= DUNNING_FIRM_DAYS) return 'firm';
  return 'soft';
}

// Auto-reminds invoices that are overdue and haven't been reminded (manually
// or automatically) in the last 7 days, so this doesn't re-nag daily once a
// human has already sent one. Each reminder's wording escalates with how
// overdue the invoice currently is (see dunningStage() above) — the same
// 7-day cadence just means a client 20 days overdue gets the firmer stage
// on their next reminder rather than the soft one they got at day 6, with
// no extra state needed beyond the days-overdue calculation itself.
// Exported separately from the cron registration so it can be invoked
// directly (tests, or a future manual "run now" route).
async function runOverdueReminders() {
  if (!isEmailConfigured()) {
    console.log('[reminders] SMTP not configured, skipping automated overdue reminders');
    return { sent: 0, skipped: true };
  }

  const settings = db.prepare('SELECT * FROM business_settings WHERE id = 1').get();
  // Match SQLite's datetime('now') format ("YYYY-MM-DD HH:MM:SS", no "T"/ms/"Z")
  // so the string comparison below actually reflects chronological order.
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');

  // reminder_hold_until (see routes/invoices.js's own POST /:id/reminder-
  // hold) lets staff manually pause this ladder for one invoice — e.g. a
  // client says payment is already in transit — until a given date; an
  // invoice with an active (still-future) hold is skipped here the same
  // way last_reminder_sent_at's own 7-day suppression already is, and
  // picked back up automatically the day after the hold date passes, with
  // no separate "resume" action needed.
  const candidates = db
    .prepare(
      `SELECT * FROM invoices
       WHERE status = 'sent' AND amount_paid < total AND due_date < ?
         AND (last_reminder_sent_at IS NULL OR last_reminder_sent_at < ?)
         AND (reminder_hold_until IS NULL OR reminder_hold_until < ?)`,
    )
    .all(today(), sevenDaysAgo, today());

  let sent = 0;
  const reminded = [];
  for (const invoice of candidates) {
    try {
      const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(invoice.client_id);
      if (!client?.email) continue; // nobody to send to
      const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order').all(invoice.id);
      const balanceDue = Math.round((invoice.total - invoice.amount_paid) * 100) / 100;
      const overdueDays = daysOverdue(invoice.due_date);
      const stage = dunningStage(overdueDays);
      const { subject, message } = overdueReminderEmail({ invoice, client, settings, balanceDue, overdueDays, stage });
      const html = textToHtml(message);

      const buffer = await renderInvoicePdf({ invoice, client, items, settings });
      await sendMail({
        to: client.email,
        subject,
        html,
        attachments: [{ filename: `${invoice.number}.pdf`, content: buffer }],
      });

      db.prepare(`UPDATE invoices SET last_reminder_sent_at = datetime('now') WHERE id = ?`).run(invoice.id);
      logEmail({
        type: `overdue_reminder_${stage}`,
        to: client.email,
        subject,
        sentByName: 'Automated',
        entityType: 'invoice',
        entityId: invoice.id,
        entityLabel: `${invoice.number} (${stage})`,
      });
      sent += 1;
      reminded.push({ number: invoice.number, clientName: client.name, balanceDue, dueDate: invoice.due_date, stage });
    } catch (err) {
      console.error(`[reminders] Failed to send reminder for invoice ${invoice.number}:`, err.message);
    }
  }

  console.log(`[reminders] Sent ${sent} automated overdue reminder(s)`);
  if (reminded.length > 0) await notifyStaffOfReminders(reminded, settings);
  return { sent, skipped: false };
}

// Optional per-user preference (Settings → My account): email a short daily
// digest to anyone who opted in, whenever the job above actually reminded at
// least one client. Best-effort — one recipient's send failing doesn't stop
// the others, and this never blocks or fails the reminder job itself.
async function notifyStaffOfReminders(reminded, settings) {
  const recipients = db.prepare('SELECT name, email FROM users WHERE active = 1 AND notify_overdue = 1').all();
  if (recipients.length === 0) return;

  const STAGE_LABELS = { soft: 'reminder', firm: 'firm reminder', final: 'FINAL NOTICE' };
  const rows = reminded
    .map(
      (r) =>
        `<li>${r.number} — ${r.clientName} — ${settings.currency_symbol}${r.balanceDue.toFixed(2)} (due ${r.dueDate}) — ${STAGE_LABELS[r.stage] || 'reminder'}</li>`,
    )
    .join('');
  const html = `<p>The automated overdue-reminder job just emailed ${reminded.length} client${reminded.length === 1 ? '' : 's'}:</p><ul>${rows}</ul>`;

  for (const recipient of recipients) {
    try {
      await sendMail({ to: recipient.email, subject: `${reminded.length} overdue reminder(s) sent today`, html });
    } catch (err) {
      console.error(`[reminders] Failed to send staff digest to ${recipient.email}:`, err.message);
    }
  }
}

// Same shape as runOverdueReminders() above: emails clients whose license
// is within the expiry-warning window (or already lapsed) and hasn't been
// reminded — manually or automatically — in the last 7 days. `30` here is
// routes/licenses.js's EXPIRY_WARNING_DAYS duplicated as a literal (same
// acceptable-duplication call as that file's own comment explains) — keep
// both in sync if the window ever changes. Licenses don't attach a PDF
// (there's no license document to render, unlike an invoice), just the
// templated reminder text.
async function runLicenseExpiryAlerts() {
  if (!isEmailConfigured()) {
    console.log('[license-alerts] SMTP not configured, skipping automated license expiry alerts');
    return { sent: 0, skipped: true };
  }

  const settings = db.prepare('SELECT * FROM business_settings WHERE id = 1').get();
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const warningDate = addDays(todayStr(), 30);

  const candidates = db
    .prepare(
      `SELECT licenses.*, clients.name AS client_name, clients.email AS client_email
       FROM licenses JOIN clients ON clients.id = licenses.client_id
       WHERE licenses.status = 'active' AND licenses.expiry_date <= ?
         AND (licenses.last_reminder_sent_at IS NULL OR licenses.last_reminder_sent_at < ?)`,
    )
    .all(warningDate, sevenDaysAgo);

  let sent = 0;
  for (const license of candidates) {
    try {
      const client = { name: license.client_name, email: license.client_email };
      if (!client.email) continue; // nobody to send to
      const { subject, message } = licenseRemindEmail({ license, client, settings });
      await sendMail({ to: client.email, subject, html: textToHtml(message) });

      db.prepare(`UPDATE licenses SET last_reminder_sent_at = datetime('now') WHERE id = ?`).run(license.id);
      logEmail({ type: 'license_expiry_alert', to: client.email, subject, sentByName: 'Automated', entityType: 'license', entityId: license.id, entityLabel: license.name });
      sent += 1;
    } catch (err) {
      console.error(`[license-alerts] Failed to send expiry alert for license #${license.id}:`, err.message);
    }
  }

  console.log(`[license-alerts] Sent ${sent} automated license expiry alert(s)`);
  return { sent, skipped: false };
}

// Optional per-user preference (Settings → My account, `notify_monthly_report`):
// an automated P&L summary for the *previous* calendar month, emailed on the
// 1st. Same shape as runOverdueReminders()/runLicenseExpiryAlerts() above —
// skips entirely with no SMTP configured — but with one more early exit:
// this job's entire purpose is the staff notification (there's no
// client-facing send here to fall back to), so if nobody has opted in there's
// nothing to compute and it returns immediately rather than generating a PDF
// no one will see. Reuses the exact same revenue/expense queries and
// lib/reportPdf.js's renderProfitLossPdf() that routes/reports.js's own
// GET /profit-loss/pdf uses for a manual download, so the automated email's
// attached PDF can never drift from what a human clicking that button gets
// for the same date range. Deliberately not logged via lib/emailLog.js's
// logEmail() — same reasoning notifyStaffOfReminders() above documents:
// this is an internal staff notification, not a client-facing send, so it
// has no place in the Email Center's sent log.
async function runMonthlyReport() {
  if (!isEmailConfigured()) {
    console.log('[monthly-report] SMTP not configured, skipping automated monthly report');
    return { sent: 0, skipped: true };
  }

  const recipients = db.prepare('SELECT name, email FROM users WHERE active = 1 AND notify_monthly_report = 1').all();
  if (recipients.length === 0) {
    console.log('[monthly-report] No recipients opted in, skipping');
    return { sent: 0, skipped: true };
  }

  // The previous calendar month — this job runs on the 1st, so "this
  // month" has no data of its own yet. new Date(y, m, 0) is the last day
  // of month `m - 1` (JS Date's day-0 rollback trick, same one
  // advanceDate() above relies on for month-end clamping).
  const { from, to, label } = previousMonthRange();
  const monthLabel = label.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  const settings = db.prepare('SELECT * FROM business_settings WHERE id = 1').get();
  const symbol = settings.currency_symbol || '$';

  // Same queries routes/reports.js's own /profit-loss/pdf and /sales/pdf
  // routes use, duplicated rather than imported — see lib/scheduler.js's
  // own EXPIRY_WARNING_DAYS precedent for why a handful of small,
  // independently-evolving query duplications are an acceptable tradeoff
  // in this codebase over a cross-file shared-helper import.
  const revenueTotal = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE paid_at BETWEEN ? AND ?').get(from, to).total;
  const expensesByCategory = db
    .prepare('SELECT category, COALESCE(SUM(amount), 0) AS total FROM expenses WHERE expense_date BETWEEN ? AND ? GROUP BY category ORDER BY total DESC')
    .all(from, to)
    .concat(require('./usdLedger').profitLossRows(from, to));
  const totalExpenses = expensesByCategory.reduce((sum, c) => sum + c.total, 0);
  const netProfit = Math.round((revenueTotal - totalExpenses) * 100) / 100;
  const totalInvoiced = db
    .prepare(`SELECT COALESCE(SUM(total), 0) AS total FROM invoices WHERE status NOT IN ('void', 'draft') AND issue_date BETWEEN ? AND ?`)
    .get(from, to).total;

  let buffer;
  try {
    buffer = await renderProfitLossPdf({ revenueTotal, expensesByCategory, totalExpenses, from, to, settings });
  } catch (err) {
    console.error('[monthly-report] Failed to render P&L PDF:', err.message);
    return { sent: 0, skipped: false, error: true };
  }

  const subject = `${monthLabel} summary: ${symbol}${netProfit.toFixed(2)} net ${netProfit >= 0 ? 'profit' : 'loss'}`;
  const html = `
    <p>Here's how ${monthLabel} went:</p>
    <ul>
      <li>Invoiced (accrual): ${symbol}${totalInvoiced.toFixed(2)}</li>
      <li>Collected (cash): ${symbol}${revenueTotal.toFixed(2)}</li>
      <li>Expenses: ${symbol}${totalExpenses.toFixed(2)}</li>
      <li><strong>Net ${netProfit >= 0 ? 'profit' : 'loss'}: ${symbol}${Math.abs(netProfit).toFixed(2)}</strong></li>
    </ul>
    <p>The full profit &amp; loss statement is attached. You're getting this because you opted in under My account.</p>
  `;

  let sent = 0;
  for (const recipient of recipients) {
    try {
      await sendMail({
        to: recipient.email,
        subject,
        html,
        attachments: [{ filename: `profit-loss-${from}-to-${to}.pdf`, content: buffer }],
      });
      sent += 1;
    } catch (err) {
      console.error(`[monthly-report] Failed to send to ${recipient.email}:`, err.message);
    }
  }

  console.log(`[monthly-report] Sent ${sent} monthly report email(s) for ${monthLabel}`);
  return { sent, skipped: false };
}

// Weekly Facebook Page post draft — generates one AI-drafted post (see
// lib/facebookPostDraft.js, optionally seeded from this app's own website
// CMS content) and saves it as a 'draft' row in facebook_posts for a staff
// member to review on the Facebook Posts page. Deliberately never
// auto-publishes — the actual Graph API publish only ever happens from
// routes/facebookPosts.js's POST /:id/publish, a real human clicking
// "Publish" after reviewing/editing the draft, same "draft, then a human
// decides" shape generateDueRecurringInvoices() above already follows for
// recurring invoices (generated as drafts, never auto-sent). Skips
// entirely (no email, no error) if ANTHROPIC_API_KEY isn't set — same
// "not configured, not an error" convention every other optional
// integration in this app follows.
async function generateWeeklyFacebookDraft() {
  if (!isFacebookDraftingConfigured()) {
    console.log('[facebook] ANTHROPIC_API_KEY not configured, skipping weekly draft');
    return { skipped: true };
  }

  const post = await createFacebookDraft({}, 'Automated');
  console.log(`[facebook] Generated weekly draft post #${post.id} (${post.post_type})`);
  return { skipped: false, id: post.id };
}

// `quotes.status` includes 'expired' as a valid, filterable value (see
// routes/quotes.js's PUT /:id validStatuses and Quotes.jsx's own
// STATUS_OPTIONS), but nothing else in the app ever sets it — there's no
// status field anywhere in QuoteForm.jsx/QuoteDetail.jsx, and the only
// other status transitions (sent → accepted/declined) happen via the
// client's public-link response or POST /:id/convert-to-invoice. Without
// this job, a quote that's past its expiry_date and was never responded to
// just stays 'sent' forever, and the "Expired" filter/StatusBadge/
// QuoteAnalytics breakdown can only ever show quotes brought in via CSV
// import with that status pre-set. Only 'sent' quotes are eligible — a
// 'draft' quote was never actually offered to a client, so there's nothing
// for it to have expired *on*, and 'accepted'/'declined'/already-'expired'
// quotes already have a real, final answer.
function expireOverdueQuotes() {
  const result = db
    .prepare(`UPDATE quotes SET status = 'expired', updated_at = datetime('now') WHERE status = 'sent' AND expiry_date IS NOT NULL AND expiry_date < ?`)
    .run(today());
  console.log(`[quotes] Auto-expired ${result.changes} quote(s) past their expiry date`);
  return { expired: result.changes };
}

function advanceDate(dateStr, frequency) {
  if (frequency === 'weekly') return addDays(dateStr, 7);
  if (frequency === 'yearly') return addYears(dateStr, 1);
  return addMonths(dateStr, 1); // monthly, the default
}

// Turns every due recurring-invoice template into a real draft invoice,
// then advances that template's next_run_date by its frequency. Generated
// invoices start as drafts — nothing gets emailed to a client automatically
// from this job, only created for review.
async function generateDueRecurringInvoices() {
  const due = db.prepare('SELECT * FROM recurring_invoices WHERE active = 1 AND next_run_date <= ?').all(today());

  let generated = 0;
  for (const recurring of due) {
    try {
      const items = db
        .prepare('SELECT * FROM recurring_invoice_items WHERE recurring_invoice_id = ? ORDER BY sort_order')
        .all(recurring.id);
      const totals = computeTotals(items, recurring.tax_rate, recurring.discount_type, recurring.discount_value);

      const number = nextInvoiceNumber();
      const publicToken = crypto.randomBytes(16).toString('hex');
      const issueDate = today();
      const dueDate = addDays(issueDate, recurring.due_in_days);

      const result = db
        .prepare(
          `INSERT INTO invoices (number, client_id, recurring_invoice_id, status, issue_date, due_date, notes,
             discount_type, discount_value, subtotal, discount_amount, tax_rate, tax_amount, total, public_token)
           VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          number,
          recurring.client_id,
          recurring.id,
          issueDate,
          dueDate,
          recurring.notes,
          totals.discountType,
          totals.discountValue,
          totals.subtotal,
          totals.discountAmount,
          totals.taxRate,
          totals.taxAmount,
          totals.total,
          publicToken,
        );

      const insertItem = db.prepare(
        'INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, amount, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const item of totals.items) {
        insertItem.run(result.lastInsertRowid, item.description, item.quantity, item.unit_price, item.amount, item.sort_order);
      }
      stampItemCosts(result.lastInsertRowid);

      const nextRunDate = advanceDate(recurring.next_run_date, recurring.frequency);
      db.prepare(`UPDATE recurring_invoices SET last_generated_at = datetime('now'), next_run_date = ? WHERE id = ?`).run(
        nextRunDate,
        recurring.id,
      );

      generated += 1;
    } catch (err) {
      console.error(`[recurring] Failed to generate invoice for recurring #${recurring.id}:`, err.message);
    }
  }

  console.log(`[recurring] Generated ${generated} invoice(s) from recurring templates`);
  return { generated };
}

function startScheduler() {
  // Every 2 minutes: copy new Gmail Inbox/Sent mail into the in-app mailbox
  // (does nothing unless the Gmail settings are present).
  cron.schedule('*/2 * * * *', () => {
    require('./gmailSync').syncGmail().catch((err) => jobFailed('[gmail-sync] job failed:', err));
  });
  // Daily 05:00: trim the error log (resolved after 30 days, anything after 90).
  cron.schedule('0 5 * * *', () => {
    try {
      pruneErrorLog();
    } catch (err) {
      console.error('[error-log] prune failed:', err.message);
    }
    try {
      purgeOldTrash();
    } catch (err) {
      console.error('[inbox] trash clean-up failed:', err.message);
    }
  });
  // Daily at 07:00 server time: generate any due recurring invoices first,
  // so a newly-generated invoice can't be reminded the same run.
  cron.schedule('0 7 * * *', () => {
    generateDueRecurringInvoices().catch((err) => jobFailed('[recurring] job failed:', err));
  });
  // Daily at 07:30, between the recurring-invoice job above and the
  // reminder jobs below — no SMTP dependency (this doesn't email anyone,
  // just a status flip), so it always runs regardless of mail config.
  // 07:15, right after recurring invoices. Does nothing unless "Draft license
  // renewal invoices" is switched on in Settings; only ever creates DRAFTS.
  cron.schedule('15 7 * * *', () => {
    try {
      generateLicenseRenewalInvoices();
    } catch (err) {
      jobFailed('[license-invoices] job failed:', err);
    }
  });

  cron.schedule('30 7 * * *', () => {
    try {
      expireOverdueQuotes();
    } catch (err) {
      jobFailed('[quotes] expire job failed:', err);
    }
  });
  // Daily at 08:00 server time.
  cron.schedule('0 8 * * *', () => {
    runOverdueReminders().catch((err) => jobFailed('[reminders] job failed:', err));
  });
  // Daily at 08:15, staggered a few minutes after the overdue-invoice job
  // above purely so the two jobs' console/log output don't interleave.
  cron.schedule('15 8 * * *', () => {
    runLicenseExpiryAlerts().catch((err) => jobFailed('[license-alerts] job failed:', err));
  });
  // Daily at 03:00 server time, ahead of the other jobs — see lib/backup.js.
  cron.schedule('0 3 * * *', () => {
    runBackup().catch((err) => jobFailed('[backup] job failed:', err));
  });
  // Daily at 03:30 server time — see lib/dailyEarningsReport.js. This app's
  // production deploy (Render) runs in UTC, which is GMT year-round (GMT
  // has no DST to diverge on), and this business's own market (Maldives)
  // is GMT+5 with no DST of its own either — so "03:30 server time" is
  // "08:30 Maldives time" on that deploy, the actual time this report is
  // meant to land in a shareholder's inbox, at explicit request. Scheduled
  // 30 minutes after the backup job above (not for any dependency between
  // the two — this report reads fresh from the live DB regardless of
  // whether that morning's backup has run yet — just so their console/log
  // output can't interleave), and well ahead of the 07:00–08:15 block of
  // daily jobs below, which this report also has no dependency on. This
  // cron expression is evaluated in whatever timezone the Node process
  // itself is actually running in, so if that ever changes (a different
  // host, an explicit TZ env var), this schedule moves with it rather than
  // silently staying pinned to GMT/Maldives time — re-derive the UTC
  // offset above if the deploy's own timezone ever changes.
  // Sundays 04:30 server time — an hour and a half after the nightly backup,
  // so the newest daily file is already there. Only alerts on a problem.
  cron.schedule('30 4 * * 0', () => {
    verifyLatestBackup().catch((err) => jobFailed('[backup] verification job failed:', err));
  });

  cron.schedule('30 3 * * *', () => {
    runDailyEarningsReport().catch((err) => jobFailed('[daily-earnings] job failed:', err));
  });
  // Nightly automatic profit distribution (off until switched on from the
  // Profit Distribution page) — after the 03:30 daily earnings email.
  cron.schedule('45 3 * * *', () => {
    try {
      const result = require('../routes/deals').autoDistribute('Automated');
      console.log('[profit-auto] distributed:', (result.distributed || []).length, 'waiting:', (result.waiting || []).length);
    } catch (err) {
      jobFailed('[profit-auto] job failed:', err);
    }
  });
  // 09:00 on the 1st of each month — after the daily jobs above have had
  // their usual run, and comfortably after runBackup()'s 03:00 slot so a
  // slow backup can never delay this. node-cron's 5-field expressions
  // support a day-of-month field directly, no extra date-checking needed.
  cron.schedule('0 9 1 * *', () => {
    runMonthlyReport().catch((err) => jobFailed('[monthly-report] job failed:', err));
  });
  // Weekly, Monday at 09:30 server time — staggered off the monthly-report
  // job's own 09:00 slot purely so console/log output can't interleave on
  // the one day a month they'd otherwise both fire. Generates a draft only
  // — see generateWeeklyFacebookDraft()'s own note on why this never
  // auto-publishes.
  cron.schedule('30 9 * * 1', () => {
    generateWeeklyFacebookDraft().catch((err) => jobFailed('[facebook] weekly draft job failed:', err));
  });
}

module.exports = {
  startScheduler,
  runOverdueReminders,
  generateDueRecurringInvoices,
  runLicenseExpiryAlerts,
  expireOverdueQuotes,
  runMonthlyReport,
  runDailyEarningsReport,
  generateWeeklyFacebookDraft,
  runBackup,
  generateLicenseRenewalInvoices,
  verifyLatestBackup,
};
