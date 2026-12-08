import Image from "next/image";
import Link from "next/link";

const NAV: Array<[string, string]> = [
  ["/", "Marketplace"],
  ["/chat", "Chat"],
  ["/my", "Account"],
];

/** Sticky header, as in the UI kit's Header.jsx, with Solana as the only network. */
export function AppHeader({ active }: { active: string }) {
  return (
    <header className="fl-header">
      <Link href="/" className="app-logo" aria-label="4lpha home">
        <Image src="/4lpha-logo-official.png" alt="4lpha" width={120} height={120} priority />
      </Link>
      <nav className="app-nav">
        {NAV.map(([href, label]) => (
          <Link key={href} href={href} className={`fl-navlink app-nav__link${active === href ? " fl-navlink--active app-nav__link--active" : ""}`}>
            {label}
          </Link>
        ))}
        <a href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer" className="fl-navlink app-nav__link">
          Docs
        </a>
      </nav>
      <div className="app-header__right">
        <span className="fl-netbtn app-net">
          <span className="app-net__dot" />
          Solana
        </span>
      </div>
    </header>
  );
}
