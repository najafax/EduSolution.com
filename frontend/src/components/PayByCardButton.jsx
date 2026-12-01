import { useEffect, useState } from 'react';
import { api } from '../lib/api';

// "Pay by card" for an invoice with a balance, via Bank of Maldives' hosted page.
// `start(amount?)` must return { url }; we then send the browser there. Card
// details are entered on BML's page, never here. Renders nothing while the
// gateway is switched off on the server.
export default function PayByCardButton({ balance, symbol = '', start }) {
  const [enabled, setEnabled] = useState(false);
  const [custom, setCustom] = useState(false);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.public.payConfig().then((c) => setEnabled(Boolean(c.enabled))).catch(() => {});
  }, []);

  if (!enabled || !(balance > 0)) return null;

  async function go() {
    setError('');
    let value;
    if (custom) {
      value = Number(amount);
      if (!Number.isFinite(value) || value <= 0) return setError('Enter the amount you want to pay.');
      if (value > balance + 0.001) return setError('That is more than the balance due.');
    }
    setBusy(true);
    try {
      const { url } = await start(custom ? value : undefined);
      window.location.assign(url);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="mt-6 rounded-2xl bg-canvas p-4 dark:bg-slate-800">
      <p className="text-sm font-medium text-slate-900 dark:text-white">Pay securely online</p>
      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
        You will be taken to Bank of Maldives' secure page to pay by Visa or Mastercard. We never see your card details.
      </p>
      {custom && (
        <label className="mt-3 block text-sm text-slate-700 dark:text-slate-200">
          Amount ({symbol.trim() || 'MVR'})
          <input
            type="number"
            inputMode="decimal"
            min="1"
            step="0.01"
            max={balance}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="mt-1 block min-h-11 w-full max-w-xs rounded-md border border-slate-300 px-3 text-base dark:border-slate-600 dark:bg-slate-900 dark:text-white"
          />
        </label>
      )}
      {error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          onClick={go}
          disabled={busy}
          className="min-h-11 rounded-xl bg-slate-900 px-5 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60 dark:bg-lagoon-600 dark:hover:bg-lagoon-500"
        >
          {busy ? 'Opening secure page…' : custom ? 'Pay this amount by card' : `Pay ${symbol}${balance.toFixed(2)} by card`}
        </button>
        <button type="button" onClick={() => { setCustom(!custom); setError(''); }} className="text-sm text-lagoon-700 underline dark:text-lagoon-300">
          {custom ? 'Pay the full balance' : 'Pay a different amount'}
        </button>
      </div>
    </div>
  );
}
