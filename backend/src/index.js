require('dotenv').config();
const express = require('express');
const compression = require('compression');
const cors = require('cors');
const authRoutes = require('./routes/auth');
const clientsRoutes = require('./routes/clients');
const productsRoutes = require('./routes/products');
const settingsRoutes = require('./routes/settings');
const quotesRoutes = require('./routes/quotes');
const quoteRequestsRoutes = require('./routes/quoteRequests');
const invoicesRoutes = require('./routes/invoices');
const financialsRoutes = require('./routes/financials');
const dashboardRoutes = require('./routes/dashboard');
const expensesRoutes = require('./routes/expenses');
const capitalContributionsRoutes = require('./routes/capitalContributions');
const ownerDrawsRoutes = require('./routes/ownerDraws');
const recurringRoutes = require('./routes/recurring');
const licensesRoutes = require('./routes/licenses');
const publicRoutes = require('./routes/public');
const clientPortalRoutes = require('./routes/clientPortal');
const searchRoutes = require('./routes/search');
const importRoutes = require('./routes/import');
const usersRoutes = require('./routes/users');
const dataResetRoutes = require('./routes/dataReset');
const reportsRoutes = require('./routes/reports');
const emailCenterRoutes = require('./routes/emailCenter');
const campaignsRoutes = require('./routes/campaigns');
const websiteRoutes = require('./routes/website');
const shareholdersRoutes = require('./routes/shareholders');
const dealsRoutes = require('./routes/deals');
const supplierCostsRoutes = require('./routes/supplierCosts');
const supplierInvoicesRoutes = require('./routes/supplierInvoices');
const usdAccountRoutes = require('./routes/usdAccount');
const facebookPostsRoutes = require('./routes/facebookPosts');
const errorLogRoutes = require('./routes/errorLog');
const inboxRoutes = require('./routes/inbox');
const resendWebhook = require('./routes/inboxWebhook');
const cardPaymentRoutes = require('./routes/cardPayments');
require('./lib/mailer').setSendRecorder(require('./lib/sentRecorder').recordAutoSent);
const shopRoutes = require('./routes/shop');
const shopPublicRoutes = require('./routes/shopPublic');
const { recordError } = require('./lib/errorLog');
const { startScheduler } = require('./lib/scheduler');

const app = express();
const PORT = process.env.PORT || 4000;

// Render (and most PaaS) terminate TLS at a proxy, so req.ip is the proxy's
// address unless we trust one hop. The rate limiters in middleware/rateLimit.js
// key on req.ip, so without this they'd bucket every visitor together.
app.set('trust proxy', 1);

// Gzips every response above compression's default 1kb threshold (JSON list
// payloads, PDF downloads, etc.) — the frontend's own static assets already
// get this from Render's CDN, but this Node API service doesn't compress
// its own responses unless told to.
app.use(compression());
// CLIENT_ORIGIN is the main site (also used to build emailed links).
// CORS_EXTRA_ORIGINS (optional, comma-separated) lets another origin call the
// API too, e.g. an old domain whose installed PWA is still open after a move.
const corsOrigins = [
  process.env.CLIENT_ORIGIN || 'http://localhost:5173',
  process.env.SHOP_ORIGIN || 'https://shop.edusolutionsmv.com',
  'http://shop.localhost:5173',
  ...(process.env.CORS_EXTRA_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean),
];
app.use(cors({ origin: corsOrigins }));
// Default 100kb is too small for PUT /api/settings once it carries the
// signature/stamp images (see routes/settings.js) — 2mb comfortably covers
// two base64-encoded 400KB images plus the rest of the settings payload.
// Raised to 8mb once POST /api/portal/invoices/:id/payment-proof (see
// routes/clientPortal.js) needed room for a base64-encoded payment slip —
// a phone photo of a bank transfer receipt routinely runs 2-5MB before
// base64 inflates it by another third, well past the old 2mb ceiling.
// Browser error reports get their own tiny body limit, mounted before the
// big global parser.
app.use('/api/client-errors', express.json({ limit: '32kb' }), errorLogRoutes.intake);
// Resend's inbound-email webhook needs the raw bytes to check its signature.
app.post('/api/webhooks/resend', express.raw({ type: '*/*', limit: '2mb' }), resendWebhook);
app.use(express.json({ limit: '8mb' }));
// BML Connect's payment confirmation webhook (signature-checked in the handler).
app.post('/api/webhooks/bml', cardPaymentRoutes.webhook);

app.get('/api/health', (req, res) => res.json({ ok: true }));
app.use('/api/auth', authRoutes);
app.use('/api/clients', clientsRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/quotes', quotesRoutes);
app.use('/api/quote-requests', quoteRequestsRoutes);
app.use('/api/invoices', invoicesRoutes);
app.use('/api/financials', financialsRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/expenses', expensesRoutes);
app.use('/api/capital-contributions', capitalContributionsRoutes);
app.use('/api/owner-draws', ownerDrawsRoutes);
app.use('/api/recurring-invoices', recurringRoutes);
app.use('/api/licenses', licensesRoutes);
app.use('/api/public/pay', cardPaymentRoutes.publicRouter);
app.use('/api/public/shop', shopPublicRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/shop', shopRoutes);
app.use('/api/portal', clientPortalRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/import', importRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/data-reset', dataResetRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/email-center', emailCenterRoutes);
app.use('/api/inbox', inboxRoutes);
app.use('/api/campaigns', campaignsRoutes);
app.use('/api/website', websiteRoutes);
app.use('/api/shareholders', shareholdersRoutes);
app.use('/api/deals', dealsRoutes);
app.use('/api/supplier-costs', supplierCostsRoutes);
app.use('/api/supplier-invoices', supplierInvoicesRoutes);
app.use('/api/usd-account', usdAccountRoutes);
app.use('/api/facebook-posts', facebookPostsRoutes);
app.use('/api/error-log', errorLogRoutes.admin);

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  console.error(err);
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Request too large' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  // Bad requests from clients or internet scanners (unsupported Content-Encoding,
  // corrupt gzip body, bad charset, ...) are not server faults: answer with their
  // own 4xx status and don't log them as errors or page anyone.
  const status = err && (err.status || err.statusCode);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: 'Bad request' });
  }
  recordError({
    source: 'server',
    message: err && err.message,
    stack: err && err.stack,
    url: `${req.method} ${req.path}`,
    method: req.method,
    userAgent: req.headers['user-agent'],
    userId: req.user && req.user.id,
    userName: req.user && req.user.name,
  });
  res.status(500).json({ error: 'Internal server error' });
});

process.on('uncaughtException', (err) => {
  console.error('uncaughtException', err);
  recordError({ source: 'server', message: `uncaughtException: ${err && err.message}`, stack: err && err.stack });
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection', reason);
  recordError({
    source: 'server',
    message: `unhandledRejection: ${reason && reason.message ? reason.message : reason}`,
    stack: reason && reason.stack,
  });
});

app.listen(PORT, () => {
  console.log(`API listening on http://localhost:${PORT}`);
  startScheduler();
});
