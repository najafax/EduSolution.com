import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import Accordion from './Accordion';
import { api } from '../lib/api';
import { useAuth } from '../context/AuthContext';

// "Emails" section on an invoice / quote page: what the client wrote, what was
// sent back (from the Inbox or from Gmail), and the automatic mails the app sent.
const DIR = {
  in: { label: 'Received', cls: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200' },
  out: { label: 'Sent', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200' },
  auto: { label: 'Automatic', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
};

export default function LinkedEmails({ type, id }) {
  const { token, can } = useAuth();
  const allowed = can('email_center', 'view');
  const [items, setItems] = useState(null);

  useEffect(() => {
    if (!allowed || !id) return;
    api.inbox.forEntity(type, id, token).then((r) => setItems(r.items || [])).catch(() => setItems([]));
  }, [allowed, type, id, token]);

  if (!allowed || items === null) return null;
  if (items.length === 0) return null;

  return (
    <Accordion title={`Emails (${items.length})`} defaultOpen={false}>
      <ul className="-my-3 divide-y divide-slate-100 dark:divide-slate-800">
        {items.map((m) => {
          const d = DIR[m.direction];
          const row = (
            <div className="flex flex-wrap items-center gap-2 py-3 text-sm">
              <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${d.cls}`}>{d.label}</span>
              <span className="font-medium text-slate-900 dark:text-white">{m.subject || '(no subject)'}</span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {m.direction === 'in' ? `from ${m.who}` : `by ${m.who}${m.to ? ` to ${m.to}` : ''}`} · {String(m.at).slice(0, 16)}
              </span>
              {m.snippet && <p className="w-full truncate text-xs text-slate-500 dark:text-slate-400">{m.snippet}</p>}
            </div>
          );
          return (
            <li key={`${m.direction}-${m.id}`}>
              {m.direction === 'auto' ? row : <Link to={`/inbox?open=${m.direction}:${m.id}`} className="block hover:bg-slate-50 dark:hover:bg-slate-800/50">{row}</Link>}
            </li>
          );
        })}
      </ul>
    </Accordion>
  );
}
