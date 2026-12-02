// Real LP tab: open and close real Uniswap V3 positions from the user's own wallet (MetaMask), without leaving the page.
//
// Safety model (read before changing anything):
//  * Keys never touch this app. Every transaction is built here, shown in full, then signed inside the wallet.
//  * Contract addresses are fixed in chain.js. The pool is re-read from the chain and must match the official factory.
//  * Nothing from this tab is saved or synced: no wallet address, no positions. It reads live from the chain each time.
//  * Chain data (token names etc.) is untrusted text: it is only ever inserted as text, never as HTML.
import { h, usd, short } from './util.js';
import { topPoolsCached, paperInfo, version } from './api.js';
import { rangeEditor } from './range.js';
import { rangeBar } from './charts.js';
import * as C from './chain.js';

const PRESETS = [
  { id: 'tight', name: 'Tight', blurb: '±3%', b: [-3, 3] }, { id: 'standard', name: 'Standard', blurb: '±8%', b: [-8, 8] },
  { id: 'wide', name: 'Wide', blurb: '±20%', b: [-20, 20] }, { id: 'custom', name: 'Custom', blurb: 'set bounds' }, { id: 'full', name: 'Full range', blurb: 'never out' },
];
const GAS_RESERVE_ETH = 0.0005;          // keep this much ETH for gas when paying with ETH
const MAX_PRICE_GAP = 0.02;              // pool price may differ from the market price by at most 2%
const MAX_MOVE = 0.005;                  // abort if the pool price moves more than 0.5% between review and send

const clean = (s) => String(s).replace(/[^A-Za-z0-9.+\- ]/g, '').slice(0, 12) || '?';
const KNOWN = { '0x4200000000000000000000000000000000000006': 'WETH', '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf': 'cbBTC', '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22': 'cbETH', '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452': 'wstETH' };
const knownSet = (chain) => new Set(Object.keys(KNOWN).map((a) => a.toLowerCase()).concat(Object.keys(chain.stables).map((a) => a.toLowerCase())));
const num = (raw, dec, d = 6) => { const v = C.fromUnits(raw, dec); return v === 0 ? '0' : v < 0.000001 ? '<0.000001' : v.toLocaleString('en-US', { maximumFractionDigits: v >= 1000 ? 2 : d }); };

// ---------- pure maths (exported for tests) ----------
export const usdPrice = (sqrtX96, d0, d1, volIs0) => { const p01 = C.sqrtFromX96(sqrtX96) ** 2 * 10 ** (d0 - d1); return volIs0 ? p01 : 1 / p01; };
export const tickUsd = (tick, d0, d1, volIs0) => { const p01 = C.tickToPrice(tick) * 10 ** (d0 - d1); return volIs0 ? p01 : 1 / p01; };
/** Build the numbers for a new position. bounds = {lo, hi} in % from the current price, or null for full range. Throws on anything unsafe. */
export function buildPlan({ sqrtX96, tick, spacing, d0, d1, volIs0, bounds, amountUsd, slippage }) {
  const P = usdPrice(sqrtX96, d0, d1, volIs0);
  if (!(P > 0) || !(amountUsd > 0)) throw new Error('Enter an amount above zero.');
  let tl, tu;
  if (!bounds) { tl = Math.ceil(C.MIN_TICK / spacing) * spacing; tu = Math.floor(C.MAX_TICK / spacing) * spacing; }
  else {
    if (!(bounds.lo < 0 && bounds.hi > 0 && bounds.lo > -100)) throw new Error('Lower bound must be below the price and upper bound above it.');
    const rawOf = (usdP) => (volIs0 ? usdP : 1 / usdP) * 10 ** (d1 - d0);
    const a = C.priceToTick(rawOf(P * (1 + bounds.lo / 100))), b = C.priceToTick(rawOf(P * (1 + bounds.hi / 100)));
    tl = C.floorTick(Math.min(a, b), spacing); tu = C.ceilTick(Math.max(a, b), spacing);
    tl = Math.max(tl, Math.ceil(C.MIN_TICK / spacing) * spacing); tu = Math.min(tu, Math.floor(C.MAX_TICK / spacing) * spacing);
  }
  if (!(tl < tick && tick < tu)) throw new Error('The range must contain the current price.');
  const sp = C.sqrtFromX96(sqrtX96), u = C.unitAmounts(sp, tl, tu);
  const unitUsd = (u.a0 / 10 ** d0) * (volIs0 ? P : 1) + (u.a1 / 10 ** d1) * (volIs0 ? 1 : P);
  const L = amountUsd / unitUsd, want0 = L * u.a0, want1 = L * u.a1;
  const desired0 = C.toUnits(want0 / 10 ** d0, d0), desired1 = C.toUnits(want1 / 10 ** d1, d1);
  const keep = 1 - slippage;
  const loUsd = tickUsd(volIs0 ? tl : tu, d0, d1, volIs0), hiUsd = tickUsd(volIs0 ? tu : tl, d0, d1, volIs0);
  return { price: P, tickLower: tl, tickUpper: tu, desired0, desired1, min0: C.toUnits((want0 / 10 ** d0) * keep, d0), min1: C.toUnits((want1 / 10 ** d1) * keep, d1),
    lowerUsd: bounds ? loUsd : null, upperUsd: bounds ? hiUsd : null };
}
/** Raw token amounts held by a position. */
export function positionAmounts(liquidity, tl, tu, sqrtX96) {
  const u = C.unitAmounts(C.sqrtFromX96(sqrtX96), tl, tu), L = Number(liquidity);
  return { r0: BigInt(Math.floor(L * u.a0)), r1: BigInt(Math.floor(L * u.a1)) };
}

