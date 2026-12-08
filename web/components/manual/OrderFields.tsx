import { useState } from 'react';
import { accountUsdc, usdc, type Draft } from '../../lib/manual/client';
import { assetMarginMicro, DEFAULT_SLIPPAGE_BPS, slippageUnits, spendableMargin } from '../../lib/manual/rates';
import { microAmount } from './FundingPanel';
import { TicketChoice, TicketInput, TicketRange } from './TicketControls';

type Props = {
  form: Draft; edit: (patch: Partial<Draft>) => void; disabled: boolean;
  maxLeverage: number | null; available: string; availableMicro: string | null; feeRate: number | null;
  mark: number | null; onDeposit?: () => void;
};
const triggerOptions = [
  { value: 'mark', label: 'Mark', note: 'Phoenix mark price' },
  { value: 'last', label: 'Last', note: 'Unavailable for Phoenix stops', disabled: true },
];
const stopUnits = [
  { value: 'price', label: 'Price', note: 'USDC, mark price' },
  { value: 'pnl', label: 'PnL (USDC)', note: 'Unavailable for this order ticket', disabled: true },
];
export function OrderFields({ form, edit, disabled, maxLeverage, available, availableMicro, feeRate, mark, onDeposit }: Props) {
  const [showEmptyStops, setStops] = useState(false), [showSlip, setShowSlip] = useState(true);
  const stops = showEmptyStops || form.takeProfit !== null || form.stopLoss !== null;
  const [slip, setSlip] = useState((form.slippageBps / 100).toFixed(2));
  const [showLeverage, setShowLeverage] = useState(false);
  const [unit, setUnit] = useState('USDC'), [assetText, setAssetText] = useState('');
  const max = Math.max(1, Math.floor(maxLeverage ?? 1));
  const usable = spendableMargin(availableMicro, form.leverage, feeRate, form.slippageBps);
  const micro = microAmount(form.margin) ?? 0n;
  const targetNotional = micro * BigInt(form.leverage);
  const share = usable > 0n ? Math.min(100, Number((micro * 100n + usable / 2n) / usable)) : 0;
  const assetDisplay = (v: bigint) => mark && v ? (Number(v) / 1e6 / mark).toFixed(8).replace(/0+$/, '').replace(/\.$/, '') : '';
  function setMargin(text: string) {
    if (unit === 'USDC') { edit({ margin: text }); return; }
    setAssetText(text);
    const amount = assetMarginMicro(text, mark);
    edit({ margin: amount && amount > 0n ? usdc(String(amount)) : '' });
  }
  return <fieldset className="ticket-fields" disabled={disabled} aria-label="Order details">
    <div className="ticket-types" role="group" aria-label="Order type">
      {(['market','limit'] as const).map(t => <button type="button" key={t} aria-pressed={form.type === t}
        onClick={() => { if (form.type !== t) edit({ type: t, limitPrice: null, postOnly: false }); }}>
        {t === 'market' ? 'Market' : 'Limit'}</button>)}
    </div>
    <div className="ticket-controls">
      <div className="design-available"><span>Available</span><strong>{available} <small>USDC</small></strong>
        {onDeposit && <button type="button" aria-label="Deposit USDC" title="Deposit USDC" onClick={onDeposit}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>
          </svg>
        </button>}
      </div>
      <div className="ticket-mode-line">
        <TicketChoice label="Margin mode" value="cross" options={[
          { value:'cross', label:'Cross', note:'Shares margin across positions' },
          { value:'isolated', label:'Isolated', note:'Not supported in 4lpha yet', disabled:true },
        ]} />
        <button type="button" className="leverage-trigger" aria-label="Leverage" aria-expanded={showLeverage}
          onClick={() => setShowLeverage(!showLeverage)}>{form.leverage}×</button>
      </div>
      {showLeverage && <TicketRange label="Leverage" value={form.leverage} min={1} max={max}
        ticks={[...new Set([1, ...[5,10,15,20,25,30,35].filter(n => n < max), max])]} suffix="×"
        disabled={!maxLeverage || max === 1} onChange={leverage => edit({ leverage })} />}
      {form.type === 'limit' && <TicketInput label="Limit price" accessibleLabel="Limit price (USDC)"
        value={form.limitPrice ?? ''} onChange={v => edit({ limitPrice: v || null })}><small>USDC</small></TicketInput>}
      <div className="design-margin">
        <TicketInput label="Margin" accessibleLabel={'Margin (' + unit + ')'}
          value={unit === 'USDC' ? form.margin : assetText} onChange={setMargin}>
          <TicketChoice label="Margin unit" value={unit} options={[
            { value:'USDC', label:'USDC' }, { value:form.symbol, label:form.symbol, disabled:!mark },
          ]} onChange={u => { if (u !== unit) { setAssetText(assetDisplay(micro)); setUnit(u); } }} />
        </TicketInput>
        <div className="design-hint"><span title={micro > 0n ? 'Margin × leverage, before rounding to Phoenix order lots' : undefined}>{micro > 0n
          ? 'Position target ' + accountUsdc(String(targetNotional)) + ' USDC'
          : 'Max ' + (availableMicro === null ? '--' : unit === 'USDC' ? accountUsdc(String(usable)) : assetDisplay(usable) || '0') + ' ' + unit}</span>
          <span>Mark {mark?.toLocaleString('en-US', { maximumFractionDigits: 8 }) ?? '--'}</span></div>
      </div>
      <TicketRange label="Share of available margin after estimated fees" value={share} min={0} max={100}
        ticks={[0,25,50,75,100]} suffix="%" disabled={usable === 0n || (unit !== 'USDC' && !mark)} onChange={v => {
          const budget = usable * BigInt(v) / 100n;
          setAssetText(assetDisplay(budget)); edit({ margin: v ? usdc(String(budget)) : '' });
        }} />
      <div className="design-options">
        <div className="design-slip"><label className="ticket-option"><input type="checkbox" checked={showSlip}
          onChange={e => { setShowSlip(e.target.checked); if (!e.target.checked) { setSlip((DEFAULT_SLIPPAGE_BPS / 100).toFixed(2)); edit({ slippageBps: DEFAULT_SLIPPAGE_BPS }); } }} />
          Slippage tolerance</label>{showSlip && <label className="slip-box"><input aria-label="Slippage limit (%)" inputMode="decimal"
            value={slip} onChange={e => { setSlip(e.target.value); edit({ slippageBps: slippageUnits(e.target.value) ?? 0 }); }} />%</label>}
        </div>
        {showSlip && !form.slippageBps && <small role="alert">Enter 0.10% to 3.00%.</small>}
        <label className="ticket-option"><input type="checkbox" checked={stops} onChange={e => {
          setStops(e.target.checked); if (!e.target.checked) edit({ takeProfit: null, stopLoss: null });
        }} />Take profit / Stop loss</label>
        {stops && <div className="design-stops">{(['takeProfit','stopLoss'] as const).map((k, i) => {
          const name = i ? 'Stop loss' : 'Take profit';
          return <div key={k}><div className="stop-title"><span>{name}</span>
            <TicketChoice label={name + ' trigger'} value="mark" options={triggerOptions} /></div>
            <TicketInput label={i ? 'SL' : 'TP'} accessibleLabel={name + ' (USD)'} value={form[k] ?? ''}
              onChange={v => edit({ [k]: v || null })}><TicketChoice label={name + ' unit'} value="price" options={stopUnits} /></TicketInput>
          </div>;
        })}</div>}
        {form.type === 'limit' && <label className="ticket-option"><input type="checkbox" checked={form.postOnly}
          onChange={e => edit({ postOnly: e.target.checked })} />Post only</label>}
      </div>
    </div>
  </fieldset>;
}
