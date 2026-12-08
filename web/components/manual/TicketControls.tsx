import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

type Choice = { value: string; label: string; note?: string; disabled?: boolean };
export function TicketChoice({ label, value, options, onChange, badge }: {
  label: string; value: string; options: Choice[]; onChange?: (value: string) => void; badge?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return <div className="ticket-choice" ref={root} onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }} onKeyDown={e => {
    if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); button.current?.focus(); }
  }}>
    <button type="button" ref={button} className="choice-trigger" aria-label={label} aria-expanded={open}
      onClick={() => setOpen(!open)}>{badge}{options.find(o => o.value === value)?.label}<i aria-hidden="true" /></button>
    {open && <div className="choice-options" role="group" aria-label={label + ' options'}>
      {options.map(o => <button type="button" key={o.value} aria-pressed={value === o.value} disabled={o.disabled}
        onClick={() => { onChange?.(o.value); setOpen(false); button.current?.focus(); }}>
        <span>{o.label}{o.note && <small>{o.note}</small>}</span>{value === o.value && <span aria-hidden="true">✓</span>}
      </button>)}
    </div>}
  </div>;
}

export function TicketRange({ label, value, min, max, ticks, suffix, disabled, onChange }: {
  label: string; value: number; min: number; max: number; ticks: number[]; suffix: string; disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const pos = (n: number) => 100 * (n - min) / Math.max(1, max - min);
  const track = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  function selectAtPointer(e: ReactPointerEvent<HTMLDivElement>, tick?: string) {
    const rect = track.current?.getBoundingClientRect();
    if (!rect?.width || input.current?.matches(':disabled')) return;
    const fraction = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const next = tick === undefined ? min + Math.round(fraction * (max - min)) : Number(tick);
    if (next !== value) onChange(next);
  }
  return <div className="design-range" data-disabled={disabled || undefined}
    onPointerDown={e => {
      // The track already has native range dragging. Extend the same interaction to the printed scale.
      if (e.target === input.current || !e.isPrimary || e.button !== 0 || input.current?.matches(':disabled')) return;
      e.preventDefault();
      input.current?.focus({ preventScroll: true });
      e.currentTarget.setPointerCapture(e.pointerId);
      const tick = (e.target as Element).closest<HTMLElement>('[data-range-value]');
      selectAtPointer(e, tick?.dataset.rangeValue);
    }}
    onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) selectAtPointer(e); }}
    onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }}>
    <div className="range-bed"><div className="range-track" ref={track}><i style={{ width: pos(value) + '%' }} />
      {ticks.map(n => <b key={n} data-filled={n <= value} style={{ left: pos(n) + '%' }} />)}
      <span className="range-thumb" style={{ left: pos(value) + '%' }} /></div>
      <input ref={input} id={suffix === '×' ? 'ticket-leverage' : 'ticket-allocation'} type="range" aria-label={label} aria-valuetext={value + suffix} min={min} max={max} step={1}
        value={value} disabled={disabled} onChange={e => onChange(Number(e.target.value))} />
    </div>
    <div className="range-labels" aria-hidden="true">{ticks.map(n => <span key={n}
      data-range-value={n} data-filled={n <= value} style={{ left: pos(n) + '%' }}>{n}{suffix}</span>)}</div>
  </div>;
}

export function TicketInput({ label, accessibleLabel, value, onChange, children, disabled }: {
  label: string; accessibleLabel?: string; value: string; onChange: (v: string) => void; children?: ReactNode; disabled?: boolean;
}) {
  return <div className="design-input"><label data-filled={!!value}>
    <span>{label}</span><input id={label === 'Margin' ? 'ticket-margin' : undefined} aria-label={accessibleLabel ?? label} inputMode="decimal" value={value}
      disabled={disabled} onChange={e => onChange(e.target.value)} />
  </label>{children}</div>;
}
