'use client';
import { useEffect, useState } from 'react';
import { createAgentClient } from '../lib/agent/client';
import type { AgentView } from '../lib/agent/types';

const client = createAgentClient((path, init) => fetch(path, { ...init, credentials: 'omit' }));

export function usePublicRun(id: string, poll = true) {
  const [result, setResult] = useState<{ id: string; agent: AgentView | null }>();
  useEffect(() => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const a = await client.agent(id, AbortSignal.any([ctl.signal, AbortSignal.timeout(12000)]));
        if (!ctl.signal.aborted) setResult({ id, agent: a.agentId === id ? a : null });
      } catch {
        if (!ctl.signal.aborted) setResult({ id, agent: null });
      } finally {
        if (poll && !ctl.signal.aborted) timer = setTimeout(read, 15000);
      }
    }
    void read();
    return () => { ctl.abort(); clearTimeout(timer); };
  }, [id, poll]);
  return result?.id === id ? result.agent : undefined;
}
