'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cardTitle, pickScene, renderPnlCard, type PnlCard, type Scene } from './pnlCard';
import './pnlShare.css';
import { useDemo } from '../../lib/demo/client';

function ShareIcon() {
  return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <path d="M12 15V3m-4 4 4-4 4 4M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/>
  </svg>;
}

function Preview({ data, scene }: { data: PnlCard; scene: Scene }) {
  const [image, setImage] = useState<{ url: string; file: File } | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const title = cardTitle(data) + (data.demo ? ' (demo)' : '');
  useEffect(() => {
    let active = true;
    let url = '';
    renderPnlCard(data, scene).then(blob => {
      if (!active) return;
      url = URL.createObjectURL(blob);
      const filename = title.replace(/[^a-z0-9]+/gi, '-').replace(/-+$/, '').toLowerCase() + '-pnl.png';
      setImage({ url, file: new File([blob], filename, { type: 'image/png' }) });
    }).catch(() => { if (active) setError('Could not load this card.'); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [data, scene, title, attempt]);
  async function share() {
    if (!image) return;
    try { await navigator.share({ files: [image.file], title: title + ' PnL' }); }
    catch (reason) { if (!(reason instanceof Error && reason.name === 'AbortError')) setError('Sharing unavailable. Download the PNG instead.'); }
  }
  return <>
    {image ? <img className="pnl-share-image" src={image.url} alt={title + ', PnL ' + data.percent}/>
      : <div className="pnl-share-placeholder" role="status">{error || 'Preparing card…'}
        {error && <button type="button" onClick={() => { setError(''); setAttempt(n => n + 1); }}>Retry</button>}</div>}
    {image && <div className="pnl-share-actions">
      {error && <span role="status">{error}</span>}
      <a className="fl-btn fl-btn--secondary fl-btn--sm" href={image.url} download={image.file.name}>Download PNG</a>
      {navigator.canShare?.({ files: [image.file] }) && <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" aria-label="Share image" title="Share image" onClick={() => void share()}><ShareIcon/></button>}
    </div>}
  </>;
}

function CardDialog({ data, scene, onClose }: { data: PnlCard; scene: Scene; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  const title = cardTitle(data) + (data.demo ? ' (demo)' : '');
  return createPortal(<dialog className="pnl-share-dialog" ref={dialog} aria-label={title + ' PnL card'}
    onCancel={e => { e.preventDefault(); onClose(); }} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="pnl-share-content"><header><strong>{title} PnL</strong>
      <button type="button" className="fl-btn fl-btn--ghost fl-btn--sm" onClick={onClose}>Close</button></header>
      <Preview data={data} scene={scene}/>
    </div></dialog>, document.body);
}

export function PnlShare({ data }: { data: PnlCard }) {
  // Capture the clicked row. Polls may update a market while its card is open.
  const [snapshot, setSnapshot] = useState<{ data: PnlCard; scene: Scene } | null>(null);
  // Demo Mode (or a public view of a demo account): the card is drawn with its demo label in the picture itself, so a
  // demo result never leaves the page as a real one (Honest numbers).
  const demo = useDemo();
  const isDemo = demo.status !== 'off' || demo.publicDemo;
  return <><button type="button" className="pnl-share-trigger" aria-label={'Share ' + cardTitle(data) + ' PnL' + (isDemo ? ' (demo)' : '')}
    title={isDemo ? 'Share demo PnL card' : 'Share PnL card'} aria-haspopup="dialog" onClick={() => setSnapshot({ data: { ...data, demo: isDemo }, scene: pickScene(data.tone) })}>
    <ShareIcon/></button>{snapshot && <CardDialog {...snapshot} onClose={() => setSnapshot(null)}/>}</>;
}