// ---------- wallet ----------
function findProvider() {
  return new Promise((resolve) => {
    let found = null;
    const onAnnounce = (e) => { if (e.detail?.info?.rdns === 'io.metamask') found = e.detail.provider; };
    window.addEventListener('eip6963:announceProvider', onAnnounce);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    setTimeout(() => {
      window.removeEventListener('eip6963:announceProvider', onAnnounce);
      const w = window.ethereum;
      resolve(found || (w?.providers ? w.providers.find((p) => p.isMetaMask) || w.providers[0] : w) || null);
    }, 150);
  });
}

export function mount(root) {
  const st = { provider: null, account: null, chainKey: 'base', pools: [], poolId: '', preset: 'standard', lowerPct: -8, upperPct: 8, amount: 100, slippage: 1, payEth: true,
    loading: false, err: '', info: null, positions: [], posBusy: false, posNote: '', busy: false, message: null, pending: 0 };
  const chain = () => C.CHAINS[st.chainKey];
  const net = h('div', { class: 'card stack', style: { '--glow': 'var(--violet)' } });
  const editor = rangeEditor((l, u) => { st.lowerPct = l; st.upperPct = u; st.preset = 'custom'; renderEntry(false); });
  const poolSel = h('select', { class: 'grow', onchange: () => { st.poolId = poolSel.value; loadInfo(); } });
  const amtIn = h('input', { type: 'number', min: 0, step: 'any', value: st.amount, class: 'grow', oninput: () => { st.amount = +amtIn.value || 0; renderEntry(false); } });
  const slipIn = h('input', { type: 'number', min: 0.1, max: 5, step: 0.1, value: st.slippage, class: 'costin', oninput: () => { st.slippage = Math.min(5, Math.max(0.1, +slipIn.value || 1)); renderEntry(false); } });
  const presetBox = h('div', { class: 'presets' }), barBox = h('div'), summaryBox = h('div'), hint = h('div', { class: 'muted small' }), msgBox = h('div'), poolMsg = h('div'), poolStats = h('div', { class: 'row gap wrap' });
  const payBox = h('div'), reviewBtn = h('button', { class: 'btn big', onclick: review }, 'Review position');
  const entry = h('div', { class: 'card stack', style: { '--glow': 'var(--cyan)' } },
    h('div', { class: 'eyebrow' }, 'NEW REAL POSITION'), poolSel, poolMsg, poolStats,
    h('div', { class: 'field' }, h('div', { class: 'split small' }, h('span', { class: 'lbl' }, 'Deposit (USD value)'), h('span', { class: 'lbl', id: 'real-bal' })), h('div', { class: 'row gap' }, amtIn)),
    payBox,
    h('div', { class: 'field' }, h('div', { class: 'lbl small' }, 'Position range'), presetBox, barBox, editor.el),
    summaryBox, h('label', { class: 'split small' }, h('span', { class: 'muted' }, 'Max slippage %'), slipIn), reviewBtn, hint, msgBox);
  const positions = h('div', { class: 'stack' });
  root.append(net, h('div', { class: 'two paper' }, entry, positions),
    h('div', { class: 'banner' }, 'Real money. Transactions are signed in your own wallet and cannot be undone. Liquidity positions can lose value, including from impermanent loss, price moves and smart-contract risk. Nothing here is financial advice. This tab sends nothing to our servers: your address and positions are read live from the blockchain and never saved.'));

  const accountIs = (a) => st.account && C.same(st.account, a);
  // ----- provider calls -----
  const req = (method, params) => st.provider.request({ method, params });
  const call = (to, data, from) => req('eth_call', [{ to, data, ...(from ? { from } : {}) }, 'latest']);
  async function ensureChain() {
    const id = await req('eth_chainId'); if (parseInt(id, 16) === chain().id) return;
    try { await req('wallet_switchEthereumChain', [{ chainId: chain().hex }]); }
    catch (e) {
      if (e?.code === 4902 || e?.code === -32603) {
        await req('wallet_addEthereumChain', [{ chainId: chain().hex, chainName: chain().name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: [chain().rpc || 'https://mainnet.base.org'], blockExplorerUrls: [chain().explorer] }]);
      } else throw e;
    }
    if (parseInt(await req('eth_chainId'), 16) !== chain().id) throw new Error(`Switch your wallet to ${chain().name} and try again.`);
  }
  async function assertReady() {
    if (!st.provider || !st.account) throw new Error('Connect your wallet first.');
    const accs = await req('eth_accounts'); if (!accs[0] || !C.same(accs[0], st.account)) throw new Error('The wallet account changed. Reconnect and review again.');
    if (parseInt(await req('eth_chainId'), 16) !== chain().id) throw new Error(`Your wallet is not on ${chain().name}.`);
  }
  const withTimeout = (p, ms, text) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(text)), ms))]);
  async function connect() {
    if (st.connecting) return;
    st.connecting = true; st.message = null; st.status = 'Looking for your wallet…'; renderNet(); renderEntry(false);
    try {
      st.provider = st.provider || await findProvider();
      if (!st.provider) throw new Error('No wallet found. Install MetaMask in this browser (on iPad use the MetaMask app’s browser), then reload.');
      st.status = 'Waiting for MetaMask… approve the connection in its popup. If no popup appears, click the MetaMask icon in your toolbar.'; renderNet();
      const accs = await withTimeout(req('eth_requestAccounts'), 90000, 'MetaMask did not respond after 90 seconds. Open the MetaMask extension (it may be locked or have a pending request), then press Connect again.');
      st.account = C.isAddress(accs?.[0]) ? accs[0] : null;
      if (!st.account) throw new Error('MetaMask did not return an account.');
      st.status = 'Checking network…'; renderNet();
      await withTimeout(ensureChain(), 90000, 'Approve the network switch in MetaMask, then press Connect again.');
      bindWalletEvents(); st.status = 'Loading pools…'; renderNet(); await loadPools();
    } catch (e) { console.error('Real LP connect failed', e); st.account = st.account && st.provider ? st.account : null; st.message = { err: true, text: walletError(e) }; }
    st.connecting = false; st.status = ''; renderAll(); loadPositions();
  }
  let bound = false;
  function bindWalletEvents() {
    if (bound || !st.provider.on) return; bound = true;
    st.provider.on('accountsChanged', (a) => { st.account = C.isAddress(a?.[0]) ? a[0] : null; st.positions = []; renderAll(); loadPositions(); });
    st.provider.on('chainChanged', () => { st.info = null; renderAll(); loadInfo(); loadPositions(); });
  }
  function disconnect() {
    try { st.provider?.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => {}); } catch { /* optional */ }
    st.account = null; st.positions = []; st.info = null; renderAll();
  }
  const walletError = (e) => (e?.code === 4001 || e?.code === 'ACTION_REJECTED' ? 'You declined the request in your wallet. Nothing was sent.' : (e?.message || String(e)).slice(0, 220));

  // ----- chain reads -----
  const readToken = async (addr) => {
    const [d, s] = await Promise.all([call(addr, C.encode(C.SIG.decimals)), call(addr, C.encode(C.SIG.symbol)).catch(() => '0x')]);
    let sym = '?'; try { const len = Number(C.uintAt(s, 1)); const hx = C.slice(s, 2).slice(0, len * 2); sym = clean(new TextDecoder().decode(new Uint8Array(hx.match(/../g)?.map((b) => parseInt(b, 16)) || []))); } catch { /* symbol is only a label */ }
    return { address: addr, decimals: Number(C.uintAt(d, 0)), symbol: sym };
  };
  async function readPool(address) {
    const c = chain();
    const [t0, t1, fee, sp, s0] = await Promise.all([call(address, C.encode(C.SIG.token0)), call(address, C.encode(C.SIG.token1)), call(address, C.encode(C.SIG.fee)), call(address, C.encode(C.SIG.tickSpacing)), call(address, C.encode(C.SIG.slot0))]);
    const a0 = C.addrAt(t0, 0), a1 = C.addrAt(t1, 0), feeN = Number(C.uintAt(fee, 0));
    const official = C.addrAt(await call(c.factory, C.encode(C.SIG.getPool, a0, a1, feeN)), 0);
    if (!C.same(official, address)) throw new Error('This pool is not an official Uniswap V3 pool. Blocked.');
    const [k0, k1] = await Promise.all([readToken(a0), readToken(a1)]);
    const stableOf = (a) => Object.keys(c.stables).find((s) => C.same(s, a));
    const s0stable = !!stableOf(a0), s1stable = !!stableOf(a1);
    if (s0stable === s1stable) throw new Error('Only pairs of a stablecoin and one other token are supported.');
    return { address, k0, k1, fee: feeN, spacing: Number(C.intAt(sp, 0, 24)), sqrtX96: C.uintAt(s0, 0), tick: Number(C.intAt(s0, 1, 24)),
      volIs0: !s0stable, vol: s0stable ? k1 : k0, stable: s0stable ? k0 : k1 };
  }
  async function loadPools() {
    st.err = '';
    if (chain().test) {
      try {
        const stable = Object.keys(chain().stables)[0], p = C.addrAt(await call(chain().factory, C.encode(C.SIG.getPool, chain().weth, stable, 500)), 0);
        st.pools = C.same(p, C.ZERO) ? [] : [{ id: p, address: p, name: 'WETH / USDC 0.05% (test)', fee: 500, test: true }];
      } catch { st.pools = []; }
    } else {
      try {
        const r = await topPoolsCached('base');
        st.pools = r.pools.filter((p) => version(p) === 'V3' && paperInfo(p) && p.tvl > 50000).map((p) => ({ id: p.address, address: p.address, name: p.name, tvl: p.tvl, market: paperInfo(p), api: p }));
      } catch { st.pools = []; st.err = 'Pool list is rate limited right now. Try again in a minute.'; }
    }
    if (!st.pools.some((p) => p.id === st.poolId)) st.poolId = st.pools[0]?.id || '';
    renderEntry(true); await loadInfo();
  }
  async function loadInfo() {
    st.info = null; st.err = st.pools.length ? '' : st.err; renderEntry(false);
    const p = st.pools.find((x) => x.id === st.poolId); if (!p || !st.provider || !st.account) return;
    const seq = ++st.pending;
    try {
      await assertReady();
      const info = await readPool(p.address); if (seq !== st.pending) return;
      info.price = usdPrice(info.sqrtX96, info.k0.decimals, info.k1.decimals, info.volIs0);
      if (p.market) { const gap = Math.abs(info.price / p.market.price - 1); if (gap > MAX_PRICE_GAP) throw new Error(`The pool price (${usd(info.price)}) differs from the market price (${usd(p.market.price)}) by ${(gap * 100).toFixed(1)}%. Blocked in case the pool is being manipulated.`); }
      const [stableBal, ethBal, volBal] = await Promise.all([call(info.stable.address, C.encode(C.SIG.balanceOf, st.account)), req('eth_getBalance', [st.account, 'latest']), call(info.vol.address, C.encode(C.SIG.balanceOf, st.account))]);
      info.bal = { stable: C.uintAt(stableBal, 0), eth: BigInt(ethBal), vol: C.uintAt(volBal, 0) };
      info.isWeth = C.same(info.vol.address, chain().weth); info.unknownVol = !knownSet(chain()).has(info.vol.address.toLowerCase());
      st.info = info;
    } catch (e) { st.err = walletError(e); }
    renderEntry(false);
  }

  // ----- entry card -----
  const bounds = () => (st.preset === 'full' ? null : st.preset === 'custom' ? { lo: st.lowerPct, hi: st.upperPct } : { lo: PRESETS.find((r) => r.id === st.preset).b[0], hi: PRESETS.find((r) => r.id === st.preset).b[1] });
  const planNow = () => {
    const i = st.info; if (!i) return null;
    return buildPlan({ sqrtX96: i.sqrtX96, tick: i.tick, spacing: i.spacing, d0: i.k0.decimals, d1: i.k1.decimals, volIs0: i.volIs0, bounds: bounds(), amountUsd: st.amount, slippage: st.slippage / 100 });
  };
  function renderNet() {
    const connected = !!st.account;
    net.replaceChildren(
      h('div', { class: 'split wrap' }, h('div', { class: 'eyebrow' }, 'REAL LIQUIDITY · UNISWAP V3'),
        h('div', { class: 'row gap wrap' },
          h('label', { class: 'row gap small' }, h('input', { type: 'checkbox', checked: st.chainKey === 'sepolia', onchange: (e) => switchNet(e.target.checked ? 'sepolia' : 'base') }), h('span', {}, 'Test network (fake money)')),
          connected ? h('button', { class: 'btn ghost', onclick: disconnect }, 'Disconnect') : h('button', { class: 'btn', onclick: connect, disabled: !!st.connecting }, st.connecting ? 'Connecting…' : 'Connect MetaMask'))),
      st.status ? h('div', { class: 'cyan small' }, st.status) : null,
      !connected && st.message ? h('div', { class: st.message.err ? 'banner' : 'up' }, st.message.text) : null,
      connected ? h('div', { class: 'row gap wrap small' }, h('span', { class: 'muted' }, 'Wallet'), h('b', { class: 'mono', title: st.account }, short(st.account)), h('span', { class: 'badge ' + (chain().test ? 'warn' : 'up') }, chain().name.toUpperCase()))
        : h('div', { class: 'muted small' }, 'Connect your wallet to open or manage real positions. We never see your keys; you approve every transaction in your wallet.'),
      st.chainKey === 'sepolia' ? h('div', { class: 'banner' }, 'Test network: uses free test tokens with no real value. Get Base Sepolia ETH from a faucet. The test pool may be thin or have a different price from the real one.') : null);
  }
  async function switchNet(k) { st.chainKey = k; st.pools = []; st.poolId = ''; st.info = null; st.positions = []; st.message = null; renderAll(); if (st.account) { try { await ensureChain(); await loadPools(); } catch (e) { st.message = { err: true, text: walletError(e) }; } renderAll(); loadPositions(); } }
  function renderEntry(rebuildPools) {
    const i = st.info, p = st.pools.find((x) => x.id === st.poolId);
    if (rebuildPools) { poolSel.replaceChildren(...(st.pools.length ? st.pools.map((x) => h('option', { value: x.id }, `${x.name}${x.tvl ? ' · TVL ' + usd(x.tvl, true) : ''}`)) : [h('option', {}, st.account ? 'No pools' : 'Connect to load pools')])); poolSel.value = p?.id || ''; }
    poolMsg.replaceChildren(st.err ? h('div', { class: 'banner' }, st.err) : '');
    poolStats.replaceChildren(...(i ? [[`${i.vol.symbol} price`, usd(i.price)], ['Fee tier', `${i.fee / 10000}%`], ['Tick spacing', String(i.spacing)]].map(([l, v]) => h('div', { class: 'stat' }, h('span', { class: 'lbl' }, l), h('b', {}, v))) : []));
    const bal = entry.querySelector('#real-bal'); if (bal) bal.textContent = i ? `${i.stable.symbol} ${num(i.bal.stable, i.stable.decimals, 2)} · ${i.isWeth ? 'ETH ' + num(i.bal.eth, 18, 4) + ' · ' : ''}${i.vol.symbol} ${num(i.bal.vol, i.vol.decimals, 4)}` : '';
    payBox.replaceChildren(i?.isWeth ? h('label', { class: 'row gap small' }, h('input', { type: 'checkbox', checked: st.payEth, onchange: (e) => { st.payEth = e.target.checked; renderEntry(false); } }), h('span', {}, 'Pay the WETH side with ETH (wrapped automatically, no extra step)')) : '',
      i?.unknownVol ? h('div', { class: 'banner' }, `${i.vol.symbol} is not on the short list of well-known tokens. Check the contract address (${i.vol.address}) before continuing.`) : '');
    presetBox.replaceChildren(...PRESETS.map((r) => h('button', { class: 'preset' + (st.preset === r.id ? ' on' : ''), onclick: () => { st.preset = r.id; renderEntry(false); } }, h('b', {}, r.name), h('span', {}, r.blurb))));
    const b = bounds(); editor.el.hidden = !(i && b); if (i && b) editor.update(b.lo, b.hi, i.price);
    barBox.innerHTML = i && !b ? rangeBar({ lower: null, upper: null, current: i.price }) : '';
    let plan = null, planErr = ''; try { plan = planNow(); } catch (e) { planErr = e.message; }
    summaryBox.replaceChildren(i && plan ? summary(i, plan) : '');
    const short$ = i && plan ? shortfall(i, plan) : '';
    reviewBtn.disabled = !i || !plan || !!short$ || st.busy;
    hint.textContent = !st.account ? 'Connect your wallet to continue.' : !i ? 'Loading pool from the blockchain…' : planErr || short$ || '';
    msgBox.replaceChildren(st.message ? h('div', { class: st.message.err ? 'down' : 'up' }, st.message.text) : '');
  }
  function shortfall(i, plan) {
    const stableRaw = i.volIs0 ? plan.desired1 : plan.desired0, volRaw = i.volIs0 ? plan.desired0 : plan.desired1;
    if (i.bal.stable < stableRaw) return `Not enough ${i.stable.symbol}: you need ${num(stableRaw, i.stable.decimals, 2)}.`;
    if (i.isWeth && st.payEth) { const need = volRaw + C.toUnits(GAS_RESERVE_ETH, 18); if (i.bal.eth < need) return `Not enough ETH: you need about ${num(need, 18, 4)} including gas.`; }
    else if (i.bal.vol < volRaw) return `Not enough ${i.vol.symbol}: you need ${num(volRaw, i.vol.decimals, 6)}.`;
    return '';
  }
  function summary(i, plan) {
    const row = (l, v) => [h('span', {}, l), h('b', {}, v)], volRaw = i.volIs0 ? plan.desired0 : plan.desired1, stableRaw = i.volIs0 ? plan.desired1 : plan.desired0;
    return h('div', { class: 'sumbox' },
      h('div', { class: 'kv' }, ...row('Range', plan.lowerUsd == null ? 'Full range' : `${usd(plan.lowerUsd)} – ${usd(plan.upperUsd)}`), ...row("You'd deposit", `${num(volRaw, i.vol.decimals, 5)} ${i.vol.symbol} + ${num(stableRaw, i.stable.decimals, 2)} ${i.stable.symbol}`)),
      plan.lowerUsd != null && (plan.upperUsd / plan.lowerUsd) < 1.06 ? h('div', { class: 'warn small' }, 'Very tight range: price will often leave it, and rebalancing costs gas each time.') : null,
      h('div', { class: 'muted small' }, 'Range edges are rounded to the pool’s tick spacing, so the real edges can be slightly wider than the preset.'));
  }

  // ----- transactions -----
  const explorerTx = (hash) => `${chain().explorer}/tx/${hash}`;
  async function waitReceipt(hash, onTick) {
    for (let n = 0; n < 150; n++) {
      const r = await req('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (r) { if (r.status !== '0x1') throw new Error('The transaction failed on-chain. No funds were lost beyond gas.'); return r; }
      onTick?.(n); await new Promise((r2) => setTimeout(r2, 2000));
    }
    throw new Error('Still pending after 5 minutes. Check your wallet or the explorer; the transaction may yet confirm.');
  }
  const send = (tx) => req('eth_sendTransaction', [{ from: st.account, ...tx }]);
  async function estimate(tx) { try { return BigInt(await req('eth_estimateGas', [{ from: st.account, ...tx }])); } catch { return null; } }
  const gasPrice = async () => { try { return BigInt(await req('eth_gasPrice')); } catch { return null; } };

  function mintTx(plan, i, payEth) {
    const c = chain(), params = [i.k0.address, i.k1.address, i.fee, plan.tickLower, plan.tickUpper, plan.desired0, plan.desired1, plan.min0, plan.min1, st.account, Math.floor(Date.now() / 1000) + 20 * 60];
    const mint = C.encode(C.SIG.mint, params);
    if (!payEth) return { to: c.npm, data: mint };
    const wethRaw = C.same(i.k0.address, c.weth) ? plan.desired0 : plan.desired1;
    return { to: c.npm, data: C.encodeMulticall([mint, C.encode(C.SIG.refundETH)]), value: C.hex(wethRaw) };
  }
  function modal(title, body) {
    const dlg = h('dialog', { class: 'modal' }, h('div', { class: 'eyebrow' }, title), body);
    dlg.addEventListener('close', () => dlg.remove()); document.body.append(dlg); dlg.showModal(); return dlg;
  }
  const addrLink = (a) => h('a', { href: `${chain().explorer}/address/${a}`, target: '_blank', rel: 'noopener noreferrer', class: 'mono small' }, a);

  async function review() {
    let plan, i = st.info; st.message = null;
    try { await assertReady(); plan = planNow(); if (!plan || !i) return; const s = shortfall(i, plan); if (s) throw new Error(s); }
    catch (e) { st.message = { err: true, text: walletError(e) }; return renderEntry(false); }
    const payEth = i.isWeth && st.payEth, c = chain();
    const needs = [];                                            // ERC20 approvals required (exact amounts)
    const tokens = [[i.k0, plan.desired0], [i.k1, plan.desired1]];
    for (const [tk, amt] of tokens) {
      if (payEth && C.same(tk.address, c.weth)) continue;
      const al = C.uintAt(await call(tk.address, C.encode(C.SIG.allowance, st.account, c.npm)), 0);
      if (al < amt) needs.push({ tk, amt, al });
    }
    const tx = mintTx(plan, i, payEth), gp = await gasPrice(), gas = needs.length ? null : await estimate(tx);
    const feeEth = gas && gp ? Number(gas * gp) / 1e18 : null;
    const stableRaw = i.volIs0 ? plan.desired1 : plan.desired0, volRaw = i.volIs0 ? plan.desired0 : plan.desired1;
    const row = (l, v) => [h('span', {}, l), v.nodeType ? v : h('b', {}, v)];
    const conf = h('input', { class: 'grow', placeholder: 'Type CONFIRM', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    const go = h('button', { class: 'btn', disabled: true }, 'Confirm in wallet'), status = h('div', { class: 'stack' });
    conf.addEventListener('input', () => { go.disabled = conf.value.trim() !== 'CONFIRM'; });
    const dlg = modal(`REVIEW · NEW POSITION · ${c.name.toUpperCase()}`, h('div', { class: 'stack' },
      c.test ? h('div', { class: 'banner' }, 'Test network: no real value.') : h('div', { class: 'banner' }, 'This uses REAL funds from your wallet.'),
      h('div', { class: 'kv' },
        ...row('Pool', `${clean(i.vol.symbol)} / ${clean(i.stable.symbol)} · ${i.fee / 10000}% fee`),
        ...row('Pool price now', usd(plan.price)),
        ...row('Range', plan.lowerUsd == null ? 'Full range' : `${usd(plan.lowerUsd)} – ${usd(plan.upperUsd)}`),
        ...row('You deposit (max)', `${num(volRaw, i.vol.decimals, 6)} ${i.vol.symbol}${payEth ? ' (as ETH)' : ''} + ${num(stableRaw, i.stable.decimals, 2)} ${i.stable.symbol}`),
        ...row('Worth about', usd(st.amount)),
        ...row('Slippage protection', `at least ${100 - st.slippage}% of each amount is used, or the transaction is rejected`),
        ...row('Deadline', '20 minutes'),
        ...row('Position goes to', addrLink(st.account)),
        ...row('Uniswap contract', addrLink(c.npm)),
        ...row('Est. network fee', feeEth != null ? `${feeEth.toFixed(6)} ETH` : needs.length ? 'shown after approval' : 'wallet will estimate')),
      needs.length ? h('div', { class: 'sumbox small' }, h('b', {}, `${needs.length} approval${needs.length > 1 ? 's' : ''} first`), ...needs.map((n) => h('div', {}, `Allow Uniswap to use exactly ${num(n.amt, n.tk.decimals, 6)} ${n.tk.symbol} (not unlimited).`))) : null,
      h('div', { class: 'muted small' }, 'Leftover tokens that are not needed stay in your wallet. You can close the position at any time from this tab.'),
      h('div', { class: 'row gap' }, conf, go), status,
      h('div', { class: 'row gap end' }, h('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'Cancel'))));
    go.addEventListener('click', async () => {
      go.disabled = true; conf.disabled = true; st.busy = true;
      const say = (t, e) => status.replaceChildren(h('div', { class: e ? 'down' : 'cyan small' }, t));
      try {
        await assertReady();
        for (const n of needs) {                                     // exact-amount approvals
          if (n.al > 0n && /^USDT/i.test(n.tk.symbol)) { say(`Resetting the ${n.tk.symbol} approval…`); await waitReceipt(await send({ to: n.tk.address, data: C.encode(C.SIG.approve, c.npm, 0) })); }
          say(`Approve ${n.tk.symbol} in your wallet…`);
          const h1 = await send({ to: n.tk.address, data: C.encode(C.SIG.approve, c.npm, n.amt) });
          say(`Approval sent, waiting for confirmation…`); await waitReceipt(h1);
        }
        // Re-read the pool: refuse if the price moved while the user was reviewing or approving.
        const fresh = await readPool(i.address);
        if (Math.abs(usdPrice(fresh.sqrtX96, i.k0.decimals, i.k1.decimals, i.volIs0) / plan.price - 1) > MAX_MOVE) throw new Error('The price moved while you were confirming. Nothing was minted. Close this window and review again.');
        const live = mintTx(plan, i, payEth);
        await req('eth_call', [{ from: st.account, to: live.to, data: live.data, ...(live.value ? { value: live.value } : {}) }, 'latest']);   // dry run: throws if the mint would revert
        say('Confirm the position in your wallet…');
        const hash = await send(live);
        status.replaceChildren(h('div', { class: 'cyan small' }, 'Sent, waiting for confirmation… ', h('a', { href: explorerTx(hash), target: '_blank', rel: 'noopener noreferrer' }, 'view')));
        await waitReceipt(hash);
        st.message = { text: 'Position opened. It appears in your list on the right.' }; dlg.close(); renderEntry(false); loadInfo(); loadPositions();
      } catch (e) { say(walletError(e), true); st.busy = false; conf.disabled = false; go.disabled = conf.value.trim() !== 'CONFIRM'; return; }
      st.busy = false;
    });
  }

  // ----- existing positions -----
  async function loadPositions() {
    if (!st.provider || !st.account) { st.positions = []; return renderPositions(); }
    st.posBusy = true; st.posNote = ''; renderPositions();
    const c = chain();
    try {
      await assertReady();
      const n = Number(C.uintAt(await call(c.npm, C.encode(C.SIG.balanceOf, st.account)), 0)), out = [], poolCache = new Map();
      for (let k = Math.max(0, n - 40); k < n; k++) {
        const id = C.uintAt(await call(c.npm, C.encode(C.SIG.tokenOfOwnerByIndex, st.account, k)), 0);
        const d = await call(c.npm, C.encode(C.SIG.positions, id));
        const pos = { id, token0: C.addrAt(d, 2), token1: C.addrAt(d, 3), fee: Number(C.uintAt(d, 4)), tl: Number(C.intAt(d, 5, 24)), tu: Number(C.intAt(d, 6, 24)), liquidity: C.uintAt(d, 7), owed0: C.uintAt(d, 10), owed1: C.uintAt(d, 11) };
        if (pos.liquidity === 0n && pos.owed0 === 0n && pos.owed1 === 0n) continue;
        const key = `${pos.token0}/${pos.token1}/${pos.fee}`;
        if (!poolCache.has(key)) {
          const pa = C.addrAt(await call(c.factory, C.encode(C.SIG.getPool, pos.token0, pos.token1, pos.fee)), 0);
          const [s0, k0, k1] = await Promise.all([call(pa, C.encode(C.SIG.slot0)), readToken(pos.token0), readToken(pos.token1)]);
          poolCache.set(key, { pool: pa, sqrtX96: C.uintAt(s0, 0), tick: Number(C.intAt(s0, 1, 24)), k0, k1 });
        }
        Object.assign(pos, poolCache.get(key));
        const f = await call(c.npm, C.encode(C.SIG.collect, [pos.id, st.account, C.UINT128_MAX, C.UINT128_MAX]), st.account).catch(() => null);   // static call: what a collect would pay out now
        pos.fees = f ? { r0: C.uintAt(f, 0), r1: C.uintAt(f, 1) } : { r0: pos.owed0, r1: pos.owed1 };
        Object.assign(pos, positionAmounts(pos.liquidity, pos.tl, pos.tu, pos.sqrtX96));
        const stableOf = (a) => Object.keys(c.stables).some((s) => C.same(s, a));
        pos.volIs0 = stableOf(pos.token1) && !stableOf(pos.token0) ? true : stableOf(pos.token0) && !stableOf(pos.token1) ? false : null;
        out.push(pos);
      }
      st.positions = out.reverse();
      st.posNote = n > 40 ? `Showing your newest 40 of ${n} Uniswap positions.` : '';
    } catch (e) { st.posNote = walletError(e); }
    st.posBusy = false; renderPositions();
  }
  function posView(p) {
    const inRange = p.tick >= p.tl && p.tick < p.tu, usdv = p.volIs0 == null ? null : (() => {
      const P = usdPrice(p.sqrtX96, p.k0.decimals, p.k1.decimals, p.volIs0);
      const v0 = C.fromUnits(p.r0 + p.fees.r0, p.k0.decimals) * (p.volIs0 ? P : 1), v1 = C.fromUnits(p.r1 + p.fees.r1, p.k1.decimals) * (p.volIs0 ? 1 : P);
      return { P, total: v0 + v1, feesUsd: C.fromUnits(p.fees.r0, p.k0.decimals) * (p.volIs0 ? P : 1) + C.fromUnits(p.fees.r1, p.k1.decimals) * (p.volIs0 ? 1 : P) };
    })();
    const lo = p.volIs0 == null ? null : tickUsd(p.volIs0 ? p.tl : p.tu, p.k0.decimals, p.k1.decimals, p.volIs0), hi = p.volIs0 == null ? null : tickUsd(p.volIs0 ? p.tu : p.tl, p.k0.decimals, p.k1.decimals, p.volIs0);
    const st$ = (l, v, c = '') => h('div', { class: 'stat' }, h('span', { class: 'lbl' }, l), h('b', { class: c }, v));
    const closed = p.liquidity === 0n;
    return h('div', { class: 'card stack', style: { '--glow': inRange ? 'var(--up)' : 'var(--warn)' } },
      h('div', { class: 'split wrap' }, h('div', { class: 'row gap' }, h('b', {}, `${p.k0.symbol} / ${p.k1.symbol}`), h('span', { class: 'muted small' }, `${p.fee / 10000}% · #${p.id}`), closed ? h('span', { class: 'badge muted' }, 'FEES ONLY') : h('span', { class: 'badge ' + (inRange ? 'up' : 'down') }, inRange ? 'IN RANGE' : 'OUT OF RANGE'))),
      lo != null && !closed ? h('div', { html: rangeBar({ lower: lo <= 0 ? null : lo, upper: hi > 1e12 ? null : hi, current: usdv.P }) }) : null,
      h('div', { class: 'row gap wrap' },
        usdv ? st$('Value now (incl. fees)', usd(usdv.total)) : null, usdv ? st$('Unclaimed fees', usd(usdv.feesUsd), 'up') : null,
        st$('Holds', `${num(p.r0, p.k0.decimals, 5)} ${p.k0.symbol} + ${num(p.r1, p.k1.decimals, 5)} ${p.k1.symbol}`)),
      h('div', { class: 'row gap wrap' }, !closed ? h('button', { class: 'btn danger', onclick: () => closeDialog(p, true) }, 'Close position') : null,
        p.fees.r0 + p.fees.r1 > 0n ? h('button', { class: 'btn ghost', onclick: () => closeDialog(p, false) }, 'Collect fees') : null));
  }
  function renderPositions() {
    positions.replaceChildren(
      h('div', { class: 'split' }, h('div', { class: 'eyebrow' }, 'YOUR UNISWAP POSITIONS'), st.account ? h('button', { class: 'btn ghost', onclick: loadPositions, disabled: st.posBusy }, st.posBusy ? 'Loading…' : 'Refresh') : ''),
      !st.account ? h('div', { class: 'card muted' }, 'Connect your wallet to see your Uniswap V3 positions.') : '',
      st.account && !st.posBusy && !st.positions.length ? h('div', { class: 'card muted' }, 'No open Uniswap V3 positions found in this wallet on this network.') : '',
      st.posNote ? h('div', { class: 'banner' }, st.posNote) : '', ...st.positions.map(posView));
  }
  function closeDialog(p, full) {
    const c = chain(), slip = 1, expect0 = full ? p.r0 : 0n, expect1 = full ? p.r1 : 0n;
    const conf = h('input', { class: 'grow', placeholder: 'Type CONFIRM', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    const go = h('button', { class: 'btn', disabled: true }, 'Confirm in wallet'), status = h('div', { class: 'stack' });
    conf.addEventListener('input', () => { go.disabled = conf.value.trim() !== 'CONFIRM'; });
    const t0 = (n) => `${num(n, p.k0.decimals, 6)} ${p.k0.symbol}`, t1 = (n) => `${num(n, p.k1.decimals, 6)} ${p.k1.symbol}`;
    const dlg = modal(`${full ? 'CLOSE POSITION' : 'COLLECT FEES'} · #${p.id}`, h('div', { class: 'stack' },
      c.test ? h('div', { class: 'banner' }, 'Test network: no real value.') : '',
      h('div', { class: 'kv' },
        h('span', {}, 'You receive'), h('b', {}, `${t0(p.fees.r0 + expect0)} + ${t1(p.fees.r1 + expect1)}`),
        h('span', {}, '…of which fees'), h('b', {}, `${t0(p.fees.r0)} + ${t1(p.fees.r1)}`),
        h('span', {}, 'Sent to'), addrLink(st.account), h('span', {}, 'Uniswap contract'), addrLink(c.npm)),
      h('div', { class: 'muted small' }, `Tokens go straight to your wallet. ETH-side tokens arrive as WETH (you can unwrap it later). Amounts can shift slightly with the price; at least ${100 - slip}% of the shown principal is guaranteed or the transaction is rejected.`),
      h('div', { class: 'row gap' }, conf, go), status, h('div', { class: 'row gap end' }, h('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'Cancel'))));
    go.addEventListener('click', async () => {
      go.disabled = true; conf.disabled = true;
      const say = (t, e) => status.replaceChildren(h('div', { class: e ? 'down' : 'cyan small' }, t));
      try {
        await assertReady();
        const owner = C.addrAt(await call(c.npm, C.encode('ownerOf(uint256)', p.id)), 0); if (!C.same(owner, st.account)) throw new Error('This position is no longer owned by your wallet.');
        const deadline = Math.floor(Date.now() / 1000) + 20 * 60, keep = 1 - slip / 100;
        const col = C.encode(C.SIG.collect, [p.id, st.account, C.UINT128_MAX, C.UINT128_MAX]);
        const data = full ? C.encodeMulticall([C.encode(C.SIG.decrease, [p.id, p.liquidity, BigInt(Math.floor(Number(p.r0) * keep)), BigInt(Math.floor(Number(p.r1) * keep)), deadline]), col]) : col;
        await req('eth_call', [{ from: st.account, to: c.npm, data }, 'latest']);       // throws if it would revert
        say('Confirm in your wallet…');
        const hash = await send({ to: c.npm, data });
        status.replaceChildren(h('div', { class: 'cyan small' }, 'Sent, waiting for confirmation… ', h('a', { href: explorerTx(hash), target: '_blank', rel: 'noopener noreferrer' }, 'view')));
        await waitReceipt(hash);
        st.message = { text: full ? 'Position closed. Funds are in your wallet.' : 'Fees collected to your wallet.' }; dlg.close(); renderEntry(false); loadInfo(); loadPositions();
      } catch (e) { say(walletError(e), true); conf.disabled = false; go.disabled = conf.value.trim() !== 'CONFIRM'; }
    });
  }

  function renderAll() { renderNet(); renderEntry(true); renderPositions(); }
  renderAll();
  return { show() { if (st.account) { loadInfo(); loadPositions(); } } };
}
