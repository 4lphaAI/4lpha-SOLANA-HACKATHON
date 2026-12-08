export function MarketplaceStrategyIcon({ strategy }: { strategy: string }) {
  const image = strategy === 'futures-dca' ? 'icon-dca' :
    strategy === 'regime' || strategy === 'regime-switch' ? 'icon-regime' : null;
  if (image) return <img className="market-strategy-icon" src={'/assets/design/' + image + '.png'} alt="" width={30} height={30} />;
  if (strategy !== 'grid' && strategy !== 'neutral-carry') return null;
  return <svg className="market-strategy-icon" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {strategy === 'grid' ? <>
      <path d="M4.9 6.6h14.2" /><path d="M4.9 17.4h14.2" /><path d="M6.1 13.6 10.1 9.6 13.8 13.3 17.7 9.6" />
    </> : <>
      <path d="M12 8.4c-1.9 2.2-3.1 3.7-3.1 5.1a3.1 3.1 0 0 0 6.2 0c0-1.4-1.2-2.9-3.1-5.1z" />
      <path d="M5.76 8.4A7.2 7.2 0 0 1 19.2 12" /><path d="M7.84 7.2 5.76 8.4 5.76 6" />
      <path d="M4.8 12a7.2 7.2 0 0 0 13.44 3.6" /><path d="M16.16 16.8 18.24 15.6 18.24 18" />
    </>}
  </svg>;
}
