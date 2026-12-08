'use client';
// The agent page's Funding tab: the funding payments of the run's market since it started, read from the
// owner's public Phoenix history, so the owner and a read-only visitor see the same thing.
import { useEffect, useMemo, useState } from 'react';
import { FundingTable } from './manual/History';
import { usd } from './manual/AccountTables';
import { pastRunStart, runFunding, type FundingPage } from '../lib/agent/runFunding';
import type { AgentView } from '../lib/agent/types';
import './run-funding.css';

/** Pages of 30 rows walked back to the run's start; past this the sum is labelled as partial. */
const MAX_PAGES = 20;
const REFRESH_MS = 60_000;
const SHOWN_STEP = 50;

async function readPage(owner: string, cursor: string | null, signal: AbortSignal): Promise<FundingPage> {
  const params = new URLSearchParams({ owner, part: 'funding' });
  if (cursor) params.set('cursor', cursor);
  const res = await fetch('/api/account?' + params, { signal, credentials: 'omit', cache: 'no-store' });
  if (!res.ok) throw Error('Funding unavailable');
  const data = (await res.json()).data as FundingPage | null;
  if (!data || !Array.isArray(data.items)) throw Error('Funding unavailable');
  return data;
}

export function RunFundingTab({ a }: { a: AgentView }) {
  const [state, setState] = useState<{ pages: FundingPage[]; complete: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const [shown, setShown] = useState(SHOWN_STEP);
  const ended = a.state === 'stopped' || !!a.stoppedAt;
  const { owner, market, startedAt, stoppedAt } = a;

  useEffect(() => {
    const run = { market, startedAt, stoppedAt };
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function walk() {
      const pages: FundingPage[] = [];
      let cursor: string | null = null, complete = false;
      try {
        while (pages.length < MAX_PAGES) {
          const page: FundingPage = await readPage(owner, cursor, ctl.signal);
          pages.push(page);
          if (!page.nextCursor || pastRunStart(page, startedAt)) { complete = true; break; }
          cursor = page.nextCursor;
        }
      } catch {
        if (ctl.signal.aborted) return;
        if (!pages.length) { setFailed(true); return; }
      }
      if (ctl.signal.aborted) return;
      setFailed(false);
      setState({ pages, complete });
      if (!ended) timer = setTimeout(refresh, REFRESH_MS);
    }
    /** Newer payments land on the first page; the run's rows read so far are kept as one page, so nothing grows. */
    async function refresh() {
      try {
        const head = await readPage(owner, null, ctl.signal);
        if (!ctl.signal.aborted) setState(s => s ? { ...s, pages: [head, { items: runFunding(s.pages, run, s.complete).rows, nextCursor: null }] } : s);
      } catch { /* keep what is shown; try again next round */ }
      if (!ctl.signal.aborted) timer = setTimeout(refresh, REFRESH_MS);
    }
    void walk();
    return () => { ctl.abort(); clearTimeout(timer); };
  }, [owner, market, startedAt, stoppedAt, ended, version]);

  const view = useMemo(() => state ? runFunding(state.pages, { market, startedAt, stoppedAt }, state.complete) : null, [state, market, startedAt, stoppedAt]);

  if (failed) return <p className="run-view-note">Funding history is unavailable. <button type="button" className="fl-btn fl-btn--ghost fl-btn--sm"
    onClick={() => { setFailed(false); setState(null); setVersion(v => v + 1); }}>Retry</button></p>;
  if (!view) return <p className="run-view-note">Loading funding...</p>;
  const tone = (v: number) => v > 0 ? 'up' : v < 0 ? 'down' : undefined;
  const label = view.complete ? (ended ? 'Funding during the run' : 'Funding since start') : 'Funding, latest ' + view.rows.length + ' payments';
  return <div className="run-view-funding">
    <dl className="run-view-funding-sum" aria-label="Funding summary">
      <div><dt>{label}</dt><dd data-tone={tone(view.total)}>{usd(view.total, true)} USDC</dd></div>
      <div><dt>Received</dt><dd data-tone={tone(view.received)}>{usd(view.received, true)}</dd></div>
      <div><dt>Paid</dt><dd data-tone={tone(view.paid)}>{usd(view.paid, true)}</dd></div>
      <div><dt>Payments</dt><dd>{view.rows.length}</dd></div>
    </dl>
    <p className="run-view-note">{a.market}-PERP on the owner&apos;s main Phoenix account, settled hourly. Positive is received, negative is paid.
      {!view.complete && ' Older payments of this run were not loaded, so the sum covers the rows below only.'}</p>
    <FundingTable items={view.rows.slice(0, shown)} empty="No funding payments in this run yet." />
    {view.rows.length > shown && <button type="button" className="acct-more" onClick={() => setShown(n => n + SHOWN_STEP)}>Older payments</button>}
  </div>;
}
