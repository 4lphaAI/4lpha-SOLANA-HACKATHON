'use client';
import dynamic from 'next/dynamic';
const Trade = dynamic(() => import('../design/Trade'), { ssr: false });
export default function ManualEntry({ market = 'SOL' }: { market?: string }) {
  return <Trade market={market} initialTab="manual" />;
}
