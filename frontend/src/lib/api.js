// In dev, Vite proxies /api to the backend (see vite.config.js).
// In production the frontend and backend are on different origins, so
// VITE_API_URL must point at the deployed backend's base URL.
const BASE_URL = `${import.meta.env.VITE_API_URL || ''}/api`;

async function request(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 204) return {};

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Something went wrong');
  }
  return data;
}

// PDFs aren't JSON, so they need their own fetch (still with the auth header)
// and get opened as an in-browser blob URL rather than a plain <a href>.
async function openPdf(path, token) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to load PDF');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Builds a `?a=1&b=2` query string from a params object, skipping
// null/undefined/empty-string values — shared by every paginated/searchable
// list endpoint so each one doesn't hand-roll its own conditional string.
function qs(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, value);
  }
  const str = search.toString();
  return str ? `?${str}` : '';
}

// CSV (and similar) exports: force a real download via a throwaway <a>,
// rather than opening in a tab like PDFs do.
async function downloadFile(path, token, filename) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to download file');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export const api = {
  login: (payload) => request('/auth/login', { method: 'POST', body: payload }),
  // Second step when the account has two-step verification on (login() then
  // returns { mfaRequired, mfaToken } instead of a session).
  loginMfa: (mfaToken, code) => request('/auth/login/mfa', { method: 'POST', body: { mfaToken, code } }),
  twoFactor: {
    setup: (token) => request('/auth/2fa/setup', { method: 'POST', body: {}, token }),
    enable: (code, token) => request('/auth/2fa/enable', { method: 'POST', body: { code }, token }),
    disable: (password, code, token) => request('/auth/2fa/disable', { method: 'POST', body: { password, code }, token }),
    newRecoveryCodes: (password, code, token) =>
      request('/auth/2fa/recovery-codes', { method: 'POST', body: { password, code }, token }),
  },
  me: (token) => request('/auth/me', { token }),
  forgotPassword: (email) => request('/auth/forgot-password', { method: 'POST', body: { email } }),
  resetPassword: (token, password) => request('/auth/reset-password', { method: 'POST', body: { token, password } }),
  updateMe: (payload, token) => request('/auth/me', { method: 'PUT', body: payload, token }),
  changePassword: (payload, token) => request('/auth/change-password', { method: 'POST', body: payload, token }),
  updatePreferences: (payload, token) => request('/auth/preferences', { method: 'PUT', body: payload, token }),
  updateAvatar: (image, token) => request('/auth/avatar', { method: 'PUT', body: { image }, token }),
  removeAvatar: (token) => request('/auth/avatar', { method: 'DELETE', token }),
  sessions: {
    list: (token) => request('/auth/sessions', { token }),
    revoke: (id, token) => request(`/auth/sessions/${id}`, { method: 'DELETE', token }),
    revokeOthers: (token) => request('/auth/sessions', { method: 'DELETE', token }),
  },

  settings: {
    get: (token) => request('/settings', { token }),
    // A currency-symbol/business-name-only sibling of get() — see
    // routes/settings.js's own note on GET /summary — for a caller that
    // has no reason to pull down the full row's base64 logo/signature/
    // stamp images just to read a 3-character symbol.
    getSummary: (token) => request('/settings/summary', { token }),
    update: (payload, token) => request('/settings', { method: 'PUT', body: payload, token }),
    // Database file size + (best-effort) disk free/total space, for the
    // Settings page's "Data" section — see routes/settings.js's own note
    // on why diskFreeBytes/diskTotalBytes can come back null.
    getStorage: (token) => request('/settings/storage', { token }),
  },

  clients: {
    list: (token, { q, page } = {}) => request(`/clients${qs({ q, page })}`, { token }),
    get: (id, token) => request(`/clients/${id}`, { token }),
    create: (payload, token) => request('/clients', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/clients/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/clients/${id}`, { method: 'DELETE', token }),
    // { q } mirrors list()'s own search — see routes/invoices.js's
    // loadInvoiceExport() note on why this follows the current filter
    // rather than always the full table.
    exportCsv: (token, { q } = {}) => downloadFile(`/clients/export.csv${qs({ q })}`, token, 'clients.csv'),
    exportXlsx: (token, { q } = {}) => downloadFile(`/clients/export.xlsx${qs({ q })}`, token, 'clients.xlsx'),
    statement: (id, token) => request(`/clients/${id}/statement`, { token }),
    openStatementPdf: (id, { from, to } = {}, token) => openPdf(`/clients/${id}/statement/pdf${qs({ from, to })}`, token),
    portalInvitePreview: (id, token) => request(`/clients/${id}/portal-invite-preview`, { token }),
    portalInvite: (id, payload, token) => request(`/clients/${id}/portal-invite`, { method: 'POST', body: payload, token }),
  },

  products: {
    list: (token, { q, page } = {}) => request(`/products${qs({ q, page })}`, { token }),
    create: (payload, token) => request('/products', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/products/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/products/${id}`, { method: 'DELETE', token }),
  },

  quotes: {
    list: (token, { status, q, page } = {}) => request(`/quotes${qs({ status, q, page })}`, { token }),
    analytics: (token) => request('/quotes/analytics', { token }),
    get: (id, token) => request(`/quotes/${id}`, { token }),
    create: (payload, token) => request('/quotes', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/quotes/${id}`, { method: 'PUT', body: payload, token }),
    // No remove() — there is no DELETE /:id on this router at all (see
    // routes/quotes.js). void() below, which requires a reason, is the
    // only way to cancel a quote now.
    void: (id, reason, token) => request(`/quotes/${id}/void`, { method: 'POST', body: { reason }, token }),
    // client_origin is window.location.origin (see below) — passed along so
    // the emailed public link matches exactly what "Copy public link"
    // produces, rather than the backend's own CLIENT_ORIGIN env var, which
    // can drift from whatever domain is actually being served.
    sendPreview: (id, token) => request(`/quotes/${id}/send-preview${qs({ client_origin: window.location.origin })}`, { token }),
    send: (id, payload, token) =>
      request(`/quotes/${id}/send`, { method: 'POST', body: { ...payload, client_origin: window.location.origin }, token }),
    convertToInvoice: (id, payload, token) =>
      request(`/quotes/${id}/convert-to-invoice`, { method: 'POST', body: payload, token }),
    openPdf: (id, token) => openPdf(`/quotes/${id}/pdf`, token),
    // { status, q } mirrors list()'s own filters — see routes/invoices.js's
    // loadInvoiceExport() note on why this is the one export shape that
    // follows the current filter rather than always the full table.
    exportCsv: (token, { status, q } = {}) =>
      downloadFile(`/quotes/export.csv${qs({ status, q })}`, token, status ? `quotes-${status}.csv` : 'quotes.csv'),
    exportXlsx: (token, { status, q } = {}) =>
      downloadFile(`/quotes/export.xlsx${qs({ status, q })}`, token, status ? `quotes-${status}.xlsx` : 'quotes.xlsx'),
  },

  quoteRequests: {
    list: (token, { status, page } = {}) => request(`/quote-requests${qs({ status, page })}`, { token }),
    get: (id, token) => request(`/quote-requests/${id}`, { token }),
    decline: (id, note, token) => request(`/quote-requests/${id}/decline`, { method: 'POST', body: { note }, token }),
    linkQuote: (id, quoteId, token) =>
      request(`/quote-requests/${id}/link-quote`, { method: 'POST', body: { quote_id: quoteId }, token }),
  },

  invoices: {
    list: (token, { status, q, page } = {}) => request(`/invoices${qs({ status, q, page })}`, { token }),
    analytics: (token) => request('/invoices/analytics', { token }),
    get: (id, token) => request(`/invoices/${id}`, { token }),
    create: (payload, token) => request('/invoices', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/invoices/${id}`, { method: 'PUT', body: payload, token }),
    // No remove() — there is no DELETE /:id on this router at all (see
    // routes/invoices.js). void() below, which now requires a reason, is
    // the only way to cancel an invoice.
    // See quotes.sendPreview/send above for why client_origin is passed.
    sendPreview: (id, token) => request(`/invoices/${id}/send-preview${qs({ client_origin: window.location.origin })}`, { token }),
    send: (id, payload, token) =>
      request(`/invoices/${id}/send`, { method: 'POST', body: { ...payload, client_origin: window.location.origin }, token }),
    remindPreview: (id, token) => request(`/invoices/${id}/remind-preview`, { token }),
    remind: (id, payload, token) => request(`/invoices/${id}/remind`, { method: 'POST', body: payload, token }),
    void: (id, reason, token) => request(`/invoices/${id}/void`, { method: 'POST', body: { reason }, token }),
    // Undoes a mistaken void — see routes/invoices.js's own POST
    // /:id/recover for how it picks the status to restore to.
    recover: (id, token) => request(`/invoices/${id}/recover`, { method: 'POST', token }),
    // Pauses/resumes lib/scheduler.js's automated overdue-reminder emails
    // for one invoice — see routes/invoices.js's own POST/DELETE
    // /:id/reminder-hold.
    holdReminders: (id, payload, token) => request(`/invoices/${id}/reminder-hold`, { method: 'POST', body: payload, token }),
    clearReminderHold: (id, token) => request(`/invoices/${id}/reminder-hold`, { method: 'DELETE', token }),
    recordPayment: (id, payload, token) =>
      request(`/invoices/${id}/payments`, { method: 'POST', body: payload, token }),
    reversePayment: (id, paymentId, reason, token) =>
      request(`/invoices/${id}/payments/${paymentId}/reverse`, { method: 'POST', body: { reason }, token }),
    receiptPreview: (id, paymentId, token) =>
      request(`/invoices/${id}/payments/${paymentId}/receipt-preview`, { token }),
    sendReceipt: (id, paymentId, payload, token) =>
      request(`/invoices/${id}/payments/${paymentId}/send-receipt`, { method: 'POST', body: payload, token }),
    openPdf: (id, token) => openPdf(`/invoices/${id}/pdf`, token),
    openReceiptPdf: (id, paymentId, token) => openPdf(`/invoices/${id}/payments/${paymentId}/pdf`, token),
    // { status, q } mirrors list()'s own filters, applied server-side (see
    // routes/invoices.js's loadInvoiceExport()) so the download matches
    // whatever's currently filtered on Invoices.jsx rather than always the
    // full table — the filename itself reflects the status filter too
    // (e.g. "invoices-overdue.csv"), falling back to plain "invoices.csv"
    // when nothing's filtered.
    exportCsv: (token, { status, q } = {}) =>
      downloadFile(`/invoices/export.csv${qs({ status, q })}`, token, status ? `invoices-${status}.csv` : 'invoices.csv'),
    exportXlsx: (token, { status, q } = {}) =>
      downloadFile(`/invoices/export.xlsx${qs({ status, q })}`, token, status ? `invoices-${status}.xlsx` : 'invoices.xlsx'),
    // openPdf() is generic despite its name — it just fetches, blobs, and
    // opens in a new tab using the response's own Content-Type, which
    // works exactly as well for a JPEG/PNG payment slip as it does for a
    // PDF one.
    openPaymentProofFile: (id, proofId, token) => openPdf(`/invoices/${id}/payment-proofs/${proofId}/file`, token),
    reviewPaymentProof: (id, proofId, token) => request(`/invoices/${id}/payment-proofs/${proofId}/review`, { method: 'POST', token }),
    rejectPaymentProof: (id, proofId, payload, token) =>
      request(`/invoices/${id}/payment-proofs/${proofId}/reject`, { method: 'POST', body: payload, token }),
    deletePaymentProof: (id, proofId, token) => request(`/invoices/${id}/payment-proofs/${proofId}`, { method: 'DELETE', token }),
  },

  expenses: {
    list: (token, { q, page, category, payee } = {}) => request(`/expenses${qs({ q, page, category, payee })}`, { token }),
    create: (payload, token) => request('/expenses', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/expenses/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/expenses/${id}`, { method: 'DELETE', token }),
    // { q, category, payee } mirrors list()'s own filters — see
    // routes/invoices.js's loadInvoiceExport() note on why this follows
    // the current filter rather than always the full table.
    exportCsv: (token, { q, category, payee } = {}) =>
      downloadFile(`/expenses/export.csv${qs({ q, category, payee })}`, token, category ? `expenses-${category}.csv` : 'expenses.csv'),
    exportXlsx: (token, { q, category, payee } = {}) =>
      downloadFile(`/expenses/export.xlsx${qs({ q, category, payee })}`, token, category ? `expenses-${category}.xlsx` : 'expenses.xlsx'),
    analytics: (token) => request('/expenses/analytics', { token }),
  },

  capitalContributions: {
    list: (token, { q, page, contributor } = {}) => request(`/capital-contributions${qs({ q, page, contributor })}`, { token }),
    create: (payload, token) => request('/capital-contributions', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/capital-contributions/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/capital-contributions/${id}`, { method: 'DELETE', token }),
    // { q, contributor } mirrors list()'s own filters — see
    // routes/invoices.js's loadInvoiceExport() note on why this follows
    // the current filter rather than always the full table.
    exportCsv: (token, { q, contributor } = {}) =>
      downloadFile(`/capital-contributions/export.csv${qs({ q, contributor })}`, token, 'capital-contributions.csv'),
    exportXlsx: (token, { q, contributor } = {}) =>
      downloadFile(`/capital-contributions/export.xlsx${qs({ q, contributor })}`, token, 'capital-contributions.xlsx'),
  },

  ownerDraws: {
    list: (token, { q, type, takenBy, hasBalance, page } = {}) =>
      request(`/owner-draws${qs({ q, type, takenBy, hasBalance, page })}`, { token }),
    summary: (token) => request('/owner-draws/summary', { token }),
    create: (payload, token) => request('/owner-draws', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/owner-draws/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/owner-draws/${id}`, { method: 'DELETE', token }),
    returns: (id, token) => request(`/owner-draws/${id}/returns`, { token }),
    recordReturn: (id, payload, token) => request(`/owner-draws/${id}/returns`, { method: 'POST', body: payload, token }),
    // { q, type, takenBy, hasBalance } mirrors list()'s own filters — see
    // routes/invoices.js's loadInvoiceExport() note on why this follows
    // the current filter rather than always the full table.
    exportCsv: (token, { q, type, takenBy, hasBalance } = {}) =>
      downloadFile(`/owner-draws/export.csv${qs({ q, type, takenBy, hasBalance })}`, token, 'owner-draws.csv'),
    exportXlsx: (token, { q, type, takenBy, hasBalance } = {}) =>
      downloadFile(`/owner-draws/export.xlsx${qs({ q, type, takenBy, hasBalance })}`, token, 'owner-draws.xlsx'),
    statementPdf: (takenBy, token) => openPdf(`/owner-draws/statement/pdf${qs({ takenBy })}`, token),
  },

  shareholders: {
    list: (token) => request('/shareholders', { token }),
    create: (payload, token) => request('/shareholders', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/shareholders/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/shareholders/${id}`, { method: 'DELETE', token }),
    // Runs the daily-earnings job on demand, for yesterday's date — see
    // routes/shareholders.js's own POST /send-report.
    sendReport: (token) => request('/shareholders/send-report', { method: 'POST', token }),
  },

  // Backs pages/business/ProfitDistribution.jsx — kept as `deals` here (and
  // on the backend, /api/deals + routes/deals.js) as internal plumbing;
  // only the page's own name/route/copy changed to "Profit Distribution".
  deals: {
    list: (token, { q, status, page } = {}) => request(`/deals${qs({ q, status, page })}`, { token }),
    get: (id, token) => request(`/deals/${id}`, { token }),
    create: (payload, token) => request('/deals', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/deals/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/deals/${id}`, { method: 'DELETE', token }),
    // Automatic nightly distribution switch + on-demand run, and adjusting a
    // distributed payout to the actual USD rate (routes/deals.js).
    autoSettings: (token) => request('/deals/auto-settings', { token }),
    setAuto: (enabled, token) => request('/deals/auto-settings', { method: 'PUT', body: { enabled }, token }),
    autoRun: (token) => request('/deals/auto-run', { method: 'POST', token }),
    trueUpPreview: (id, rate, token) => request(`/deals/${id}/true-up-preview?exchange_rate=${encodeURIComponent(rate)}`, { token }),
    trueUp: (id, rate, token) => request(`/deals/${id}/true-up`, { method: 'POST', body: { exchange_rate: rate }, token }),
    // Adjusting to the real supplier cost (linked, paid supplier invoices).
    realCostPreview: (id, token) => request(`/deals/${id}/real-cost-preview`, { token }),
    trueUpReal: (id, token) => request(`/deals/${id}/true-up-real`, { method: 'POST', token }),
  },

  // Backs pages/business/SupplierCosts.jsx: the USD & suppliers overview
  // (what is owed, what is waiting for a supplier invoice, what to buy) —
  // see routes/supplierCosts.js.
  supplierCosts: {
    report: (token) => request('/supplier-costs', { token }),
    // Real profit per sale (client invoice): { sales, totals }. See backend lib/saleProfit.js.
    profit: (token, { from, to, invoice } = {}) => request(`/supplier-costs/profit${qs({ from, to, invoice })}`, { token }),
    setTrackFrom: (date, token) => request('/supplier-costs/track-from', { method: 'PUT', body: { track_from: date }, token }),
    // "No supplier invoice needed" for a sold client invoice (done: false brings it back).
    markDone: (invoiceId, done, token) =>
      request(`/supplier-costs/awaiting/${invoiceId}/done`, { method: 'POST', body: { done }, token }),
  },

  // Supplier invoices, each paid in full from the USD account. See
  // routes/supplierInvoices.js.
  supplierInvoices: {
    list: (token, { status } = {}) => request(`/supplier-invoices${qs({ status })}`, { token }),
    create: (payload, token) => request('/supplier-invoices', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/supplier-invoices/${id}`, { method: 'PUT', body: payload, token }),
    setLinks: (id, links, token) => request(`/supplier-invoices/${id}/links`, { method: 'PUT', body: { links }, token }),
    pay: (id, payload, token) => request(`/supplier-invoices/${id}/pay`, { method: 'POST', body: payload || {}, token }),
    unpay: (id, token) => request(`/supplier-invoices/${id}/unpay`, { method: 'POST', token }),
    remove: (id, token) => request(`/supplier-invoices/${id}`, { method: 'DELETE', token }),
    openFile: (id, token) => openPdf(`/supplier-invoices/${id}/file`, token),
  },

  // The USD account ledger: opening balance, USD bought, supplier payments,
  // conversions back to MVR. See routes/usdAccount.js.
  usdAccount: {
    get: (token) => request('/usd-account', { token }),
    create: (payload, token) => request('/usd-account', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/usd-account/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/usd-account/${id}`, { method: 'DELETE', token }),
  },

  recurringInvoices: {
    list: (token, { q, page } = {}) => request(`/recurring-invoices${qs({ q, page })}`, { token }),
    get: (id, token) => request(`/recurring-invoices/${id}`, { token }),
    create: (payload, token) => request('/recurring-invoices', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/recurring-invoices/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/recurring-invoices/${id}`, { method: 'DELETE', token }),
  },

  licenses: {
    list: (token, { q, status, page } = {}) => request(`/licenses${qs({ q, status, page })}`, { token }),
    summary: (token) => request('/licenses/summary', { token }),
    analytics: (token) => request('/licenses/analytics', { token }),
    get: (id, token) => request(`/licenses/${id}`, { token }),
    create: (payload, token) => request('/licenses', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/licenses/${id}`, { method: 'PUT', body: payload, token }),
    remove: (id, token) => request(`/licenses/${id}`, { method: 'DELETE', token }),
    renew: (id, payload, token) => request(`/licenses/${id}/renew`, { method: 'POST', body: payload, token }),
    createRenewalInvoices: (token) => request('/licenses/renewal-invoices/run', { method: 'POST', body: {}, token }),
    renewals: (id, token) => request(`/licenses/${id}/renewals`, { token }),
    remindPreview: (id, token) => request(`/licenses/${id}/remind-preview`, { token }),
    remind: (id, payload, token) => request(`/licenses/${id}/remind`, { method: 'POST', body: payload, token }),
    renewalConfirmPreview: (id, token) => request(`/licenses/${id}/renewal-confirm-preview`, { token }),
    sendRenewalConfirm: (id, token) => request(`/licenses/${id}/renewal-confirm`, { method: 'POST', token }),
    // { q, status } mirrors list()'s own filters — see routes/invoices.js's
    // loadInvoiceExport() note on why this follows the current filter
    // rather than always the full table.
    exportCsv: (token, { q, status } = {}) =>
      downloadFile(`/licenses/export.csv${qs({ q, status })}`, token, status ? `licenses-${status}.csv` : 'licenses.csv'),
    exportXlsx: (token, { q, status } = {}) =>
      downloadFile(`/licenses/export.xlsx${qs({ q, status })}`, token, status ? `licenses-${status}.xlsx` : 'licenses.xlsx'),
  },

  errorLog: {
    list: (token, status = 'open') => request(`/error-log?status=${status}`, { token }),
    resolve: (id, token) => request(`/error-log/${id}/resolve`, { method: 'POST', token }),
    resolveAll: (token) => request('/error-log/resolve-all', { method: 'POST', token }),
  },

  search: {
    query: (token, q) => request(`/search?q=${encodeURIComponent(q)}`, { token }),
  },

  financials: {
    // `from`/`to` are both optional — omit both for the unfiltered,
    // all-time summary; Financials.jsx's period-filter tabs pass both once
    // a period other than "All time" is selected. Dashboard.jsx no longer
    // calls this directly — see dashboard.overview below, which returns the
    // identical current-year-scoped figure as one section of its combined
    // response.
    summary: (token, { from, to } = {}) => request(`/financials/summary${qs({ from, to })}`, { token }),
    cashForecast: (token) => request('/financials/cash-forecast', { token }),
    calibrateBank: (payload, token) => request('/financials/bank-balance/calibrate', { method: 'POST', body: payload, token }),
  },

  // The single combined fetch behind Dashboard.jsx — replaces what used to
  // be up to 8 separate requests (financials summary, settings, two "needs
  // attention" list fetches, four per-module analytics calls) with one.
  // See routes/dashboard.js's own top-of-file note for why this is a real
  // backend cost reduction, not just fewer round-trips.
  dashboard: {
    overview: (token) => request('/dashboard/overview', { token }),
  },

  import: {
    run: (type, csv, commit, token) => request(`/import/${type}`, { method: 'POST', body: { csv, commit }, token }),
  },

  dataReset: {
    run: (confirm, categories, token) => request('/data-reset', { method: 'POST', body: { confirm, categories }, token }),
    before: (before, confirm, dryRun, token) => request('/data-reset/before', { method: 'POST', body: { before, confirm, dryRun }, token }),
  },

  reports: {
    salesPdf: (from, to, token) => openPdf(`/reports/sales/pdf${qs({ from, to })}`, token),
    taxPdf: (from, to, token) => openPdf(`/reports/tax/pdf${qs({ from, to })}`, token),
    expensesPdf: (from, to, token) => openPdf(`/reports/expenses/pdf${qs({ from, to })}`, token),
    profitLossPdf: (from, to, token) => openPdf(`/reports/profit-loss/pdf${qs({ from, to })}`, token),
    bankBalancePdf: (from, to, token) => openPdf(`/reports/bank-balance/pdf${qs({ from, to })}`, token),
    receivablesAging: (asOf, token) => request(`/reports/receivables-aging${qs({ asOf })}`, { token }),
    receivablesAgingPdf: (asOf, token) => openPdf(`/reports/receivables-aging/pdf${qs({ asOf })}`, token),
  },

  emailCenter: {
    templates: (token) => request('/email-center/templates', { token }),
    updateTemplate: (type, payload, token) =>
      request(`/email-center/templates/${type}`, { method: 'PUT', body: payload, token }),
    resetTemplate: (type, token) => request(`/email-center/templates/${type}/reset`, { method: 'POST', token }),
    log: (token, page = 1) => request(`/email-center/log?page=${page}`, { token }),
  },

  inbox: {
    list: (token, { status, q, page, assignee, workflow } = {}) => request(`/inbox${qs({ status, q, page, assignee, workflow })}`, { token }),
    assignees: (token) => request('/inbox/assignees', { token }),
    assign: (id, userId, token) => request(`/inbox/${id}/assign`, { method: 'POST', body: { user_id: userId || null }, token }),
    setWorkflow: (id, workflow, token) => request(`/inbox/${id}/workflow`, { method: 'POST', body: { workflow }, token }),
    unreadCount: (token) => request('/inbox/unread-count', { token }),
    get: (id, token) => request(`/inbox/${id}`, { token }),
    setRead: (id, read, token) => request(`/inbox/${id}/read`, { method: 'POST', body: { read }, token }),
    setArchived: (id, archived, token) => request(`/inbox/${id}/archive`, { method: 'POST', body: { archived }, token }),
    reload: (id, token) => request(`/inbox/${id}/reload`, { method: 'POST', token }),
    setClient: (id, clientId, token) => request(`/inbox/${id}/client`, { method: 'POST', body: { client_id: clientId || null }, token }),
    // payload: { message, to?, cc?, bcc?, subject?, attachments?: [{ filename, content_type, data }] }
    reply: (id, payload, token) => request(`/inbox/${id}/reply`, { method: 'POST', body: payload, token }),
    forward: (id, payload, token) => request(`/inbox/${id}/forward`, { method: 'POST', body: payload, token }),
    compose: (payload, token) => request('/inbox/compose', { method: 'POST', body: payload, token }),
    setSpam: (id, spam, token) => request(`/inbox/${id}/spam`, { method: 'POST', body: { spam }, token }),
    setTrashed: (id, trashed, token) => request(`/inbox/${id}/trash`, { method: 'POST', body: { trashed }, token }),
    deleteForever: (id, token) => request(`/inbox/${id}`, { method: 'DELETE', token }),
    emptyTrash: (token) => request('/inbox/trash', { method: 'DELETE', token }),
    thread: (id, token) => request(`/inbox/${id}/thread`, { token }),
    sentList: (token, { q, page } = {}) => request(`/inbox/sent${qs({ q, page })}`, { token }),
    sentGet: (id, token) => request(`/inbox/sent/${id}`, { token }),
    downloadSentFile: (id, file, token) => downloadFile(`/inbox/sent/${id}/files/${file.id}`, token, file.filename),
    getSignature: (token) => request('/inbox/signature', { token }),
    saveSignature: (signature, token) => request('/inbox/signature', { method: 'PUT', body: { signature }, token }),
    syncStatus: (token) => request('/inbox/sync-status', { token }),
    syncNow: (token) => request('/inbox/sync', { method: 'POST', token }),
    links: (id, token) => request(`/inbox/${id}/links`, { token }),
    sentLinks: (id, token) => request(`/inbox/sent/${id}/links`, { token }),
    addLink: (id, payload, token) => request(`/inbox/${id}/links`, { method: 'POST', body: payload, token }),
    addSentLink: (id, payload, token) => request(`/inbox/sent/${id}/links`, { method: 'POST', body: payload, token }),
    removeLink: (linkId, token) => request(`/inbox/links/${linkId}`, { method: 'DELETE', token }),
    relink: (id, token) => request(`/inbox/${id}/relink`, { method: 'POST', token }),
    suggestions: (id, token) => request(`/inbox/${id}/suggestions`, { token }),
    suggestReply: (id, token) => request(`/inbox/${id}/suggest-reply`, { method: 'POST', token }),
    forEntity: (type, id, token) => request(`/inbox/for/${type}/${id}`, { token }),
    downloadAttachment: (id, att, token) => downloadFile(`/inbox/${id}/attachments/${encodeURIComponent(att.id)}`, token, att.filename),
  },

  campaigns: {
    list: (token, page = 1) => request(`/campaigns?page=${page}`, { token }),
    send: (payload, token) => request('/campaigns', { method: 'POST', body: payload, token }),
    failures: (id, token) => request(`/campaigns/${id}/failures`, { token }),
  },

  facebookPosts: {
    list: (token, page = 1) => request(`/facebook-posts?page=${page}`, { token }),
    options: (token) => request('/facebook-posts/options', { token }),
    generate: (token, payload = {}) => request('/facebook-posts/generate', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/facebook-posts/${id}`, { method: 'PUT', body: payload, token }),
    publish: (id, token) => request(`/facebook-posts/${id}/publish`, { method: 'POST', token }),
    remove: (id, token) => request(`/facebook-posts/${id}`, { method: 'DELETE', token }),
  },

  users: {
    list: (token, { q, page } = {}) => request(`/users${qs({ q, page })}`, { token }),
    get: (id, token) => request(`/users/${id}`, { token }),
    create: (payload, token) => request('/users', { method: 'POST', body: payload, token }),
    update: (id, payload, token) => request(`/users/${id}`, { method: 'PUT', body: payload, token }),
    resetPassword: (id, password, token) =>
      request(`/users/${id}/reset-password`, { method: 'POST', body: { password }, token }),
    reset2fa: (id, token) => request(`/users/${id}/reset-2fa`, { method: 'POST', body: {}, token }),
    remove: (id, token) => request(`/users/${id}`, { method: 'DELETE', token }),
    modules: (token) => request('/users/meta/modules', { token }),
  },

  // Unauthenticated — client-facing quote/invoice links, no bearer token.
  public: {
    getQuote: (publicToken) => request(`/public/quotes/${publicToken}`),
    respondQuote: (publicToken, response) =>
      request(`/public/quotes/${publicToken}/respond`, { method: 'POST', body: { response } }),
    getInvoice: (publicToken) => request(`/public/invoices/${publicToken}`),
    sendEnquiry: (payload) => request('/public/enquiries', { method: 'POST', body: payload }),
    // Card payments through BML Connect (see lib/cardPayments.js on the backend).
    payConfig: () => request('/public/pay/config'),
    payInvoice: (publicToken, amount) => request(`/public/pay/invoice/${publicToken}`, { method: 'POST', body: amount ? { amount } : {} }),
    payReturn: (payToken) => request(`/public/pay/return/${payToken}`, { method: 'POST', body: {} }),
    openQuotePdf: (publicToken) => openPdf(`/public/quotes/${publicToken}/pdf`),
    openInvoicePdf: (publicToken) => openPdf(`/public/invoices/${publicToken}/pdf`),
    // The public marketing site's one combined content fetch — posts,
    // testimonials, services, team and gallery in a single round trip (see
    // routes/public.js's own GET /site).
    getSiteContent: () => request('/public/site'),
  },

  // The staff-side CMS behind the public marketing site (routes/website.js)
  // — six small resources, each following the plain list/create/update/
  // remove shape every other simple resource in this app uses.
  shop: {
    stats: (token) => request('/shop/stats', { token }),
    settings: (token) => request('/shop/settings', { token }),
    saveSettings: (payload, token) => request('/shop/settings', { method: 'PUT', body: payload, token }),
    categories: (token) => request('/shop/categories', { token }),
    createCategory: (payload, token) => request('/shop/categories', { method: 'POST', body: payload, token }),
    updateCategory: (id, payload, token) => request(`/shop/categories/${id}`, { method: 'PUT', body: payload, token }),
    removeCategory: (id, token) => request(`/shop/categories/${id}`, { method: 'DELETE', token }),
    products: (token, { q, category, flag, page } = {}) => request(`/shop/products${qs({ q, category, flag, page })}`, { token }),
    product: (id, token) => request(`/shop/products/${id}`, { token }),
    createProduct: (payload, token) => request('/shop/products', { method: 'POST', body: payload, token }),
    updateProduct: (id, payload, token) => request(`/shop/products/${id}`, { method: 'PUT', body: payload, token }),
    removeProduct: (id, token) => request(`/shop/products/${id}`, { method: 'DELETE', token }),
    addImages: (id, images, token) => request(`/shop/products/${id}/images`, { method: 'POST', body: { images }, token }),
    orderImages: (id, ids, token) => request(`/shop/products/${id}/images/order`, { method: 'PUT', body: { ids }, token }),
    removeImage: (id, imageId, token) => request(`/shop/products/${id}/images/${imageId}`, { method: 'DELETE', token }),
    bulk: (payload, token) => request('/shop/products-bulk', { method: 'POST', body: payload, token }),
    loadStarter: (token) => request('/shop/load-starter', { method: 'POST', body: {}, token }),
    promotions: (token) => request('/shop/promotions', { token }),
    createPromotion: (payload, token) => request('/shop/promotions', { method: 'POST', body: payload, token }),
    updatePromotion: (id, payload, token) => request(`/shop/promotions/${id}`, { method: 'PUT', body: payload, token }),
    removePromotion: (id, token) => request(`/shop/promotions/${id}`, { method: 'DELETE', token }),
    promoEmailPreview: (id, token) => request(`/shop/promotions/${id}/email-preview`, { token }),
    sendPaymentLink: (id, token) => request(`/shop/orders/${id}/send-payment-link`, { method: 'POST', body: {}, token }),
    promoSendEmail: (id, payload, token) => request(`/shop/promotions/${id}/send-email`, { method: 'POST', body: payload, token }),
    orders: (token, { status, q, page } = {}) => request(`/shop/orders${qs({ status, q, page })}`, { token }),
    order: (id, token) => request(`/shop/orders/${id}`, { token }),
    updateOrder: (id, payload, token) => request(`/shop/orders/${id}`, { method: 'PUT', body: payload, token }),
    createInvoice: (id, token) => request(`/shop/orders/${id}/create-invoice`, { method: 'POST', body: {}, token }),
  },
  publicShopSale: () => request('/public/shop/products?sale=1&sort=featured'),
  shopUnsubscribe: (payload) => request('/public/shop/unsubscribe', { method: 'POST', body: payload }),
  publicPromotions: () => request('/public/shop/promotions?main=1'),
  website: {
    enquiries: {
      list: (token, { status } = {}) => request(`/website/enquiries${qs({ status })}`, { token }),
      setStatus: (id, status, token) => request(`/website/enquiries/${id}/status`, { method: 'PUT', body: { status }, token }),
      createClient: (id, token) => request(`/website/enquiries/${id}/create-client`, { method: 'POST', token }),
    },
    posts: {
      list: (token) => request('/website/posts', { token }),
      create: (payload, token) => request('/website/posts', { method: 'POST', body: payload, token }),
      update: (id, payload, token) => request(`/website/posts/${id}`, { method: 'PUT', body: payload, token }),
      remove: (id, token) => request(`/website/posts/${id}`, { method: 'DELETE', token }),
    },
    testimonials: {
      list: (token) => request('/website/testimonials', { token }),
      create: (payload, token) => request('/website/testimonials', { method: 'POST', body: payload, token }),
      update: (id, payload, token) => request(`/website/testimonials/${id}`, { method: 'PUT', body: payload, token }),
      remove: (id, token) => request(`/website/testimonials/${id}`, { method: 'DELETE', token }),
    },
    services: {
      list: (token) => request('/website/services', { token }),
      create: (payload, token) => request('/website/services', { method: 'POST', body: payload, token }),
      update: (id, payload, token) => request(`/website/services/${id}`, { method: 'PUT', body: payload, token }),
      remove: (id, token) => request(`/website/services/${id}`, { method: 'DELETE', token }),
    },
    team: {
      list: (token) => request('/website/team', { token }),
      create: (payload, token) => request('/website/team', { method: 'POST', body: payload, token }),
      update: (id, payload, token) => request(`/website/team/${id}`, { method: 'PUT', body: payload, token }),
      remove: (id, token) => request(`/website/team/${id}`, { method: 'DELETE', token }),
    },
    gallery: {
      list: (token) => request('/website/gallery', { token }),
      create: (payload, token) => request('/website/gallery', { method: 'POST', body: payload, token }),
      update: (id, payload, token) => request(`/website/gallery/${id}`, { method: 'PUT', body: payload, token }),
      remove: (id, token) => request(`/website/gallery/${id}`, { method: 'DELETE', token }),
    },
    videos: {
      list: (token) => request('/website/videos', { token }),
      create: (payload, token) => request('/website/videos', { method: 'POST', body: payload, token }),
      update: (id, payload, token) => request(`/website/videos/${id}`, { method: 'PUT', body: payload, token }),
      remove: (id, token) => request(`/website/videos/${id}`, { method: 'DELETE', token }),
    },
  },

  // The client portal — a client's own login (see routes/clientPortal.js),
  // entirely separate from staff auth above. login/acceptInvite/
  // forgotPassword/resetPassword take no token (same shape as the
  // unauthenticated calls at the top of this object); everything else is
  // gated by the portal's own bearer token, kept by PortalAuthContext, not
  // AuthContext's `token`.
  portal: {
    login: (payload) => request('/portal/login', { method: 'POST', body: payload }),
    acceptInvite: (payload) => request('/portal/accept-invite', { method: 'POST', body: payload }),
    forgotPassword: (email) => request('/portal/forgot-password', { method: 'POST', body: { email } }),
    resetPassword: (token, password) => request('/portal/reset-password', { method: 'POST', body: { token, password } }),
    me: (token) => request('/portal/me', { token }),
    getSettings: (token) => request('/portal/settings', { token }),
    changePassword: (payload, token) => request('/portal/change-password', { method: 'POST', body: payload, token }),

    quotes: {
      list: (token) => request('/portal/quotes', { token }),
      get: (id, token) => request(`/portal/quotes/${id}`, { token }),
      respond: (id, response, token) => request(`/portal/quotes/${id}/respond`, { method: 'POST', body: { response }, token }),
      openPdf: (id, token) => openPdf(`/portal/quotes/${id}/pdf`, token),
    },

    invoices: {
      list: (token) => request('/portal/invoices', { token }),
      get: (id, token) => request(`/portal/invoices/${id}`, { token }),
      openPdf: (id, token) => openPdf(`/portal/invoices/${id}/pdf`, token),
      openReceiptPdf: (id, paymentId, token) => openPdf(`/portal/invoices/${id}/payments/${paymentId}/pdf`, token),
      pay: (id, amount, token) => request(`/portal/invoices/${id}/pay`, { method: 'POST', body: amount ? { amount } : {}, token }),
      uploadPaymentProof: (id, payload, token) =>
        request(`/portal/invoices/${id}/payment-proof`, { method: 'POST', body: payload, token }),
    },

    rejectedPaymentProofs: (token) => request('/portal/payment-proofs/rejected', { token }),

    licenses: {
      list: (token) => request('/portal/licenses', { token }),
      get: (id, token) => request(`/portal/licenses/${id}`, { token }),
    },

    products: {
      list: (token) => request('/portal/products', { token }),
    },

    quoteRequests: {
      list: (token) => request('/portal/quote-requests', { token }),
      create: (payload, token) => request('/portal/quote-requests', { method: 'POST', body: payload, token }),
    },
  },
};
