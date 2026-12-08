import type { ChangeEventHandler } from 'react';
import './usdc-allocation.css';

export function UsdcAllocation({
  id,
  label,
  value,
  onChange,
  percent,
  onPercentChange,
  disabled,
  placeholder,
  inputClass,
  rangeLabel = 'Share of available USDC',
}: {
  id: string;
  label?: string;
  value: string;
  onChange: ChangeEventHandler<HTMLInputElement>;
  percent: number;
  onPercentChange: ChangeEventHandler<HTMLInputElement>;
  disabled: boolean;
  placeholder: string;
  inputClass?: string;
  rangeLabel?: string;
}) {
  const fill = Math.max(0, Math.min(100, percent));
  return (
    <>
      <div className="fl-input-wrap usdc-allocation-input">
        <input
          id={id}
          aria-label={label}
          className={inputClass ?? 'fl-input fl-input--with-suffix'}
          inputMode="decimal"
          value={value}
          onChange={onChange}
          placeholder={placeholder}
        />
        <span className="fl-input__affix fl-input__affix--suffix">USDC</span>
      </div>
      <div className="usdc-allocation-slider" data-disabled={disabled || undefined} title={rangeLabel}>
        <i className="usdc-track" />
        <i className="usdc-fill" style={{ width: fill + '%' }} />
        {[0, 25, 50, 75, 100].map((mark) => (
          <i key={mark} className="usdc-stop" data-filled={mark <= fill} style={{ left: mark + '%' }} />
        ))}
        <i className="usdc-thumb" style={{ left: fill + '%' }} />
        <input
          type="range"
          aria-label={rangeLabel}
          aria-valuetext={fill + '%'}
          min={0}
          max={100}
          step={1}
          value={fill}
          onChange={onPercentChange}
          disabled={disabled}
        />
      </div>
    </>
  );
}
