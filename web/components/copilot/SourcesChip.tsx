"use client";

import { useRef, useState } from "react";
import type { SourceRef } from "@/lib/copilot/sources";

type Props = { sources: SourceRef[] };

export function SourcesChip({ sources }: Props) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  if (sources.length === 0) return null;

  const label = sources.length === 1 ? "1 source" : `${sources.length} sources`;

  return (
    <span className="cp-src">
      <button
        ref={btnRef}
        type="button"
        className="cp-src__chip"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="cp-src__dot" aria-hidden="true" />
        {label}
      </button>
      {open && (
        <>
          <button
            type="button"
            className="cp-src__scrim"
            aria-label="Close sources"
            onClick={() => setOpen(false)}
          />
          <div role="dialog" aria-label="Sources" className="cp-src__pop">
            <p className="cp-src__pop-head">Sources</p>
            <ul className="cp-src__list">
              {sources.map((s, i) => (
                <li key={i} className="cp-src__item">
                  <span className="cp-src__provider">{s.provider}</span>
                  <span className="cp-src__label">{s.label}</span>
                  {s.asOf && <span className="cp-src__asof">{s.asOf.slice(0, 16).replace("T", " ")} UTC</span>}
                  {s.url && (
                    <a
                      className="cp-src__link"
                      href={s.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </span>
  );
}
