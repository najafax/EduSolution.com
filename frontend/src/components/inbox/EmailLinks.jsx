import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { XIcon } from '../icons';

// The documents an email belongs to (invoice, quote, shop order, client),
// found automatically from the thread, document numbers, PO numbers and the
// sender's address. Staff can remove a wrong match or add one by hand.
const METHOD_HINT = {
  thread: 'same conversation',
  number: 'document number in the email',
  po: 'PO number in the email',
  address: 'sender is this client',
  manual: 'linked by hand',
  app: 'sent from this document',
};
const TYPE_LABEL = { invoice: 'Invoice', quote: 'Quote', shop_order: 'Shop order', client: 'Client' };

function target(l) {
  if (l.type === 'client') return `/clients?q=${encodeURIComponent(l.label || '')}`;
  return l.path || '/';
}

function money(n) {
  return Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export default function EmailLinks({ direction, id, token, canManage, onChange }) {
  const [links, setLinks] = useState([]);
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    const req = direction === 'out' ? api.inbox.sentLinks(id, token) : api.inbox.links(id, token);
    return req.then((r) => setLinks(r.links || [])).catch(() => setLinks([]));
  }, [direction, id, token]);

  useEffect(() => {
    setAdding(false);
    setQ('');
    setError('');
    load();
  }, [load]);

  useEffect(() => {
    if (!adding || q.trim().length < 2) {
      setResults([]);
      return undefined;
    }
    const t = setTimeout(() => {
      api.search
        .query(token, q.trim())
        .then((r) => {
          setResults([
            ...(r.invoices || []).map((x) => ({ type: 'invoice', id: x.id, label: `Invoice ${x.number}`, sub: x.client_name })),
            ...(r.quotes || []).map((x) => ({ type: 'quote', id: x.id, label: `Quote ${x.number}`, sub: x.client_name })),
            ...(r.clients || []).map((x) => ({ type: 'client', id: x.id, label: x.name, sub: 'Client' })),
          ]);
        })
        .catch(() => setResults([]));
    }, 250);
    return () => clearTimeout(t);
  }, [adding, q, token]);

  async function add(item) {
    setError('');
    try {
      const fn = direction === 'out' ? api.inbox.addSentLink : api.inbox.addLink;
      const r = await fn(id, { entity_type: item.type, entity_id: item.id }, token);
      setLinks(r.links || []);
      setAdding(false);
      setQ('');
      onChange?.();
    } catch (err) {
      setError(err.message);
    }
  }

  async function remove(l) {
    setError('');
    try {
      await api.inbox.removeLink(l.link_id, token);
      setLinks((prev) => prev.filter((x) => x.link_id !== l.link_id));
      onChange?.();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Related</span>
        {links
          .filter((l) => l.type !== 'client')
          .map((l) => (
            <span
              key={l.link_id}
              title={`${METHOD_HINT[l.method] || l.method}${l.status ? ` · ${l.status}` : ''}`}
              className="inline-flex items-center gap-1 rounded-full bg-lagoon-50 py-1 pl-3 pr-1.5 font-medium text-lagoon-700 dark:bg-lagoon-950 dark:text-lagoon-300"
            >
              <Link to={target(l)} className="hover:underline">
                {TYPE_LABEL[l.type]} {l.label}
              </Link>
              {l.type === 'invoice' && l.balance_due > 0 && <span className="text-xs text-amber-700 dark:text-amber-300">· {money(l.balance_due)} due</span>}
              {l.type === 'invoice' && l.po_number && <span className="text-xs text-slate-500 dark:text-slate-400">· PO {l.po_number}</span>}
              {canManage && (
                <button type="button" aria-label={`Remove link to ${l.label}`} onClick={() => remove(l)} className="rounded-full p-1 hover:bg-lagoon-100 dark:hover:bg-lagoon-900">
                  <XIcon width="12" height="12" />
                </button>
              )}
            </span>
          ))}
        {links.filter((l) => l.type !== 'client').length === 0 && <span className="text-slate-500 dark:text-slate-400">No invoice or quote linked</span>}
        {canManage && !adding && (
          <button type="button" onClick={() => setAdding(true)} className="font-medium text-lagoon-700 hover:underline dark:text-lagoon-300">
            + Link a document
          </button>
        )}
      </div>
      {adding && (
        <div className="mt-2 rounded-2xl border border-slate-200 p-3 dark:border-slate-700">
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Invoice or quote number, or client name"
            className="w-full rounded-xl border border-slate-300 px-3 py-2 text-base dark:border-slate-600 dark:bg-slate-900 dark:text-white"
          />
          {results.length > 0 && (
            <ul className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
              {results.map((r) => (
                <li key={`${r.type}-${r.id}`}>
                  <button type="button" onClick={() => add(r)} className="flex w-full items-center justify-between gap-3 py-2 text-left text-sm hover:text-lagoon-700 dark:hover:text-lagoon-300">
                    <span className="font-medium">{r.label}</span>
                    <span className="truncate text-xs text-slate-500 dark:text-slate-400">{r.sub}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button type="button" onClick={() => setAdding(false)} className="mt-2 text-sm text-slate-600 hover:underline dark:text-slate-300">
            Cancel
          </button>
        </div>
      )}
      {error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
