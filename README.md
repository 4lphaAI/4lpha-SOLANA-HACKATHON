# 4lpha

Hosted perpetual futures agents on [Phoenix](https://phoenix.trade), where your own wallet (Solflare or Phantom) stays the owner of the account. You deposit USDC into your own Phoenix trader account and sign a start transaction. That transaction gives a per-user agent key permission to trade the account. The agent can trade, but it cannot withdraw. Only your wallet can take funds out, and the withdrawal also takes the permission back.

Every feature runs live on Solana mainnet: four agent strategies hired from the app, manual trading and the Sigma copilot. The on-chain proof is [below](#proof-on-mainnet).

| | |
|---|---|
| **App** | https://sol.4lpha.tech |
| **Demo** | https://sol.4lpha.tech/demo (1,000 virtual USDC on live Phoenix prices, no wallet needed, nothing is signed or sent) |
| **Docs** | https://docs.4lpha.tech/sol |
| **X** | https://x.com/4lpha_agent |

### Live agents to check

These agents were hired from the app with real USDC and run on Solana mainnet now. Each page is public, needs no wallet, and shows the agent's state, positions, open orders, PnL and activity with Solscan links.

| Agent | Market | Live run page | Agent key on Solscan |
|---|---|---|---|
| Grid | HYPE | [Open run](https://sol.4lpha.tech/marketplace/runs/ag_5c80a7da-757d-4ad7-87fa-421ffc37b27e) | [BtudFAbQ…](https://solscan.io/account/BtudFAbQUm7cBdLcCpTkQT8sjjMsmCgU81mXKASv4ECa) |
| Futures DCA | BTC | [Open run](https://sol.4lpha.tech/marketplace/runs/ag_dfaf7932-8236-482b-b3e1-a6ac66ecebea) | [EnE3faWC…](https://solscan.io/account/EnE3faWC69kVc75Y8LLbyTB1h5UDi96UNjLdPR1FgD5r) |
| Arbitrage | ETH | [Open run](https://sol.4lpha.tech/marketplace/runs/ag_0270b806-d6b5-4e09-9b0e-a7b533bb5969) | [F4HXgMDw…](https://solscan.io/account/F4HXgMDwahasA4AcNjSWdXAbvwddkzB6Bb8DmbpYNPP2) |
| Smart Switch | SOL | [Open run](https://sol.4lpha.tech/marketplace/runs/ag_f805f911-b97d-473a-b475-785624d1c302) | [AGzJTgnW…](https://solscan.io/account/AGzJTgnWnG4j4hT5vocW95ozawHwXrSydwBx3Hu3YDCv) |

The [marketplace](https://sol.4lpha.tech) lists every running agent. Start and agent transactions for each one are in [Proof on mainnet](#proof-on-mainnet).

Built for the Solana Foundation hackathon "Perps and Prediction Markets".

## How it works

1. **Connect Solflare or Phantom and sign in.** Sign-in is a message signature (Sign In With Solana). It moves nothing.
2. **Set up a Phoenix account if you do not have one.** You sign a setup message. 4lpha's fee payer pays for the account's activation.
3. **Pick a strategy, a market and a USDC amount.** The app checks every setting against the server's rules before you can continue. A review popup then shows the plan, the agent's permissions and the fees.
4. **Sign the start transaction in your wallet.** In one transaction it deposits your USDC into your Phoenix account and delegates trading to your agent key. The agent then runs around the clock. Arbitrage also asks you to sign its collateral swaps (see below).
5. **Stop when you want.** The agent cancels its orders and closes its position. Then you sign the withdrawal, which sends the USDC back to your wallet and returns the trading permission in the same transaction.

**Revoke is always available.** It returns the trading permission to your wallet at once. It is an emergency brake, not a normal exit: it does not cancel orders or close positions, so you close them yourself on Phoenix.

**If 4lpha disappears**, open [phoenix.trade](https://phoenix.trade) with the same wallet. You are the account owner and have full control there.

There is one agent per user, and it trades in your main Phoenix account. A new agent cannot start while that account holds positions or orders. Do not trade by hand in it while an agent runs.

## Proof on mainnet

### Agents hired from the app

Each agent below was hired at 20 USDC from [sol.4lpha.tech](https://sol.4lpha.tech) and runs on Solana mainnet. The owner's wallet signed only the start transaction. After that, the agent's transactions are signed by its agent key and 4lpha's fee payer, never by the owner. Each agent key's Solscan page lists its transactions. Counts are as of 2026-12-08.

| Agent | Market | Hired | Owner's start transaction (deposit and delegation) | Agent key on Solscan | Public run page |
|---|---|---|---|---|---|
| Grid | HYPE | 2026-12-07 | [vE6nmr4t…](https://solscan.io/tx/vE6nmr4tKmC24axgNaJr8YaPkfEjxaci59nGMEKmXKNCnh1xUfhsKHVANFdrW22FA4f72vwC6ppbeLJdMjY1GD3) | [BtudFAbQ…](https://solscan.io/account/BtudFAbQUm7cBdLcCpTkQT8sjjMsmCgU81mXKASv4ECa), 439 transactions, mostly the grid's limit orders | [Run](https://sol.4lpha.tech/marketplace/runs/ag_5c80a7da-757d-4ad7-87fa-421ffc37b27e) |
| Futures DCA | BTC | 2026-12-07 | [43nTrs95…](https://solscan.io/tx/43nTrs95GUhPZAcmCVH3mNrbUXwTCpGhkbf1puidLY4BdUCjsKbWJ2BctMfdw2PCAzpCQPZJraPCuNsLfhepxncP) | [EnE3faWC…](https://solscan.io/account/EnE3faWC69kVc75Y8LLbyTB1h5UDi96UNjLdPR1FgD5r), 295 transactions (orders and cancels); two rounds closed at take profit, round 1 opened in [5KYGtEpj…](https://solscan.io/tx/5KYGtEpj8qe2YbbbJ74sgFpuMVHD6hgsoy9eaA8gca445NK3qqXDvquPD1MYQLwYLXwvYfYpqbKhvY9MaLyxDT4e) | [Run](https://sol.4lpha.tech/marketplace/runs/ag_dfaf7932-8236-482b-b3e1-a6ac66ecebea) |
| Arbitrage | ETH | 2026-12-07 | [49cSAJ9o…](https://solscan.io/tx/49cSAJ9oa664ypwdLgw7j4ZW1kkQjPhN7ZoCKYCxtdeXSQoW4FmNuj9toQJ7AwPRgxenVbxfvrUgPHQcDVeK9rCg) | [F4HXgMDw…](https://solscan.io/account/F4HXgMDwahasA4AcNjSWdXAbvwddkzB6Bb8DmbpYNPP2), hedge opened by the agent (market order with a position stop): [3taDKWPX…](https://solscan.io/tx/3taDKWPXAYHniUqh9ndUPf3oFMkYhrV47Xsb2wcg5QuqHLkfjbkaH1BBVm79dgJvkext8LV1gyH1uyFh6BSQbCmb) | [Run](https://sol.4lpha.tech/marketplace/runs/ag_0270b806-d6b5-4e09-9b0e-a7b533bb5969) |
| Smart Switch | SOL | 2026-12-08 | [3W5hf4a2…](https://solscan.io/tx/3W5hf4a256if2jw5c1qjxW7bYuxiaJz7gdhN6xV1imnT36ZeYHXSqHnhqyWyVtfhCdiCassiKTJjGcLfrJKQikrF) | [AGzJTgnW…](https://solscan.io/account/AGzJTgnWnG4j4hT5vocW95ozawHwXrSydwBx3Hu3YDCv), switched from USDC into Arbitrage, hedge opened by the agent (market order with a position stop): [62nEgejq…](https://solscan.io/tx/62nEgejqN1k5Qxr8kviFJ2ZPZyypkxshuHT1gYXEvYMUNUZgPtTrYQBxhKDQjoxJJ6fHGyxkzJRr2ZXv84wPRZ7F) | [Run](https://sol.4lpha.tech/marketplace/runs/ag_f805f911-b97d-473a-b475-785624d1c302) |

The app's marketplace lists every running agent with its PnL, open orders and activity, each with a Solscan link.

### Manual trading

Owner-signed orders routed through 4lpha's Phoenix builder. Recent market orders from a user's wallet:

- [pPcKx8Bi…](https://solscan.io/tx/pPcKx8BifMhegYPfpXCx6iwDH78aaEze62iGMpf6nELpFLoqTGdhNDFNboMgP8yahCz65eJYfddeaSj6Zv6BwXY) and [Xeqh1X2a…](https://solscan.io/tx/Xeqh1X2a6vhDQeETbCvr7CMVPPRCGn4zWnNtLzbVHJtC2hoUfJdSYt3nxqKj8f4ZGXfN8HUDK26gm9HXv6x46PL) (2026-12-07)
- [4JJ7zw6b…](https://solscan.io/tx/4JJ7zw6bmvXV8pTWty7G8YbfJxBpYMTunegGMxivT8w3SqbPRnzXtPkHvfET51LWeBQvgE2UR42wfyD93JPgdQfe) and [5hMFG9hU…](https://solscan.io/tx/5hMFG9hUd1T3oZ2mf7tCnTybYKZ5B3Uo6ihrw6CQwPCYBmSoBtm54r1BSkhBkYKkj3UFT9T1NMRdiKQoJkhcHPgd) (2026-12-06)

The first check of every order type, on 2026-12-03, sent while the account was delegated to an agent key:

- Limit buy: [CHVU6RSE…](https://solscan.io/tx/CHVU6RSEtnJLkCWrZUvWpiuMd5HUw2iyGkQfYva45hqibH3ikF61DqYS24XsSM6VPFdP4mW19WkcGgExZBHLQEg)
- Market sell with an attached reduce-only stop: [3s8odWro…](https://solscan.io/tx/3s8odWro3mCbTKffrYLqcEbeHZcXmK9qVG1PnPDcggtoK85UQoBakjxrzQ4Xk7au8n1vXsPSeo4DmmZ3iJbVFVYg)
- Reduce-only close: [36zQFCCH…](https://solscan.io/tx/36zQFCCHX4cvknWBmjBvqN9zXob1XQ5b6r4oDPWuDQZrUz2RQkv5avVGzTa9wNCSHdskGC2qMFxPaj8Kq9vzfKpt)
- Cancel the resting order: [BKX6gB7Q…](https://solscan.io/tx/BKX6gB7QwotRdbS3hkJpARLJ5kk5uvbB1NTgxpAq1x5tr9LhjSKDMhvYPCdnmZfQVHuConBzXEnd1i3NWkuTYyD)
- Cancel the stop: [44puPZ2v…](https://solscan.io/tx/44puPZ2vCHPWECo6CcHgb3QGHBjXScBdhKhAGFR2ucTSL4sDhtYyA9uoBjNgYxQJwYVW86RVwyv2mEiDP8nwnuiX)

### Custody building blocks

| Check | Transaction |
|---|---|
| Activate a new Phoenix trader, paid by 4lpha's fee payer | [3f6Dg2km…](https://solscan.io/tx/3f6Dg2kmyRquqyF7CMM8BsmxymLvdXH5fZkFBr4GR8dwbTA9ao1rSEoVpQWCDt8jW7Vrekp1yRTzutAC49HhjNRU) |
| Deposit and delegation in one owner signature | [2fg6TfqG…](https://solscan.io/tx/2fg6TfqGBYpTtXm4mcWeG7pcvVWzJCo73zGGtH1v3CvZa2dQTmPsEX2XrsUBBKbEPqNbWyGvjpRUMxWhVTQoENi2) |
| Order and on-chain stop signed by the agent key, owner not signing | [4zASBWXe…](https://solscan.io/tx/4zASBWXeQoeeautLVHEXJ1rX7WRFAAv6hWPicYkqK8NzBuEbabgZ3HZAL8xMMHnjpb1qm4hB7hsjZUJX1XkL4CGN) |
| Withdraw and revoke in one owner transaction | [5AsG8fMP…](https://solscan.io/tx/5AsG8fMPvtKum4V5xmNm3ZmBZWxJkxjJqQNc2Yier8PDTcVmMmd2LJNDTRn8jTZQzzUce2R82wCWzWSx77jbpGSG) |

## Custody and safety

**Owner and agent key.** Your wallet (Solflare or Phantom) is the Phoenix trader account's authority. Only the owner can deposit, withdraw and change the delegation. The agent key is a Privy server wallet, one per user. Phoenix's `DelegateTrader` sets it as the account's `position_authority`. It can trade your main account (place and cancel orders and on-chain stops). It cannot withdraw.

**The agent key cannot move value out.** We built each attack as a transaction signed by the agent key and simulated it against a funded, delegated mainnet account. Phoenix rejected every withdraw variant, every transfer to another trader, escrow sends, re-delegation and changes to account settings. These checks were simulations, not live attempts. Some risks remain:

- Trading losses.
- Builder fees on orders the agent key routes through a builder. Phoenix's builder program currently caps them on-chain at 10 bps per order.
- On Arbitrage accounts, the start transaction turns on Phoenix's collateral swap preference. With it on, the agent key could also swap collateral, possibly at a bad price. 4lpha's agents never sign a swap: you sign each one.

**A policy on every agent key.** Each agent wallet sits under a Privy policy that allows the programs a real agent transaction contains. In live signing tests it refused plain SOL and USDC transfers, arbitrary messages and orders wrapped through a builder. A separate key quorum owns the policy, so the server that signs cannot rewrite it.

**The HTTP server holds no signing key.** The plane's HTTP API refuses to start if an agent signing secret is in its environment. Only the hosted agent workers sign.

**4lpha pays the agent's gas.** A 4lpha fee-payer key co-signs agent transactions, so agent keys hold nothing and you never fund gas for the agent. Your wallet still needs a small amount of SOL for the transactions you sign yourself: start, swaps, withdrawal.

**Code builds every number in a transaction.** Amounts, prices, sizes and addresses come from code, never from the language model. The copilot only maps your words to fields, and code parses each number from your own text. A number you did not write is refused.

**Checked before you sign.** Before your wallet opens, the browser and the web server each check the transaction independently against what you reviewed. They also simulate the balance changes. If a transaction does not match, nothing is signed or sent.

**Caps and fail-closed defaults.** These are enforced in code:

- Every strategy is behind a flag that is off unless set. Deploy has its own flag, also off by default.
- A global kill switch.
- Minimum and maximum amounts per agent, plus a server-wide ceiling.
- Leverage caps.
- Mandatory stops where the strategy needs them.
- An agent holds instead of acting when the account does not match what it expects, for example when positions it did not open appear.

## Strategies and tools

Agents trade the SOL, BTC, ETH and HYPE perps.

| Name in the app | What it does | Status |
|---|---|---|
| **Grid** | You set the range, the number of grids, the leverage and stops outside the range. The agent keeps post-only limit orders resting, refills them on fills and keeps an on-chain stop. Pause cancels the resting orders and keeps the position and its stop. | Live on mainnet: a HYPE agent hired from the app, running since 2026-12-07. |
| **Futures DCA** | One market and one side (long or short), up to 3x. A base order, then safety orders on the losing side. The take profit is measured from the average entry, and the stop loss covers the whole position. A take profit starts the next round. A stop loss ends the agent. | Live on mainnet: a BTC agent hired from the app, running since 2026-12-07. |
| **Arbitrage** (Neutral Carry) | Delta-neutral funding carry inside your account. Most of the USDC becomes spot collateral (long), and the agent shorts the same size on the perp to collect funding, with no leverage. You pick one of three safety levels for the USDC buffer, locked while the agent runs. **You sign every collateral swap.** At start you sign Phoenix's login message (it moves nothing), then the start transaction, then the swap. The agent opens the short after the swap lands. To stop, you sign the swap back, then the withdrawal. If funding turns against the position, the agent keeps the hedge and asks you to stop. | Live on mainnet: an ETH agent hired from the app, hedged since 2026-12-07. |
| **Smart Switch** (Regime Switch) | Switches inside the same account between Grid and Arbitrage. A trend indicator (ADX on 4-hour candles) decides: Grid while the market moves in a range, Arbitrage in a trend when funding is high enough, USDC otherwise. You sign Phoenix's login message at hire, and each move into Arbitrage needs your swap signature. The wallet prompt opens only while the app is open; until you sign, the agent waits in USDC. In backtests it did worse than Arbitrage alone, and the app says so. | Live on mainnet: a SOL agent hired from the app switched from USDC into Arbitrage on 2026-12-08. |
| **Manual trading** | The Trade screen lists active Phoenix perps, with a chart and order book. Your wallet (Solflare or Phantom) signs each order, routed through 4lpha's Phoenix builder. It covers deposits, take profit and stop loss, positions and open orders. Locked while an agent is active. | Live on mainnet: limit, market, attached stop, close and cancel. |
| **Sigma copilot** | Chat in a full page or a side panel, Analyze cards on the Trade screen, and Ask AI on most strategy screens. It helps pick a strategy and settings, which code then validates. On the Trade screen you can type an order, for example "long $100 BTC with 10% stop loss". The card shows how your words were read and the numbers code computed, and "Review order" fills the manual ticket for you to review and sign in your wallet. Outside the Trade screen, chat orders go to a paper account with practice funds. | Live on [sol.4lpha.tech](https://sol.4lpha.tech). |
| **Demo Mode** | Every screen above on 1,000 virtual USDC at live Phoenix prices, with no wallet. Nothing is signed or sent. | Live at [sol.4lpha.tech/demo](https://sol.4lpha.tech/demo). |

## Architecture

```mermaid
flowchart TB
    subgraph browser["User's browser"]
        wallet["Solflare or Phantom<br/>owner of the Phoenix account"]
        app["4lpha web app"]
    end

    subgraph servers["4lpha servers"]
        web["web: Next.js server routes<br/>check and simulate every transaction before signing<br/>Sigma copilot, market data"]
        plane["plane: HTTP API, Hono<br/>validates settings, builds owner transactions<br/>holds no signing key"]
        db[("Postgres<br/>agents, operations, activity")]
        workers["agent supervisor<br/>one worker per agent"]
    end

    subgraph signing["Agent signing"]
        privy["Privy server wallet<br/>one agent key per user<br/>program allowlist policy"]
        feepayer["4lpha fee payer<br/>pays the agent's gas"]
    end

    subgraph solana["Solana mainnet"]
        rpc["Helius RPC"]
        phoenix["Phoenix perps<br/>the user's own trader account"]
    end

    data["Phoenix public API, CoinGecko, LLM"]

    app <-->|"sign in, sign start, swaps, orders, withdraw"| wallet
    app -->|"same-origin /api only"| web
    web --> plane
    plane --> db
    workers --> db
    workers -->|"sign request"| privy
    workers -->|"co-sign"| feepayer
    web -->|"owner-signed transactions"| rpc
    plane -->|"owner-signed transactions"| rpc
    workers -->|"agent transactions: trade only, never withdraw"| rpc
    rpc --> phoenix
    web -.-> data
    plane -.-> data
```

- **Owner path:** the wallet signs in the browser. The web server checks the bytes against what the user reviewed, then the transaction is sent. Only the owner can deposit, withdraw and change the delegation.
- **Agent path:** each agent's worker decides from market data, asks Privy to sign with that user's agent key (the policy allows Phoenix trading programs only), and 4lpha's fee payer co-signs.
- **Plane:** Node.js and TypeScript (strict ESM), Hono, Postgres, `@ellipsis-labs/rise` 0.12.1 (Phoenix's Rise SDK), `@solana/kit` 8, Privy server wallets (`@privy-io/node`), Helius RPC.
- **Web:** Next.js 16 and React 19. Wallets connect through Wallet Standard (`@wallet-standard/react`) with `@solana/kit`. The browser reaches the plane only through a same-origin proxy route.
- **Market data:** mark price, candles, funding and order books come from the Phoenix public API, with no key needed. CoinGecko on-chain pool candles provide the spot context line.

### Repository layout

```
src/                      plane
  http/                   HTTP API (Hono)
  venue/phoenix/          the only module that talks to Phoenix
  signer/privy/           the only module that signs for agents
  chain/deploy/           start, withdraw, revoke and swap transactions
  strategies/             neutral-carry, grid, futures-dca, regime
  executor/ workers/      sending, reconciliation, strategy workers
  store/                  Postgres
test/                     plane tests (node:test, offline fixtures)
web/                      Next.js app: screens, Sigma copilot, server routes
packages/phoenix-manual/  Phoenix builders and checks for owner-signed orders,
                          deposits, owner actions and swaps (used by plane and web)
scripts/                  hosted agent workers and their supervisor (dry unless --live)
data/                     stored price history behind the Grid and Futures DCA distributions
```

## Running locally

> **Phoenix has no devnet.** Anything live runs on Solana mainnet with real funds. Use tiny amounts.

### Prerequisites

- Node.js 22.18 or newer, with npm. The plane runs TypeScript directly. The web app alone needs 22.12 or newer.
- PostgreSQL (the plane creates its tables on start).
- A Solana mainnet RPC endpoint, and the Solflare or Phantom browser extension.
- For hosted agents: a Privy app with an agent policy and two key quorums, and a fee-payer keypair funded with a little SOL.

### Install

```sh
npm ci --ignore-scripts              # plane, at the repository root
cd web && npm ci --ignore-scripts    # web app
```

### Configure

Copy `.env.example` to `.env` at the repository root and fill in what you need. Never commit either file below.

- **`.env.http`:** the plane's HTTP server (`npm start`) reads only this file. Put the plane core, agent wallet creation, Phoenix session and flag names there. Never put `PRIVY_AUTHORIZATION_KEY` or `FEE_PAYER_SECRET` in it: the HTTP server refuses to start if either is set.
- **`.env`:** the web app reads only its own names from it. The agent supervisor takes its variables from the process environment.
- On a host such as Railway, set the same names as service variables instead of files.

| Purpose | Variables |
|---|---|
| Plane core | `PORT`, `DATABASE_URL`, `SOLANA_RPC_URL`, `PHOENIX_API_URL`, `SESSION_SECRET`, `SIWS_DOMAIN`, `FLIGHT_BUILDER_AUTHORITY`, `KILL_SWITCH` |
| Agent wallet creation (HTTP plane) | `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `PRIVY_POLICY_ID`, `PRIVY_OWNER_QUORUM_ID`, `PRIVY_SIGNER_QUORUM_ID`, `FEE_PAYER_ADDRESS` |
| Agent signing (workers only) | the Privy names above, plus `PRIVY_AUTHORIZATION_KEY`, `FEE_PAYER_SECRET` |
| Owner's Phoenix session (Arbitrage, Smart Switch) | `PHOENIX_SESSION_KEY`, `PHOENIX_SESSION_KEY_PREVIOUS` |
| Feature flags (off unless set to `1`) | `STRATEGY_GRID_ENABLED`, `STRATEGY_FUTURES_DCA_ENABLED`, `STRATEGY_NEUTRAL_CARRY_ENABLED`, `STRATEGY_REGIME_ENABLED`, `OWNER_ACTIONS_ENABLED` (deploy), `MANUAL_TRADING_ENABLED`, `MANUAL_SOLFLARE_ASSERTIONS`, `OWNER_SOLFLARE_ASSERTIONS` |
| Account activation budget (optional) | `ONBOARDING_SPONSOR_CONFIG` |
| Web app | `PLANE_URL`, `WEB_SOLANA_RPC_URL`, `COINGECKO_API` or `COINGECKO_DEMO_API`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL`, `NEXT_PUBLIC_SOLANA_CLUSTER`, `SITE_URL` |

The web app runs without any key: Phoenix data needs none. Without a CoinGecko key the spot line is hidden. Without an LLM key the copilot says it is not configured.

### Run

```sh
npm start                                   # plane HTTP API (reads .env.http), at the repository root
cd web && npm run build && npm start        # web app (production build)
npm run agents:host                         # agent supervisor, dry: workers read only and send nothing
```

For development, `cd web && npm run dev` serves the web app with hot reload.

The supervisor signs and sends only when started with `npm run agents:host -- --live --max-usdc=20`, with the agent signing variables in its environment. Live mode is always typed by the operator. Closing the supervisor detaches the workers: their orders and on-chain stops stay, and the next start resumes.

### Tests

```sh
npm test && npm run typecheck                              # plane: node:test, offline
cd web && npm test && npm run typecheck && npm run lint    # web: vitest, tsc, oxlint
```

Plane tests that need Postgres are skipped when no database is available.

## Credits

- [Phoenix](https://phoenix.trade): the perpetual futures venue, its public API and the [Rise SDK](https://github.com/Ellipsis-Labs/rise-public).
- [Solflare](https://solflare.com) and [Phantom](https://phantom.com): the owner's wallet.
- [Privy](https://privy.io): server wallets and signing policies for agent keys.
- [Helius](https://www.helius.dev): Solana RPC (hackathon perk).
- [Jupiter](https://jup.ag): liquidity for the collateral swaps Phoenix builds.
- [CoinGecko](https://www.coingecko.com): on-chain spot price data, credited wherever it appears in the app.

## License

License: to be decided.
