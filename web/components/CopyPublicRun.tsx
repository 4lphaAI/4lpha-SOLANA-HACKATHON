'use client';
import DesignScreen from './design/DesignScreen';
import { copyRun } from '../lib/agent/copyRun';
import { usePublicRun } from './usePublicRun';

export function CopyPublicRun({id}: {id: string}) {
  const a = usePublicRun(id, false);
  const form = a && copyRun(a);
  if (!form) return <main className="run-page"><a href="/?family=running">Running agents</a>
    <p role="status">{a === undefined ? 'Loading agent settings...' : 'Settings for this agent are unavailable.'}</p></main>;
  return <DesignScreen key={id} name={form.screen} initialSettings={form.settings} />;
}
