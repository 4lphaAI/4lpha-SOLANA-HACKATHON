import { ReadOnlyBadge } from './account/ReadOnlyBadge';
import { WallpaperButton } from './wallpaper/Wallpaper';
import { XNavLink } from './XNavLink';

export function MarketplaceHeader({ owner, section = 'Marketplace' }: { owner: string | null; section?: 'Trade' | 'Marketplace' }) {
  return <header className="fl-header run-view-header">
    <a href="/" aria-label="4lpha home"><img src="/assets/design/logo-wordmark.png" height="24" alt="4lpha" /></a>
    <nav className="sol-hide-sm" aria-label="Main navigation">
      <a className="fl-navlink" href="/chat">Chat</a>
      <a className={'fl-navlink' + (section === 'Marketplace' ? ' fl-navlink--active' : '')} href="/?family=running" aria-current={section === 'Marketplace' ? 'page' : undefined}>Marketplace</a>
      <a className={'fl-navlink' + (section === 'Trade' ? ' fl-navlink--active' : '')} href="/trade/sol" aria-current={section === 'Trade' ? 'page' : undefined}>Trade</a>
      <a className="fl-navlink" href={owner ? '/agent?ghost=' + encodeURIComponent(owner) : '/agent'}>Account</a>
      <XNavLink />
      <a className="fl-navlink" href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer">Docs</a>
    </nav>
    <ReadOnlyBadge owner={owner} />
    <WallpaperButton />
  </header>;
}
