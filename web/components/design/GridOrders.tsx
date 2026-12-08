"use client";
// The Grid screen's Open orders tab: the resting orders and triggers of the connected wallet's main Phoenix account,
// where the agent trades (ruling 7), in the Trade screen's table layout. Display only: no cancel here, the agent
// manages its own orders (Pause or Stop it instead).
import { useEffect, useState, type ReactNode } from "react";
import { price, qty, Side, Table, usd } from "../manual/AccountTables";
import { demoAgentsBook, sameMarket, useAccountBook, type AccountBook } from "../../lib/agent/AgentsTable";
import { createAgentClient } from "../../lib/agent/client";
import { useDemo } from "../../lib/demo/client";
import { useWallet } from "../../lib/wallet/WalletProvider";

const agentClient = createAgentClient();

/**
 * The book the agent screens show: the main account live (where the one agent trades), or in Demo Mode every agent's
 * own account (manual orders in the main account are not an agent's). Read every 15 s.
 */
function useAgentScreenBook(address: string | null): AccountBook | null {
  const demo = useDemo().status === "on";
  const main = useAccountBook(address, !demo);
  const [own, setOwn] = useState<AccountBook | null>(null);
  useEffect(() => {
    if (!demo || !address) return;
    let live = true;
    const read = () => agentClient.agents(address).then((list) => {
      if (live) setOwn(demoAgentsBook(list) ?? { equityMicro: null, positions: [], orders: [], triggers: [] });
    }).catch(() => undefined);
    void read();
    const t = setInterval(read, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [demo, address]);
  return demo ? (address ? own : null) : main;
}

const n = (v: string | null | undefined) => (v == null || v === "" ? NaN : Number(v));

/** The rows of one market (all markets when market is null): sells high to low, then buys, then triggers. */
export function openOrderRows(book: AccountBook, market: string | null) {
  const mine = (symbol: string) => !market || sameMarket(symbol, market);
  const orders = book.orders.filter((o) => mine(o.symbol)).slice().sort((a, b) => n(b.price) - n(a.price));
  const triggers = (book.triggers ?? []).filter((t) => mine(t.symbol));
  return { orders, triggers };
}

export function OpenOrdersTable({ book, market, signedOut }: { book: AccountBook | null; market: string | null; signedOut?: boolean }) {
  const rows: ReactNode[] = [];
  if (book) {
    const { orders, triggers } = openOrderRows(book, market);
    for (const o of orders) {
      const size = n(o.size ?? null), filled = n(o.filled ?? null);
      const pct = size > 0 && Number.isFinite(filled) ? (filled / size) * 100 : 0;
      rows.push(
        <tr key={"o" + o.symbol + (o.orderId ?? o.price) + o.side}>
          <td className="acct-l"><span className="acct-symbol">{o.symbol}</span> <Side side={o.side === "buy" ? "long" : "short"} /></td>
          <td className="acct-l">Limit{o.reduceOnly ? " · Reduce only" : ""}</td>
          <td className={o.side === "buy" ? "acct-up" : "acct-down"}>{qty(o.size)} {o.symbol}</td>
          <td>{price(o.price ?? null)}</td>
          <td>{usd(size * n(o.price ?? null))}</td>
          <td>{pct.toFixed(0)}%</td>
          <td>{o.reduceOnly ? "Yes" : "No"}</td>
        </tr>,
      );
    }
    for (const t of triggers) {
      rows.push(
        <tr key={"t" + t.symbol + t.kind + (t.triggerId ?? t.triggerPrice)}>
          <td className="acct-l"><span className="acct-symbol">{t.symbol}</span></td>
          <td className="acct-l">{t.kind === "take_profit" ? "Take profit" : "Stop loss"} · Mark trigger</td>
          <td>{t.size == null ? "Position" : qty(t.size) + " " + t.symbol}</td>
          <td>{price(t.triggerPrice)}</td>
          <td>--</td>
          <td>--</td>
          <td>Yes</td>
        </tr>,
      );
    }
  }
  const empty = signedOut ? "Connect and sign in to see your open orders." : !book ? "Loading your Phoenix account…" : "No open orders.";
  return (
    <div className="grid-orders">
      <Table empty={empty} head={[["Market", "l"], ["Type", "l"], "Size", "Price", "Order value", "Filled", "Reduce only"]}>{rows}</Table>
    </div>
  );
}

/** The Open orders tab body for the connected wallet. */
export function GridOpenOrders({ market }: { market: string | null }) {
  const { address } = useWallet();
  const book = useAgentScreenBook(address);
  return <OpenOrdersTable book={book} market={market} signedOut={!address} />;
}

/** "(15)" after the tab label once the account has been read. */
export function OpenOrdersCount({ market }: { market: string | null }) {
  const { address } = useWallet();
  const book = useAgentScreenBook(address);
  if (!book) return null;
  const { orders } = openOrderRows(book, market);
  return <>{" (" + orders.length + ")"}</>;
}
