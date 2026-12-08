'use client';
import { useEffect, useState } from 'react';

export function usePart<T>(owner: string | null, part: string, interval: number) {
  const [result, setResult] = useState<{ key: string; data: T | null; failed: boolean; at: number } | null>(null);
  const key = owner + ':' + part;
  useEffect(() => {
    if (!owner) return;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout>, busy = false;
    async function refresh() {
      clearTimeout(timer);
      if (busy || document.hidden || ctl.signal.aborted) return;
      busy = true;
      try {
        const res = await fetch('/api/account?owner=' + owner + '&part=' + part, { credentials: 'omit', cache: 'no-store', signal: ctl.signal });
        if (!res.ok) throw Error();
        const { data } = await res.json();
        if (!ctl.signal.aborted) setResult({ key, data, failed: false, at: Date.now() });
      } catch {
        if (!ctl.signal.aborted) setResult({ key, data: null, failed: true, at: Date.now() });
      } finally {
        busy = false;
        if (!ctl.signal.aborted) timer = setTimeout(refresh, interval);
      }
    }
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => { ctl.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [owner, part, interval, key]);
  return result?.key === key ? result : null;
}
