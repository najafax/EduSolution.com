const rateLimit = require('express-rate-limit');

// Shared shape so throttled responses look like every other error the API
// returns ({ error }), rather than express-rate-limit's plain-text default.
function jsonHandler(message) {
  return (req, res) => res.status(429).json({ error: message });
}

const base = {
  standardHeaders: true,
  legacyHeaders: false,
};

// Starting a card payment calls BML and writes a row, so cap it per visitor.
const cardPayLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 20,
  handler: jsonHandler('Too many payment attempts. Please try again in a little while.'),
});

// The return page re-checks the payment with BML a few times while it waits.
const cardReturnLimiter = rateLimit({
  ...base,
  windowMs: 10 * 60 * 1000,
  limit: 60,
  handler: jsonHandler('Please wait a moment and refresh this page.'),
});

// Brute-force protection on password checking. Counts every attempt, not
// just failures — a client hammering login is unusual regardless of outcome.
const loginLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  handler: jsonHandler('Too many login attempts. Please try again in 15 minutes.'),
});

// Second login step. Same budget as the password step: 6-digit codes are only
// safe because guesses are capped.
const mfaLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  handler: jsonHandler('Too many attempts. Please try again in 15 minutes.'),
});

// Unauthenticated browser error reports. Generous enough for a burst from one
// crashing page, small enough that it can't be used to fill the table.
const clientErrorLimiter = rateLimit({
  ...base,
  windowMs: 10 * 60 * 1000,
  limit: 30,
  handler: jsonHandler('Too many error reports.'),
});

// Tighter, because each accepted request sends an email — this is the one
// endpoint an abuser can use to generate outbound mail from your SMTP account.
const forgotPasswordLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 5,
  handler: jsonHandler('Too many password reset requests. Please try again later.'),
});

// Guards against brute-forcing the 32-byte reset token.
const resetPasswordLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 10,
  handler: jsonHandler('Too many attempts. Please request a new reset link.'),
});

// The same four limiters again, scoped to the client portal's own auth
// routes (routes/clientPortal.js) — kept as separate instances (own IP
// buckets) rather than sharing the staff ones above, even though the
// values are identical, so a burst against one surface never eats into the
// other's budget.
const portalLoginLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  handler: jsonHandler('Too many login attempts. Please try again in 15 minutes.'),
});

const portalForgotPasswordLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 5,
  handler: jsonHandler('Too many password reset requests. Please try again later.'),
});

const portalResetPasswordLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 10,
  handler: jsonHandler('Too many attempts. Please request a new reset link.'),
});

// Guards against brute-forcing the invite token the same way
// portalResetPasswordLimiter guards the reset token — a separate instance
// since accepting an invite and resetting a password are different actions
// an abuser could target independently.
const portalAcceptInviteLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 10,
  handler: jsonHandler('Too many attempts. Please request a new invite link.'),
});

// Public quote accept/decline links are unauthenticated writes.
const publicRespondLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 30,
  handler: jsonHandler('Too many attempts. Please try again later.'),
});

// The public website enquiry form is an unauthenticated write that also
// sends an email, so it gets its own tight per-IP bucket.
const enquiryLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 5,
  handler: jsonHandler('Too many requests from this connection. Please try again later or call us.'),
});

// Shop checkout is an unauthenticated write that also sends email.
const shopOrderLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 12,
  handler: jsonHandler('Too many orders from this connection. Please try again later or call us.'),
});

module.exports = {
  shopOrderLimiter,
  cardPayLimiter,
  cardReturnLimiter,
  enquiryLimiter,
  publicRespondLimiter,
  loginLimiter,
  mfaLimiter,
  clientErrorLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  portalLoginLimiter,
  portalForgotPasswordLimiter,
  portalResetPasswordLimiter,
  portalAcceptInviteLimiter,
};
