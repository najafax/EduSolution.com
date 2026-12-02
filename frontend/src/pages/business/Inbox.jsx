import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PageToolbar from '../../components/PageToolbar';
import StatusFilterChips from '../../components/StatusFilterChips';
import SearchInput from '../../components/SearchInput';
import SearchableSelect from '../../components/SearchableSelect';
import Pagination from '../../components/Pagination';
import EmptyState from '../../components/EmptyState';
import ComposeModal, { ComposeForm } from '../../components/inbox/ComposeModal';
import SignatureModal from '../../components/inbox/SignatureModal';
import EmailLinks from '../../components/inbox/EmailLinks';
import PageMenu from '../../components/PageMenu';
import { AlertTriangleIcon, InboxIcon, MailIcon, PaperclipIcon, PencilIcon, PlusIcon, SendIcon, TrashIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useDebouncedValue } from '../../lib/useDebouncedValue';
import { useConfirm } from '../../lib/useConfirm';
import { autoLabel, avatarClass, dayGroup, formatSize, initials, senderLabel, when } from '../../lib/inboxFormat';

// The in-app mailbox for info@edusolutionsmv.com. Resend receives the mail and
// posts it to the backend (routes/inboxWebhook.js); staff read it here, reply,
// write new messages, forward, and find what they sent in the Sent folder.
// List on the left, the open message on the right from `lg` up; on a phone it
// is the list, then the message with a Back button. Gated on the email_center
// module, like the rest of the email area.

const EMPTY_TEXT = {
  inbox: 'Replies from clients to info@edusolutionsmv.com will appear here.',
  unread: 'No unread messages.',
  sent: 'Messages you send from here will be kept in this folder.',
  archived: 'Nothing archived.',
  spam: 'No spam.',
  trash: 'Trash is empty. Messages here are removed for good after 30 days.',
};

// Filter chips that the server applies (the rest are done on the loaded page).
const FILTER_PARAMS = {
  mine: { assignee: 'me' },
  none: { assignee: 'none' },
  waiting: { workflow: 'waiting_client' },
  resolved: { workflow: 'resolved' },
};
const WORKFLOW_LABEL = { open: 'Open', waiting_client: 'Waiting on client', resolved: 'Resolved' };

const actionBtn =
  'min-h-9 rounded-full border border-slate-300 px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800';
const primaryBtn =
  'min-h-9 rounded-full bg-slate-900 px-4 text-sm font-semibold text-white hover:bg-slate-800 dark:bg-lagoon-600 dark:hover:bg-lagoon-500';

