import styles from "./MarketplacePager.module.css";

type Props = { page:number; count:number; family?:string; market?:string; path?:string };

export function MarketplacePager({page,count,family="all",market="",path="/"}: Props) {
  if (count < 2) return null;
  const href = (number:number) => {
    const p = new URLSearchParams();
    if (family !== "all" && path === "/") p.set("family",family);
    if (market) p.set("market",market);
    if (number > 1) p.set("page",String(number));
    const query = p.toString();
    return path + (query ? "?"+query : "");
  };
  return <nav aria-label="Marketplace pages" className={styles.pager}>
    {page === 1 ? <span className={styles.control} aria-disabled="true"><Chevron back />Previous</span> :
      <a className={styles.control} href={href(page-1)} rel="prev"><Chevron back />Previous</a>}
    <span className={styles.numbers}>
      {Array.from({length:count},(_,i) => i+1).map(n =>
        <a key={n} href={href(n)} className={styles.number} aria-label={"Page "+n}
          aria-current={n===page ? "page" : undefined}>{n}</a>)}
    </span>
    {page === count ? <span className={styles.control} aria-disabled="true">Next<Chevron /></span> :
      <a className={styles.control} href={href(page+1)} rel="next">Next<Chevron /></a>}
  </nav>;
}
function Chevron({back = false}: {back?: boolean}) {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d={back ? "m14 6-6 6 6 6" : "m10 6 6 6-6 6"} stroke="currentColor" strokeWidth="1.75"
      strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}
