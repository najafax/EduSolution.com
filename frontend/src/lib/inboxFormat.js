// Small display helpers shared by the Inbox page and its compose modal.

// Times are stored as UTC "YYYY-MM-DD HH:MM:SS"; show them in Maldives time.
export function when(sqlTime, { short = false } = {}) {
  if (!sqlTime) return '';
  const d = new Date(`${sqlTime.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return sqlTime;
  const opts = short
    ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }
    : { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
  return d.toLocaleString('en-GB', { timeZone: 'Indian/Maldives', ...opts });
}

export function senderLabel(m) {
  return m.from_name || m.from_email || 'Unknown sender';
}

export function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Mirrors backend/src/lib/outbox.js, so a too-big attachment is refused
// before it is uploaded rather than only after a round trip.
export const MAX_ATTACH_FILES = 10;
export const MAX_ATTACH_BYTES = 5 * 1024 * 1024;

// A File -> { filename, content_type, data (base64), size }.
export function readAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read "${file.name}"`));
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve({
        filename: file.name,
        content_type: file.type || 'application/octet-stream',
        data: result.slice(result.indexOf(',') + 1),
        size: file.size,
      });
    };
    reader.readAsDataURL(file);
  });
}

// Sent-folder label for mail the app sent by itself (anything that is not a
// message typed in the Inbox). Mirrors the type names in routes/emailCenter.js.
const AUTO_LABELS = {
  auto: 'Automatic',
  quote_send: 'Quote',
  invoice_send: 'Invoice',
  invoice_remind: 'Payment reminder',
  receipt_send: 'Receipt',
  license_remind: 'Licence reminder',
  license_renewal_confirm: 'Licence renewal',
  portal_invite: 'Portal invite',
  overdue_reminder_soft: 'Overdue reminder',
  overdue_reminder_firm: 'Overdue reminder',
  overdue_reminder_final: 'Final notice',
  overdue_reminder: 'Overdue reminder',
  license_expiry_alert: 'Licence expiry alert',
  campaign: 'Campaign',
  shop_promo: 'Shop sale email',
  shop_order_payment: 'Shop payment link',
  shareholder_daily_earnings: 'Daily earnings report',
};

export function autoLabel(kind) {
  if (!kind || ['compose', 'reply', 'forward'].includes(kind)) return '';
  return AUTO_LABELS[kind] || 'Automatic';
}

// Avatar colours (light + dark), picked from the sender so one person always
// gets the same one.
const AVATARS = [
  'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300',
  'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300',
  'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300',
];
export function avatarClass(key) {
  let h = 0;
  for (const c of String(key || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATARS[h % AVATARS.length];
}

export function initials(name) {
  const parts = String(name || '?').replace(/^To:\s*/, '').replace(/[<>@].*$/, '').trim().split(/\s+/).filter(Boolean);
  return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

// "Today" / "Yesterday" / "Earlier this week" / "Earlier" for list headings,
// by the Maldives calendar day.
export function dayGroup(sqlTime) {
  if (!sqlTime) return 'Earlier';
  const d = new Date(`${sqlTime.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return 'Earlier';
  const day = (x) => x.toLocaleDateString('en-CA', { timeZone: 'Indian/Maldives' });
  const now = new Date();
  if (day(d) === day(now)) return 'Today';
  if (day(d) === day(new Date(now.getTime() - 86400000))) return 'Yesterday';
  if (now.getTime() - d.getTime() < 7 * 86400000) return 'This week';
  return 'Earlier';
}
