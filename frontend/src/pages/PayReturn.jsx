import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';

// Where Bank of Maldives sends the customer back after the card page. We ask
// the server (which asks BML) what really happened; the webhook may land a
// moment later, so keep checking for a short while before giving up waiting.
export default function PayReturn() {
  const [params] = useSearchParams();
  const p = params.get('p') || '';
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const tries = useRef(0);

  useEffect(() => {
    if (!p) return undefined;
    let timer;
    let cancelled = false;
    const check = () => {
      api.public
        .payReturn(p)
        .then((r) => {
          if (cancelled) return;
          setResult(r);
          tries.current += 1;
          if (!r.paid && !r.failed && tries.current < 6) timer = setTimeout(check, 3000);
        })
        .catch((err) => !cancelled && setError(err.message));
    };
    check();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [p]);

  let body;
  if (!p || error) {
    body = <Notice tone="red" title="We could not find this payment" text={error || 'This link is not valid.'} />;
  } else if (!result) {
    body = <Notice title="Checking your payment…" text="Please wait a moment." />;
  } else if (result.paid) {
    body = <Notice tone="green" title="Payment received" text={`Thank you! We received ${result.currency} ${Number(result.amount).toFixed(2)}. A receipt is on its way to your email.`} />;
  } else if (result.failed) {
    body = <Notice tone="red" title="The payment did not go through" text="Nothing was charged. You can go back and try again." />;
  } else {
    body = <Notice title="Still waiting for the bank" text="If you completed the payment, it can take a minute to confirm. This page updates by itself, and we will email your receipt once it arrives." />;
  }

  return (
    <div className="mx-auto max-w-lg px-4 py-16 sm:px-6">
      <div className="rounded-3xl bg-white p-8 text-center shadow-sm dark:border dark:border-slate-700 dark:bg-slate-900">
        {body}
        {result?.link && result.link !== '/' && (
          <Link to={result.link} className="mt-6 inline-flex min-h-11 items-center rounded-xl bg-slate-900 px-5 text-sm font-semibold text-white dark:bg-lagoon-600">
            Back to your invoice
          </Link>
        )}
      </div>
    </div>
  );
}

function Notice({ title, text, tone }) {
  const color = tone === 'green' ? 'text-emerald-600 dark:text-emerald-400' : tone === 'red' ? 'text-red-600 dark:text-red-400' : 'text-slate-900 dark:text-white';
  return (
    <>
      <h1 className={`font-display text-2xl font-extrabold ${color}`}>{title}</h1>
      <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">{text}</p>
    </>
  );
}
