'use client';

import { useEffect, useRef, useState } from 'react';
import WalletButton from '../../../components/wallet/WalletButton';
import { useWallet } from '../../../lib/wallet/WalletProvider';
import { api, ApiError, walletLogin, type DepositPrepared } from '../../../lib/manual/client';
import { captureSample, prepareSample } from './sample';

export default function DepositCapture() {
  const { wallet, account } = useWallet();
  return <main style={{ maxWidth: 620, padding: 24, margin: '8vh auto', color: 'var(--ink-1)' }}>
    <h1>Solflare deposit sample</h1>
    <p>Sign a 5 USDC Phoenix deposit to compare the two messages. This page never sends the transaction. Your funds stay in your wallet.</p>
    <WalletButton />
    {account && /solflare/i.test(wallet?.name ?? '') ?
      <CaptureForm key={account.address} account={account} /> : <p>Connect the Solflare wallet used for the deposit.</p>}
  </main>;
}

function CaptureForm({ account }: { account: NonNullable<ReturnType<typeof useWallet>['account']> }) {
  const [prepared, setPrepared] = useState<DepositPrepared | null>(null);
  const [sample, setSample] = useState<Awaited<ReturnType<typeof captureSample>> | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const working = useRef(false), active = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (!prepared || sample || busy) return;
    const timer = setTimeout(() => {
      setPrepared(null); setError('Sample expired. Wait for the previous request to clear, then prepare again.');
    }, Math.max(0, Date.parse(prepared.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [prepared, sample, busy]);
  async function run() {
    if (working.current || sample) return;
    working.current = true; setBusy(true); setError('');
    try {
      if (prepared) {
        const result = await captureSample(account, prepared);
        if (active.current) setSample(result);
      } else {
        try {
          const status = await api<{ owner: string }>('manual/funding/status');
          if (status.owner !== account.address) throw new Error('Sign in with the connected account on Manual Trade.');
        } catch (e) {
          if (!(e instanceof ApiError) || e.code !== 'unauthorized') throw e;
          if (active.current) await walletLogin(account, () => active.current);
        }
        if (!active.current) return;
        const next = await prepareSample(account.address);
        if (active.current) setPrepared(next);
      }
    } catch (e) {
      if (active.current) setError(e instanceof Error ? e.message : 'Sample unavailable.');
    } finally {
      working.current = false; if (active.current) setBusy(false);
    }
  }
  return <section>
    <p>Wallet {account.address}</p>
    {error && <p role="alert">{error}</p>}
    {sample ? <>
      <p role="status">Sample ready. Both messages are unsigned in this file.</p>
      <a className="fl-btn fl-btn--primary" download={'4lpha-solflare-deposit-' + sample.operationId + '.json'}
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(sample, null, 2))}>Save unsigned sample</a>
    </> : <button type="button" className="fl-btn fl-btn--primary" disabled={busy} onClick={() => void run()}>
      {busy ? (prepared ? 'Waiting for Solflare…' : 'Checking deposit…') : prepared ? 'Sign sample in Solflare' : 'Prepare 5 USDC sample'}
    </button>}
  </section>;
}
