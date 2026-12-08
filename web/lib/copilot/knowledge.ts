// The 4lpha knowledge library for Sigma: short, plain answers about 4lpha on Solana (what it is, custody,
// withdrawals, fees, how to start, risks, controls, FAQ). Adapted for the Solana edition from the public
// 4lpha docs (web/docs/4LPHA-DOCS-SOURCE.md): only what this app ships. Returned by the about_4lpha tool, so
// the model answers from these texts instead of from memory. Figures that change (fees, caps) come from code
// next to the entries, not from these texts.

export type KnowledgeLink = { label: string; url: string };
export type KnowledgeEntry = { id: string; title: string; patterns: RegExp[]; answer: string; links?: KnowledgeLink[] };

export const HOMEPAGE = "https://sol.4lpha.tech";
export const DOCS = "https://docs.4lpha.tech";
const SITE: KnowledgeLink = { label: "4lpha on Solana", url: HOMEPAGE };
const DOCS_LINK: KnowledgeLink = { label: "4lpha docs", url: DOCS };

export const KNOWLEDGE: KnowledgeEntry[] = [
  {
    id: "what_is_4lpha",
    title: "What 4lpha is",
    patterns: [/what\s+is\s+4lpha|who\s+(are|is)\s+(you|4lpha)|about\s+4lpha|tell\s+me\s+about\s+(4lpha|this\s+app)|what\s+does\s+(4lpha|this\s+app)\s+do|4lpha\s+là\s+gì|giới\s+thiệu/i],
    answer:
      "4lpha on Solana is a marketplace of trading agents for perpetual futures on Phoenix. You connect your Solflare wallet, pick a strategy (Arbitrage, Grid, Smart Switch or Futures DCA), deposit USDC and approve one start transaction. The agent then trades around the clock inside the limits you reviewed, while your wallet stays the owner of the Phoenix account: the agent can trade, it cannot withdraw. You can also trade by hand, or type an order in chat. Sigma is the copilot that explains, prepares and hands off; you sign. The goal is automation with boundaries, not unrestricted trading.",
    links: [SITE, DOCS_LINK],
  },
  {
    id: "how_it_works",
    title: "How 4lpha works",
    patterns: [/how\s+(does\s+)?(4lpha|it|this|the\s+app)\s+work|how\s+do(es)?\s+(the\s+)?agents?\s+work|hoạt\s+động\s+(thế|như)\s+nào/i],
    answer:
      "Choose a strategy that fits your goal, review its settings and limits, then start it with your Solflare wallet. Starting registers your Phoenix account if needed, deposits USDC and delegates trading to a per-user agent key (Phoenix's position authority). From then on the agent places, refills and closes orders for that strategy without asking you for every routine action, but it cannot widen its own scope because a model or a market signal suggests it. The dashboard shows equity, positions, fees and every action with a Solscan link. Stop and withdraw ends it: the agent closes positions, you sign the withdrawal, and the delegation returns to your wallet.",
    links: [DOCS_LINK],
  },
  {
    id: "custody",
    title: "Custody and safety",
    patterns: [/is\s+(my\s+)?(money|fund|funds|deposit)\s+safe|safe\s+to\s+use|custod|who\s+(holds|controls|owns)|private\s+key|seed\s+phrase|trust|can\s+4lpha\s+(take|steal|move)|an\s+toàn|giữ\s+tiền/i],
    answer:
      "Your Solflare wallet owns your Phoenix account, always. 4lpha never asks for or holds your seed phrase or private key. The agent trades with its own key, which your wallet authorizes with Phoenix's DelegateTrader: that key can place and cancel orders and, for Arbitrage, swap collateral inside your account, but it cannot withdraw or transfer funds out. Revoke is one button at any time, and withdrawing returns the authority to your wallet. Automation is not a guarantee: prices, funding, liquidity and execution timing still decide the outcome, and the agent can lose money within its limits.",
    links: [DOCS_LINK],
  },
  {
    id: "withdraw",
    title: "Can the agent or 4lpha withdraw my funds?",
    patterns: [/withdraw|rút\s+tiền|take\s+my\s+(money|funds)|move\s+my\s+(money|funds)|send\s+(my\s+)?(money|funds)/i],
    answer:
      "No. Only your Solflare wallet can withdraw from your Phoenix account. The agent's key is a position authority: it can trade inside your account and cannot withdraw, transfer or send funds anywhere. Sigma, the copilot, never moves money on its own either; deposits and withdrawals are transactions you sign. To take your money out, use Stop and withdraw: the agent closes its positions back to USDC, then you sign the withdrawal, which by default also returns the trading authority to your wallet. If 4lpha ever disappeared, you could open phoenix.trade with the same wallet and keep full control.",
    links: [DOCS_LINK, { label: "Phoenix", url: "https://phoenix.trade" }],
  },
  {
    id: "fees",
    title: "Fees and costs",
    patterns: [/\bfees?\b|\bcosts?\b|charge|commission|how\s+much\s+(does\s+it|do\s+you)\s+(cost|charge)|phí|chi\s+phí/i],
    answer:
      "Costs you should expect: Phoenix's trading fees on every fill (maker and taker rates are listed with each strategy), the swap cost and slippage of Arbitrage's spot leg, and funding, which you pay or receive every hour depending on your side. Network fees for agent transactions are paid by 4lpha's fee payer, so your agent never needs SOL for gas. Small positions can be uneconomic once entry and exit costs are counted; Sigma's carry check shows the break-even before you start. Sample prices or performance figures are never a fee schedule; the rates that apply are the ones shown before you sign.",
    links: [DOCS_LINK],
  },
  {
    id: "how_to_start",
    title: "How to start",
    patterns: [/how\s+(do|can|should)\s+i\s+(start|begin|get\s+started|sign\s+up|use\s+(it|this|4lpha))|get(ting)?\s+started|first\s+steps?|connect\s+(my\s+)?(wallet|solflare)|solflare|bắt\s+đầu|kết\s+nối\s+ví/i],
    answer:
      "1. Install Solflare and hold USDC on Solana. 2. Connect Solflare on sol.4lpha.tech and sign in with a message (it moves nothing). 3. Pick a strategy in the marketplace and read its permissions, limits and history. 4. Choose the market, amount and preset, then approve the start transaction in Solflare: it registers your Phoenix account if needed, deposits USDC and delegates trading to your agent key. 5. Watch the dashboard; Pause, Stop and withdraw, and Revoke are always visible. Prefer to trade yourself? Use the Trade screen, or type an order such as \"long $50 SOL with 10% stop loss\" in chat and review it before you sign.",
    links: [SITE],
  },
  {
    id: "strategies",
    title: "Strategies you can run",
    patterns: [/what\s+(agents|strategies)|which\s+(agents|strategies)|list\s+(of\s+)?(agents|strategies)|what\s+can\s+i\s+(run|do)\s+(here|with\s+4lpha)|chiến\s+lược\s+nào/i],
    answer:
      "Arbitrage (delta-neutral funding arbitrage, also called cash-and-carry): holds spot collateral and an equal short perp in your Phoenix account and collects funding while it is positive; only assets in Phoenix's spot collateral registry. Grid: resting limit orders across a range you set, refilled on fills, with mandatory stops outside the range. Smart Switch: runs Grid when the market ranges and Arbitrage when it trends with positive funding, and waits when neither fits. Futures DCA: a marketplace setup that opens a long or short and adds to it in steps as price moves against it, at up to 3x. Besides agents: manual trading on the Trade screen and chat orders on any active Phoenix market.",
    links: [DOCS_LINK],
  },
  {
    id: "agent_permissions",
    title: "What the agent can do with my funds",
    patterns: [/what\s+can\s+(the\s+)?(agent|sigma|bot)\s+do|agent'?s?\s+permissions?|what\s+is\s+the\s+agent\s+allowed|quyền\s+của\s+agent/i],
    answer:
      "The agent can only do its strategy's job inside your own Phoenix account: place, cancel and refill orders on the market you chose, set stops, and for Arbitrage swap collateral between USDC and the spot asset to stay delta-neutral. It cannot withdraw, transfer or send funds, cannot add margin from your wallet, and cannot trade outside the limits you reviewed. Pause stops new actions but leaves positions open; Stop and withdraw closes them; Revoke removes the agent's authority on chain. In chat, Sigma prepares orders and setups; in live full access it can place chat orders within fixed caps, and you can turn that off at any time.",
    links: [DOCS_LINK],
  },
  {
    id: "controls",
    title: "Pause, stop, revoke",
    patterns: [/\bpause\b|\bstop\b.*\b(agent|bot)\b|turn\s+off|revoke|cancel\s+(my\s+)?agent|dừng|tạm\s+dừng/i],
    answer:
      "Pause: 4lpha stops sending new actions for the agent; open positions stay exposed. Stop and withdraw: the agent closes its positions back to USDC, then you sign the withdrawal, which also returns the trading authority to your wallet. Revoke: one Solflare transaction that removes the agent key's authority on Phoenix, available at any time, separate from closing positions. A submitted action is not automatically a completed one: the activity list shows pending, done, failed or being checked, and a timeout is never treated as a failure without checking the chain first.",
    links: [DOCS_LINK],
  },
  {
    id: "risks",
    title: "Risks",
    patterns: [/\brisks?\b|lose\s+money|can\s+i\s+lose|downside|what\s+can\s+go\s+wrong|rủi\s+ro/i],
    answer:
      "Automation changes how a strategy is run; it does not make it risk-free. Arbitrage: funding can turn negative, the spot leg can be sold by Phoenix's automatic collateral conversion if the USDC buffer runs low, and entry and exit costs can exceed the funding earned. Grid: a strong trend leaves the position on one side, and stops can realize losses. Leveraged orders can be liquidated; a stop is not a guaranteed fill price. Shared risks: Phoenix, Solana and oracle availability, and model or data errors. Historical validation is not a guarantee of future results.",
    links: [DOCS_LINK],
  },
  {
    id: "chains",
    title: "Which chain",
    patterns: [/\bchains?\b|blockchain|network|which\s+(network|chain)|solana\s+only|evm|ethereum\s+network|mạng\s+nào|chuỗi/i],
    answer:
      "This edition of 4lpha runs on Solana. Everything in this app happens there: your Solflare wallet, USDC deposits and withdrawals, the agents, and every order, all on Phoenix perpetual futures. To use it you need a Solflare wallet and USDC on Solana, nothing else. Network fees for the agent's own transactions are paid by 4lpha, and the deposit and withdrawal you sign are ordinary Solana transactions.",
    links: [SITE],
  },
  {
    id: "status",
    title: "What is live and how results are shown",
    patterns: [/is\s+(it|this|4lpha)\s+live|production|beta|audited?|track\s+record|proof|evidence|how\s+do\s+you\s+(show|measure)\s+(results|returns)/i],
    answer:
      "4lpha is code-backed and its status is disclosed: what runs, what was checked on mainnet and what is still being validated. Figures shown as history are labelled as history: backtests by year (including weak years) next to Phoenix's own shorter history, and the funding rate now is never presented as an expected return. Grid is shown through the spread of past outcomes (win rate, median, worst 10 %), never a single profit number. Historical validation is not a guarantee of future results.",
    links: [DOCS_LINK],
  },
  {
    id: "who_can_use",
    title: "Who can use it",
    patterns: [/who\s+can\s+use|available\s+in|my\s+country|\b(us|usa|uk|canada)\b\s+(users?|residents?|citizens?)|restricted|kyc/i],
    answer:
      "You need a Solflare wallet and USDC on Solana; signing in is a wallet message that moves nothing. The app has no sign-up form or identity check of its own. Trading happens on Phoenix, and Phoenix's terms of service exclude residents and citizens of the United States, Canada and the United Kingdom. Check those terms for your own situation before you deposit or trade.",
    links: [{ label: "Phoenix terms", url: "https://phoenix.trade/terms-of-service" }],
  },
];

/** The entries that answer a question, best first (pattern matches), or the asked topic ids. */
export function findKnowledge(question: string, topics: string[] = [], limit = 3): KnowledgeEntry[] {
  const byId = KNOWLEDGE.filter((e) => topics.includes(e.id));
  const scored = KNOWLEDGE.map((e) => ({ e, score: e.patterns.reduce((n, re) => n + (re.test(question) ? 1 : 0), 0) }))
    .filter((x) => x.score > 0 && !topics.includes(x.e.id))
    .map((x) => x.e);
  const out = [...byId, ...scored].slice(0, limit);
  return out.length ? out : KNOWLEDGE.filter((e) => e.id === "what_is_4lpha");
}
