'use client';
import { useState } from 'react';

export function ShareAccount({ owner }: { owner: string }) {
  const [result, setResult] = useState('');
  async function copy() {
    const link = new URL('/agent', window.location.origin);
    link.searchParams.set('ghost', owner);
    try { await navigator.clipboard.writeText(link.href); setResult('Copied'); }
    catch { setResult(link.href); }
  }
  return <><button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={() => void copy()}>
    {result === 'Copied' ? 'Link copied' : 'Copy public link'}</button>
    {result && result !== 'Copied' && <input aria-label="Public account link" readOnly value={result} onFocus={e => e.target.select()}/>}</>;
}