export default function Inbox() {
  const { token, can } = useAuth();
  const { toast } = useToast();
  const { confirm, confirmDialog } = useConfirm();
  const canView = can('email_center', 'view');
  const canManage = can('email_center', 'manage');

  const [status, setStatus] = useState('inbox');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search);
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [thread, setThread] = useState([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [showHtml, setShowHtml] = useState(false);
  const [clients, setClients] = useState(null);
  const [linking, setLinking] = useState(false);

  const [compose, setCompose] = useState(null); // { mode, original } while the compose modal is open
  const [signature, setSignature] = useState('');
  const [signatureOpen, setSignatureOpen] = useState(false);

  const isSent = status === 'sent';
  const [filter, setFilter] = useState('all');
  const [assignees, setAssignees] = useState([]);
  const [inline, setInline] = useState(null); // { mode: 'reply' | 'replyAll' } while the inline reply editor is open
  const [statement, setStatement] = useState(null);

  // Gmail sync status, and links from other pages (/inbox?open=in:12 or out:7).
  const [sync, setSync] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const pendingOpen = useRef(
    (() => {
      const m = /^(in|out):(\d+)$/.exec(searchParams.get('open') || '');
      return m ? { dir: m[1], id: Number(m[2]) } : null;
    })(),
  );

  const load = useCallback(() => {
    const req = isSent
      ? api.inbox.sentList(token, { q: debouncedSearch, page })
      : api.inbox.list(token, { status, q: debouncedSearch, page, ...FILTER_PARAMS[filter] });
    return req
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [token, status, isSent, debouncedSearch, page, filter]);

  useEffect(() => {
    if (canView) load();
  }, [canView, load]);

  useEffect(() => setPage(1), [status, debouncedSearch, filter]);

  // The inline editor belongs to one open message.
  useEffect(() => setInline(null), [selectedId, status]);

  useEffect(() => {
    if (canManage) api.inbox.assignees(token).then((r) => setAssignees(r.assignees || [])).catch(() => {});
  }, [canManage, token]);

  // Switching folder closes whatever was open (it may not exist in the new one).
  useEffect(() => {
    setSelectedId(null);
    setDetail(null);
    setThread([]);
  }, [status]);

  useEffect(() => {
    const p = pendingOpen.current;
    if (!p || !canView) return;
    if (p.dir === 'out' && status !== 'sent') return setStatus('sent');
    if (p.dir === 'in' && status === 'sent') return setStatus('inbox');
    // Deferred so the "folder changed, close the open message" effect (and
    // React's dev double-run of effects) cannot clear the message right after.
    const t = setTimeout(() => {
      pendingOpen.current = null;
      setSearchParams({}, { replace: true });
      openMessage(p.id);
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, canView]);

  useEffect(() => {
    if (!canView) return;
    api.inbox.syncStatus(token).then(setSync).catch(() => {});
  }, [canView, token, data]);

  async function syncNow() {
    setSyncing(true);
    try {
      const r = await api.inbox.syncNow(token);
      setSync(r);
      if (r.result && r.result.added) toast(`${r.result.added} new message${r.result.added === 1 ? '' : 's'} from Gmail.`, { type: 'success' });
      load();
    } catch (err) {
      toast(err.message, { type: 'error' });
    } finally {
      setSyncing(false);
    }
  }

  useEffect(() => {
    if (canView) api.inbox.getSignature(token).then((r) => setSignature(r.signature || '')).catch(() => {});
  }, [canView, token]);

  // Pick up new mail without a manual refresh (a light poll while the tab is open).
  useEffect(() => {
    if (!canView) return undefined;
    const t = setInterval(() => {
      if (!document.hidden) load();
    }, 60000);
    return () => clearInterval(t);
  }, [canView, load]);

  function closeDetail() {
    setSelectedId(null);
    setDetail(null);
    setThread([]);
  }

  async function openMessage(id) {
    setSelectedId(id);
    setDetail(null);
    setThread([]);
    setShowHtml(false);
    setLinking(false);
    setDetailLoading(true);
    try {
      if (isSent) {
        const { message } = await api.inbox.sentGet(id, token);
        setDetail(message);
      } else {
        const { message } = await api.inbox.get(id, token);
        setDetail(message);
        setData((d) => d && { ...d, messages: d.messages.map((m) => (m.id === id ? { ...m, is_read: true } : m)) });
        api.inbox.unreadCount(token).then(({ count }) => setData((d) => d && { ...d, unread: count })).catch(() => {});
        api.inbox.thread(id, token).then((r) => setThread(r.items || [])).catch(() => {});
      }
    } catch (err) {
      setError(err.message);
      setSelectedId(null);
    } finally {
      setDetailLoading(false);
    }
  }

  async function run(fn, okText) {
    try {
      const res = await fn();
      if (okText) toast(okText, { type: 'success' });
      return res;
    } catch (err) {
      toast(err.message, { type: 'error' });
      return null;
    }
  }

  function applyUpdate(message) {
    setDetail(message);
    load();
  }

  async function changeAssignee(value) {
    const res = await run(() => api.inbox.assign(detail.id, value ? Number(value) : null, token), value ? 'Assigned.' : 'Unassigned.');
    if (res) applyUpdate(res.message);
  }

  async function changeWorkflow(value) {
    const res = await run(() => api.inbox.setWorkflow(detail.id, value, token));
    if (res) applyUpdate(res.message);
  }

  async function toggleRead() {
    const res = await run(() => api.inbox.setRead(detail.id, !detail.is_read, token));
    if (res) applyUpdate(res.message);
  }

  async function moveOut(fn, okText) {
    const res = await run(fn, okText);
    if (res) {
      closeDetail();
      load();
    }
  }

  const toggleArchive = () =>
    moveOut(() => api.inbox.setArchived(detail.id, !detail.archived, token), detail.archived ? 'Moved back to inbox.' : 'Archived.');
  const toggleSpam = () =>
    moveOut(() => api.inbox.setSpam(detail.id, !detail.spam, token), detail.spam ? 'Moved back to inbox.' : 'Marked as spam.');
  const toggleTrash = () =>
    moveOut(() => api.inbox.setTrashed(detail.id, !detail.trashed, token), detail.trashed ? 'Restored.' : 'Moved to trash.');

  async function deleteForever() {
    const ok = await confirm({
      title: 'Delete forever?',
      message: 'This message will be removed permanently and cannot be recovered.',
      confirmLabel: 'Delete forever',
    });
    if (ok) moveOut(() => api.inbox.deleteForever(detail.id, token), 'Deleted.');
  }

  async function emptyTrash() {
    const ok = await confirm({
      title: 'Empty trash?',
      message: `All ${data ? data.total : ''} messages in trash will be removed permanently and cannot be recovered.`,
      confirmLabel: 'Empty trash',
    });
    if (ok) moveOut(() => api.inbox.emptyTrash(token), 'Trash emptied.');
  }

  async function reload() {
    const res = await run(() => api.inbox.reload(detail.id, token));
    if (res) applyUpdate(res.message);
  }

  async function startLinking() {
    setLinking(true);
    if (!clients) {
      try {
        const { clients: list } = await api.clients.list(token);
        setClients(list);
      } catch (err) {
        toast(err.message, { type: 'error' });
        setLinking(false);
      }
    }
  }

  async function linkClient(clientId) {
    const res = await run(() => api.inbox.setClient(detail.id, clientId, token), 'Client updated.');
    if (res) {
      setLinking(false);
      applyUpdate(res.message);
    }
  }

  function handleSent(mode) {
    toast(mode === 'forward' ? 'Message forwarded.' : mode === 'compose' ? 'Message sent.' : 'Reply sent.', { type: 'success' });
    load();
    setInline(null);
    if (detail && !isSent && (mode === 'reply' || mode === 'replyAll')) {
      api.inbox.get(detail.id, token).then((r) => setDetail(r.message)).catch(() => {});
      api.inbox.thread(detail.id, token).then((r) => setThread(r.items || [])).catch(() => {});
    }
  }

  // Client panel: balance and unpaid invoices for the linked client (needs the
  // same grants as the statement route; silently skipped without them).
  const clientIdForPanel = detail && !isSent ? detail.client_id : null;
  const canSeeStatement = can('clients', 'view') && can('invoices', 'view');
  useEffect(() => {
    setStatement(null);
    if (!clientIdForPanel || !canSeeStatement) return;
    let live = true;
    api.clients.statement(clientIdForPanel, token).then((r) => live && setStatement(r.statement)).catch(() => {});
    return () => {
      live = false;
    };
  }, [clientIdForPanel, canSeeStatement, token]);

  if (!canView) {
    return <div className="px-4 py-10 text-slate-600 dark:text-slate-300 sm:px-6">You don't have permission to view this page.</div>;
  }


  const messages = data ? data.messages : [];
  const clientOptions = (clients || []).map((c) => ({ value: c.id, label: c.name, sublabel: c.email }));
  const unread = data && data.unread !== undefined ? data.unread : 0;
  const earlier = thread.filter((t) => !(t.direction === 'in' && detail && t.id === detail.id));

  const FOLDERS = [
    { value: 'inbox', label: 'Inbox', icon: InboxIcon, count: unread },
    { value: 'unread', label: 'Unread', icon: MailIcon },
    { value: 'sent', label: 'Sent', icon: SendIcon },
    { value: 'archived', label: 'Archived', icon: ArchiveGlyph },
    { value: 'spam', label: 'Spam', icon: AlertTriangleIcon, count: data && data.spam > 0 ? data.spam : 0 },
    { value: 'trash', label: 'Trash', icon: TrashIcon },
  ];
  const FILTERS = [
    ['all', 'All'],
    ['unread', 'Unread'],
    ['mine', data && data.mine > 0 ? `Mine (${data.mine})` : 'Mine'],
    ['none', data && data.unassigned > 0 ? `Unassigned (${data.unassigned})` : 'Unassigned'],
    ['waiting', 'Waiting on client'],
    ['resolved', 'Resolved'],
  ];
  const shown = messages.filter((m) => filter !== 'unread' || !m.is_read);

  const iconBtn =
    'grid h-9 w-9 place-items-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white';

  function MessageToolbar() {
    return (
      <div className="flex flex-wrap items-center gap-1 border-b border-slate-100 px-3 py-2 dark:border-slate-800">
        <button type="button" onClick={closeDetail} className="rounded-xl px-2 py-1.5 text-sm font-semibold text-lagoon-700 hover:bg-slate-100 dark:text-lagoon-300 dark:hover:bg-slate-800 lg:hidden">
          ‹ Back
        </button>
        {canManage && !isSent && detail && (
          <>
            {!detail.trashed && !detail.spam && (
              <button type="button" onClick={toggleArchive} className={iconBtn} title={detail.archived ? 'Move to inbox' : 'Archive'} aria-label={detail.archived ? 'Move to inbox' : 'Archive'}>
                <ArchiveGlyph width="18" height="18" />
              </button>
            )}
            {!detail.trashed && (
              <button type="button" onClick={toggleSpam} className={iconBtn} title={detail.spam ? 'Not spam' : 'Mark as spam'} aria-label={detail.spam ? 'Not spam' : 'Mark as spam'}>
                <AlertTriangleIcon width="18" height="18" />
              </button>
            )}
            <button type="button" onClick={toggleTrash} className={iconBtn} title={detail.trashed ? 'Restore' : 'Move to trash'} aria-label={detail.trashed ? 'Restore' : 'Move to trash'}>
              <TrashIcon width="18" height="18" />
            </button>
            <button type="button" onClick={toggleRead} className={iconBtn} title={detail.is_read ? 'Mark unread' : 'Mark read'} aria-label={detail.is_read ? 'Mark unread' : 'Mark read'}>
              <MailIcon width="18" height="18" />
            </button>
            {detail.trashed && (
              <button type="button" onClick={deleteForever} className="ml-1 rounded-xl px-2 py-1.5 text-sm font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950">
                Delete forever
              </button>
            )}
          </>
        )}
        {canManage && detail && (
          <button type="button" onClick={() => setCompose({ mode: 'forward', original: detail })} className="ml-auto rounded-xl px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
            Forward
          </button>
        )}
      </div>
    );
  }

  const attachmentList = (items, download) =>
    items.length > 0 && (
      <ul className="mt-5 flex flex-wrap gap-2">
        {items.map((a) => (
          <li key={a.id}>
            <button type="button" onClick={() => run(() => download(a))} className="flex items-center gap-2.5 rounded-xl border border-slate-200 px-3 py-2 text-left text-sm hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
              <PaperclipIcon width="16" height="16" />
              <span>
                <span className="block max-w-[14rem] truncate font-medium text-slate-900 dark:text-white">{a.filename}</span>
                {a.size > 0 && <span className="text-xs text-slate-500 dark:text-slate-400">{formatSize(a.size)}</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
    );

  const balance = statement ? statement.closingBalance : null;
  const money = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  return (
    <div className="px-4 py-6 sm:px-6 lg:px-8">
      <PageToolbar
        title="Inbox"
        actions={
          canManage && (
            <>
              <PageMenu items={[{ label: 'Email signature', icon: PencilIcon, onClick: () => setSignatureOpen(true) }]} />
              <button
                type="button"
                onClick={() => setCompose({ mode: 'compose' })}
                className="flex min-h-9 items-center gap-1.5 rounded-full bg-slate-900 px-4 text-sm font-semibold text-white hover:bg-slate-800 dark:bg-lagoon-600 dark:hover:bg-lagoon-500"
              >
                <PlusIcon width="16" height="16" />
                New message
              </button>
            </>
          )
        }
      />

      {error && <p className="mt-4 text-sm text-red-600 dark:text-red-400">{error}</p>}

      {sync && sync.configured && (
        <div
          className={`mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl px-4 py-2 text-sm ${
            sync.status === 'ok'
              ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200'
              : sync.status === 'needs_reconnect'
                ? 'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
                : sync.status === 'error'
                  ? 'bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-200'
                  : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
          }`}
        >
          <span>
            {sync.status === 'ok' && `● Synced with Gmail${sync.last_sync_at ? ` · last check ${when(sync.last_sync_at, { short: true })}` : ''}`}
            {sync.status === 'needs_reconnect' && 'Gmail is connected for sending only. To show Gmail Inbox and Sent mail here, reconnect Gmail with read access (the server needs a new Gmail refresh token that includes the gmail.readonly permission).'}
            {sync.status === 'error' && `Gmail sync problem: ${sync.error}`}
            {!sync.status && 'Gmail sync has not run yet.'}
          </span>
          {canManage && (
            <button type="button" onClick={syncNow} disabled={syncing} className="font-medium underline disabled:opacity-60">
              {syncing ? 'Checking…' : 'Sync now'}
            </button>
          )}
        </div>
      )}

      <div className="mt-4 grid grid-cols-1 overflow-hidden rounded-3xl bg-white dark:border dark:border-slate-700 dark:bg-slate-900 lg:h-[calc(100dvh-11rem)] lg:min-h-[560px] lg:grid-cols-[190px_minmax(0,340px)_minmax(0,1fr)] xl:grid-cols-[200px_360px_minmax(0,1fr)_270px]">
        {/* ---------- folders ---------- */}
        <nav aria-label="Folders" className="hidden min-w-0 flex-col gap-0.5 overflow-y-auto border-r border-slate-100 p-3 dark:border-slate-800 lg:flex">
          {FOLDERS.map((f) => {
            const Icon = f.icon;
            const on = f.value === status;
            return (
              <button
                key={f.value}
                type="button"
                onClick={() => setStatus(f.value)}
                aria-current={on ? 'true' : undefined}
                className={`flex items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium ${
                  on ? 'bg-lagoon-50 text-lagoon-700 dark:bg-lagoon-950 dark:text-lagoon-300' : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Icon width="18" height="18" className="shrink-0" />
                <span>{f.label}</span>
                {f.count > 0 && <span className="ml-auto text-xs font-semibold tabular-nums">{f.count}</span>}
              </button>
            );
          })}
          {sync && sync.configured && sync.status === 'ok' && (
            <p className="mt-auto flex items-center gap-2 px-3 pt-4 text-xs text-slate-500 dark:text-slate-400">
              <span className="h-2 w-2 rounded-full bg-emerald-500" /> Gmail synced
            </p>
          )}
        </nav>

        {/* ---------- list ---------- */}
        <section aria-label="Messages" className={`min-h-0 min-w-0 flex-col border-r border-slate-100 dark:border-slate-800 ${selectedId ? 'hidden lg:flex' : 'flex'}`}>
          <div className="flex flex-col gap-2.5 px-3.5 pb-2 pt-3.5">
            <div className="lg:hidden">
              <StatusFilterChips options={FOLDERS.map((f) => ({ value: f.value, label: f.count > 0 ? `${f.label} (${f.count})` : f.label }))} value={status} onChange={setStatus} />
            </div>
            <SearchInput value={search} onChange={setSearch} placeholder="Search mail or clients" />
            {!isSent && <div className="flex gap-1.5 overflow-x-auto">
              {FILTERS.map(([k, l]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilter(k)}
                  aria-pressed={filter === k}
                  className={`whitespace-nowrap rounded-full border px-3 py-1 text-[13px] font-medium ${
                    filter === k ? 'border-transparent bg-lagoon-50 text-lagoon-700 dark:bg-lagoon-950 dark:text-lagoon-300' : 'border-slate-200 text-slate-500 dark:border-slate-700 dark:text-slate-400'
                  }`}
                >
                  {l}
                </button>
              ))}
            </div>}
          </div>
          {status === 'trash' && canManage && data && data.total > 0 && (
            <div className="mx-3.5 mb-2 flex items-center justify-between rounded-xl bg-slate-100 px-3 py-2 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              <span>Deleted after 30 days.</span>
              <button type="button" onClick={emptyTrash} className="font-semibold text-red-600 hover:underline dark:text-red-400">
                Empty trash
              </button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading ? (
              <p className="px-5 py-10 text-center text-sm text-slate-500 dark:text-slate-400">Loading…</p>
            ) : shown.length === 0 ? (
              <EmptyState
                icon={<MailIcon />}
                title={debouncedSearch ? 'No messages match your search' : filter !== 'all' ? 'No messages match this filter' : status === 'inbox' ? 'No messages yet' : 'Nothing here'}
                message={debouncedSearch || filter !== 'all' ? undefined : EMPTY_TEXT[status]}
              />
            ) : (
              <ul>
                {shown.map((m, i) => {
                  const when0 = isSent ? m.created_at : m.received_at;
                  const group = dayGroup(when0);
                  const showGroup = i === 0 || dayGroup(isSent ? shown[i - 1].created_at : shown[i - 1].received_at) !== group;
                  const active = m.id === selectedId;
                  const read = isSent || m.is_read;
                  const who = isSent ? m.to_emails : senderLabel(m);
                  return (
                    <li key={m.id}>
                      {showGroup && <div className="px-4 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">{group}</div>}
                      <button
                        type="button"
                        onClick={() => openMessage(m.id)}
                        aria-current={active ? 'true' : undefined}
                        className={`grid w-full grid-cols-[36px_minmax(0,1fr)_auto] gap-x-2.5 border-l-[3px] px-3.5 py-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-800 ${
                          active ? 'border-lagoon-600 bg-lagoon-50/60 dark:bg-slate-800' : 'border-transparent'
                        }`}
                      >
                        <span className={`row-span-3 grid h-9 w-9 place-items-center rounded-full text-[13px] font-semibold ${avatarClass(who)}`}>{initials(who)}</span>
                        <span className={`truncate text-sm ${read ? 'text-slate-700 dark:text-slate-300' : 'font-bold text-slate-900 dark:text-white'}`}>
                          {!read && <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-lagoon-600 align-middle" aria-label="Unread" />}
                          {isSent ? `To: ${who}` : who}
                        </span>
                        <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">{when(when0, { short: true })}</span>
                        <span className={`col-span-2 truncate text-sm ${read ? 'text-slate-600 dark:text-slate-400' : 'font-semibold text-slate-800 dark:text-slate-200'}`}>{m.subject || '(no subject)'}</span>
                        <span className="col-span-2 truncate text-[13px] text-slate-500 dark:text-slate-400">{(m.snippet || '').replace(/\s+/g, ' ')}</span>
                        {(m.client_name || m.attachment_count > 0 || m.replied_at || m.assigned_to_name || (!isSent && m.workflow && m.workflow !== 'open') || (isSent && autoLabel(m.kind))) && (
                          <span className="col-span-2 mt-1 flex flex-wrap items-center gap-1.5">
                            {!isSent && m.workflow === 'waiting_client' && <span className="rounded-full bg-amber-50 px-2 py-px text-[11px] font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300">Waiting on client</span>}
                            {!isSent && m.workflow === 'resolved' && <span className="rounded-full bg-emerald-50 px-2 py-px text-[11px] font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">Resolved</span>}
                            {!isSent && m.assigned_to_name && <span className="rounded-full bg-slate-100 px-2 py-px text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">{m.assigned_to_name}</span>}
                            {m.client_name && <span className="rounded-full bg-lagoon-50 px-2 py-px text-[11px] font-semibold text-lagoon-700 dark:bg-lagoon-950 dark:text-lagoon-300">{m.client_name}</span>}
                            {isSent && autoLabel(m.kind) && <span className="rounded-full bg-slate-100 px-2 py-px text-[11px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">{autoLabel(m.kind)}</span>}
                            {m.attachment_count > 0 && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                                <PaperclipIcon width="12" height="12" /> {m.attachment_count}
                              </span>
                            )}
                            {m.replied_at && <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">Replied</span>}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {data && data.totalPages > 1 && (
            <div className="border-t border-slate-100 px-3 py-1 dark:border-slate-800">
              <Pagination page={data.page} totalPages={data.totalPages} onChange={setPage} />
            </div>
          )}
        </section>

        {/* ---------- open message ---------- */}
        <section aria-label="Message" className={`min-h-0 min-w-0 flex-col xl:border-r xl:border-slate-100 xl:dark:border-slate-800 ${selectedId ? 'flex' : 'hidden lg:flex'}`}>
          {!selectedId ? (
            <EmptyState icon={<MailIcon />} title="Select a message" message="Pick a message on the left to read it." />
          ) : detailLoading || !detail ? (
            <>
              <MessageToolbar />
              <p className="px-5 py-10 text-center text-sm text-slate-500 dark:text-slate-400">Loading…</p>
            </>
          ) : (
            <>
              <MessageToolbar />
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">
                <h2 className="font-display text-xl font-extrabold leading-tight text-slate-900 dark:text-white">{detail.subject || '(no subject)'}</h2>

                <div className="mt-3 flex items-start gap-3">
                  <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-full text-sm font-semibold ${avatarClass(isSent ? detail.to_emails : senderLabel(detail))}`}>
                    {initials(isSent ? detail.to_emails : senderLabel(detail))}
                  </span>
                  <div className="min-w-0 text-sm text-slate-600 dark:text-slate-300">
                    {isSent ? (
                      <>
                        <div className="break-words">
                          <span className="font-semibold text-slate-900 dark:text-white">To</span> {detail.to_emails}
                        </div>
                        {detail.cc_emails && <div className="break-words">Cc {detail.cc_emails}</div>}
                        {detail.bcc_emails && <div className="break-words">Bcc {detail.bcc_emails}</div>}
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {when(detail.created_at)}
                          {detail.sent_by_name && ` · sent by ${detail.sent_by_name}`}
                          {detail.kind === 'reply' && ' · reply'}
                          {detail.kind === 'forward' && ' · forwarded'}
                          {autoLabel(detail.kind) && ` · automatic (${autoLabel(detail.kind)})`}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="break-words font-semibold text-slate-900 dark:text-white">
                          {senderLabel(detail)}
                          {detail.from_name && detail.from_email && <span className="font-normal text-slate-500 dark:text-slate-400"> &lt;{detail.from_email}&gt;</span>}
                        </div>
                        <div className="break-words text-xs text-slate-500 dark:text-slate-400">
                          {when(detail.received_at)}
                          {detail.to_emails && ` · to ${detail.to_emails}`}
                          {detail.cc_emails && ` · cc ${detail.cc_emails}`}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* client + linked documents */}
                <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
                  {detail.client_id ? (
                    <Link to={`/clients?q=${encodeURIComponent(detail.client_name || '')}`} className="rounded-full bg-lagoon-50 px-3 py-1 font-medium text-lagoon-700 hover:underline dark:bg-lagoon-950 dark:text-lagoon-300">
                      {detail.client_name}
                    </Link>
                  ) : (
                    !isSent && <span className="text-slate-500 dark:text-slate-400">Not linked to a client</span>
                  )}
                  {!isSent && canManage && !linking && (
                    <button type="button" onClick={startLinking} className="font-medium text-lagoon-700 hover:underline dark:text-lagoon-300">
                      {detail.client_id ? 'Change client' : 'Link to a client'}
                    </button>
                  )}
                  {!isSent && detail.replied_at && (
                    <span className="text-emerald-700 dark:text-emerald-400">
                      Replied {when(detail.replied_at, { short: true })}
                      {detail.replied_by_name ? ` by ${detail.replied_by_name}` : ''}
                    </span>
                  )}
                  {!isSent && balance !== null && (
                    <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200 xl:hidden">Balance {money(balance)}</span>
                  )}
                </div>
                {!isSent && linking && clients && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <div className="w-full max-w-xs">
                      <SearchableSelect options={clientOptions} value={detail.client_id || ''} onChange={(v) => linkClient(v)} placeholder="Search clients…" />
                    </div>
                    {detail.client_id && (
                      <button type="button" onClick={() => linkClient(null)} className="text-sm text-red-600 hover:underline dark:text-red-400">
                        Unlink
                      </button>
                    )}
                    <button type="button" onClick={() => setLinking(false)} className="text-sm text-slate-500 hover:underline dark:text-slate-400">
                      Cancel
                    </button>
                  </div>
                )}
                {!isSent && (
                  <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                    <label className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
                      Assigned to
                      <select
                        value={detail.assigned_to_user_id || ''}
                        onChange={(e) => changeAssignee(e.target.value)}
                        disabled={!canManage}
                        className="min-h-9 rounded-xl border border-slate-300 bg-white px-2 text-sm font-medium text-slate-900 disabled:opacity-70 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
                      >
                        <option value="">Nobody</option>
                        {assignees.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                        {detail.assigned_to_user_id && !assignees.some((a) => a.id === detail.assigned_to_user_id) && (
                          <option value={detail.assigned_to_user_id}>{detail.assigned_to_name}</option>
                        )}
                      </select>
                    </label>
                    <label className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
                      Status
                      <select
                        value={detail.workflow || 'open'}
                        onChange={(e) => changeWorkflow(e.target.value)}
                        disabled={!canManage}
                        className="min-h-9 rounded-xl border border-slate-300 bg-white px-2 text-sm font-medium text-slate-900 disabled:opacity-70 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
                      >
                        {Object.entries(WORKFLOW_LABEL).map(([v, l]) => (
                          <option key={v} value={v}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
                <EmailLinks direction={isSent ? 'out' : 'in'} id={detail.id} token={token} canManage={canManage} />

                <hr className="my-5 border-slate-100 dark:border-slate-800" />

                {!isSent && detail.body_error && !detail.body_loaded && (
                  <div className="mb-4 rounded-2xl bg-amber-50 p-4 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                    <p className="font-medium">The message text could not be loaded.</p>
                    <p className="mt-1 break-words">{detail.body_error}</p>
                    {canManage && (
                      <button type="button" onClick={reload} className="mt-2 font-medium underline">
                        Try again
                      </button>
                    )}
                  </div>
                )}
                {!isSent && !detail.body_loaded && !detail.body_error && <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">The message text is still being fetched. Check again in a moment.</p>}

                {!isSent && showHtml && detail.html_body ? (
                  <iframe title="Original message" sandbox="" referrerPolicy="no-referrer" srcDoc={detail.html_body} className="h-96 w-full rounded-xl border border-slate-200 bg-white dark:border-slate-700" />
                ) : (
                  <div className="max-w-[68ch] whitespace-pre-wrap break-words text-[15px] leading-relaxed text-slate-800 dark:text-slate-200">
                    {detail.text_body || (isSent || detail.body_loaded ? '(empty message)' : '')}
                  </div>
                )}
                {!isSent && detail.html_body && (
                  <button type="button" onClick={() => setShowHtml((v) => !v)} className="mt-3 text-sm font-medium text-lagoon-700 hover:underline dark:text-lagoon-300">
                    {showHtml ? 'Show plain text' : 'Show original formatting'}
                  </button>
                )}

                {attachmentList(detail.attachments || [], (a) => (isSent ? api.inbox.downloadSentFile(detail.id, a, token) : api.inbox.downloadAttachment(detail.id, a, token)))}

                {!isSent && earlier.length > 0 && (
                  <details className="mt-6 rounded-2xl border border-slate-200 dark:border-slate-700">
                    <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-slate-900 dark:text-white">
                      Conversation with {detail.from_name || detail.from_email} ({earlier.length} other {earlier.length === 1 ? 'message' : 'messages'})
                    </summary>
                    <ul className="divide-y divide-slate-100 border-t border-slate-100 dark:divide-slate-800 dark:border-slate-800">
                      {earlier.map((t) => (
                        <li key={`${t.direction}-${t.id}`} className="px-4 py-3 text-sm">
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="font-medium text-slate-900 dark:text-white">
                              {t.direction === 'out' ? `You (${t.who})` : t.who}
                              {t.direction === 'out' && <span className="ml-2 rounded-full bg-lagoon-50 px-2 py-0.5 text-xs text-lagoon-700 dark:bg-lagoon-950 dark:text-lagoon-300">sent</span>}
                            </span>
                            <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">{when(t.at, { short: true })}</span>
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">{t.subject || '(no subject)'}</div>
                          <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-slate-700 dark:text-slate-300">{t.text}</p>
                          {t.direction === 'in' && (
                            <button type="button" onClick={() => openMessage(t.id)} className="mt-1 text-xs font-medium text-lagoon-700 hover:underline dark:text-lagoon-300">
                              Open this message
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>

              {/* reply: a bar that opens the editor right here; Forward and New message use the pop-up */}
              {canManage && !isSent && detail.from_email && (
                inline ? (
                  <div className="max-h-[45%] overflow-y-auto border-t border-slate-100 px-4 py-3 dark:border-slate-800">
                    <div className="mb-2 flex items-center justify-between text-sm">
                      <span className="font-semibold text-slate-900 dark:text-white">{inline.mode === 'replyAll' ? 'Reply to all' : 'Reply'}</span>
                      <button type="button" onClick={() => setCompose({ mode: inline.mode, original: detail }) || setInline(null)} className="text-xs font-medium text-lagoon-700 hover:underline dark:text-lagoon-300">
                        Open in a window
                      </button>
                    </div>
                    <ComposeForm key={`${detail.id}-${inline.mode}`} mode={inline.mode} original={detail} signature={signature} token={token} inline onClose={() => setInline(null)} onSent={handleSent} />
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 px-4 py-3 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() => setInline({ mode: 'reply' })}
                      className="min-h-10 min-w-0 flex-1 truncate rounded-xl bg-slate-100 px-4 text-left text-sm text-slate-500 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700"
                    >
                      Reply to {senderLabel(detail)}…
                    </button>
                    {detail.reply_all_cc.length > 0 && (
                      <button type="button" onClick={() => setInline({ mode: 'replyAll' })} className={actionBtn}>
                        Reply all
                      </button>
                    )}
                    <button type="button" onClick={() => setInline({ mode: 'reply' })} className={primaryBtn}>
                      Reply
                    </button>
                  </div>
                )
              )}
            </>
          )}
        </section>

        {/* ---------- client panel (wide screens) ---------- */}
        <aside aria-label="Client" className="hidden min-w-0 flex-col gap-3 overflow-y-auto p-4 xl:flex">
          {!detail || isSent || !detail.client_id ? (
            <p className="m-auto text-center text-sm text-slate-500 dark:text-slate-400">
              {detail && !isSent ? 'No client matched. Use "Link to a client" to see their balance and invoices here.' : 'Client details appear here.'}
            </p>
          ) : (
            <>
              <div className="rounded-2xl bg-slate-50 p-3.5 dark:bg-slate-800">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Client</h3>
                <p className="mt-1 font-display text-base font-bold text-slate-900 dark:text-white">{detail.client_name}</p>
              </div>
              {statement ? (
                <>
                  <div className="rounded-2xl bg-slate-50 p-3.5 dark:bg-slate-800">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Balance due</h3>
                    <p className="mt-1 font-display text-2xl font-bold tabular-nums text-slate-900 dark:text-white">{money(statement.closingBalance)}</p>
                  </div>
                  <div className="rounded-2xl bg-slate-50 p-3.5 dark:bg-slate-800">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Unpaid invoices</h3>
                    {statement.openInvoices.length === 0 ? (
                      <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">None. All paid up.</p>
                    ) : (
                      <ul className="mt-1.5 space-y-1.5">
                        {statement.openInvoices.map((i) => (
                          <li key={i.number} className="flex items-center justify-between gap-2 text-sm">
                            <span className="text-slate-600 dark:text-slate-300">{i.number}</span>
                            <span className="text-right tabular-nums text-slate-900 dark:text-white">
                              {money(i.balance)}
                              {i.days_overdue > 0 && <span className="ml-1.5 rounded-full bg-red-50 px-1.5 py-px text-[11px] font-semibold text-red-700 dark:bg-red-950 dark:text-red-300">{i.days_overdue}d late</span>}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              ) : canSeeStatement ? (
                <p className="text-sm text-slate-500 dark:text-slate-400">Loading client details…</p>
              ) : null}
            </>
          )}
        </aside>
      </div>

      <ComposeModal
        open={Boolean(compose)}
        onClose={() => setCompose(null)}
        mode={compose ? compose.mode : 'compose'}
        original={compose ? compose.original : undefined}
        signature={signature}
        token={token}
        onSent={handleSent}
      />
      <SignatureModal open={signatureOpen} onClose={() => setSignatureOpen(false)} token={token} signature={signature} onSaved={setSignature} />
      {confirmDialog}
    </div>
  );
}

// Archive box glyph (the shared icon set has none).
function ArchiveGlyph(props) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M3 5h14v3H3zM4 8v8h12V8M8 11h4" />
    </svg>
  );
}
