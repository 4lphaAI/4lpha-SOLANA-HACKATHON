'use client';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { Operation } from '../../lib/manual/client';

/** Mounted once per confirmed operation, independent of the selected trading panel. */
export function TransactionToast({ operation }: { operation: Operation }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed || typeof document === 'undefined') return null;
  const signature = operation.transactions.find(tx => tx.landed && tx.signature)?.signature ?? operation.transactions[0]?.signature;
  return createPortal(
    <div className="fl-toast fl-toast--success trade-confirmation">
      <span className="fl-toast__icon" aria-hidden="true">✓</span>
      <div><strong role="status">{operation.kind === 'manual_deposit' ? 'Deposit confirmed' : operation.kind === 'manual_withdraw' ? 'Withdrawal confirmed' : 'Transaction confirmed'}</strong>
        {signature && <a href={'https://solscan.io/tx/' + signature} target="_blank" rel="noreferrer">View on Solscan</a>}
      </div>
      <button type="button" aria-label="Dismiss confirmation" title="Dismiss" onClick={() => setDismissed(true)}>×</button>
    </div>, document.body,
  );
}
