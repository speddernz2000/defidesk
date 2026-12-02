# DeFi Tracker (web)

BTC/ETH prices, Uniswap pools, an Aave wallet tracker, a liquidity calculator, paper (test-money) LP trading and an AI advisor.
It's a plain static web app (no build step, no server, no accounts) that installs on an iPad or phone as a Home Screen app.

## Install on an iPad / iPhone
1. Open the site's address in **Safari**.
2. Tap **Share** → **Add to Home Screen** → **Add**.
3. Open it from the new icon — it runs full-screen like an app.

## Your data stays on the device
Except on the hosted, signed-in site: there, wallet addresses, tracked pools, paper positions and paper bots also sync to your own account (`worker/`, Cloudflare D1). AI keys never leave the device.

Everything you save (tracked pools, wallet addresses, paper positions, AI keys) lives in that browser's local storage on that device.
Nothing is sent to any server of ours — there isn't one. The app talks directly to CoinGecko, GeckoTerminal, the Aave API, public RPC nodes and your chosen AI provider.

- Wallet tracking is **read-only** and only needs a public address. Never enter a seed phrase or private key.
- AI keys are stored in the browser on that device and sent only to the provider you chose. Use a key you can revoke.
- Clearing Safari's website data for this site erases your saved data.

## Run locally
```
cd web && python3 -m http.server 8099
```
then open http://localhost:8099.

## Not financial advice
Estimates (APR, fees, liquidation prices) are simplified models, and paper trading is simulated.

## Real LP tab (real money)

`js/real.js` + `js/chain.js` open and close real Uniswap V3 positions on Base from the user's own MetaMask, without leaving the page (web only; the Mac app has no wallet extension). A "Test network" switch uses Base Sepolia with fake tokens.

Safety rules the code follows: keys never enter the app; every transaction is previewed and needs a typed `CONFIRM`; contract addresses are fixed in `chain.js` and the pool must match the official factory; approvals are for the exact amount only; pool price must be within 2% of the market price and may not move more than 0.5% during confirmation; a dry run (`eth_call`) must pass before the wallet opens; positions go only to the connected account; nothing from this tab is saved or synced; chain text is inserted as text, never HTML. `_headers` sets a strict Content-Security-Policy, so any new external host the app calls must be added to `connect-src` there.
