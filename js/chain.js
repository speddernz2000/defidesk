// On-chain helpers for the Real LP tab: keccak256, ABI encoding, Uniswap V3 tick maths and the official contract addresses.
// Nothing here talks to a server: every read and write goes through the user's own wallet (EIP-1193 provider).

// ---------- keccak256 (function selectors) ----------
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);
function keccakF(s) {
  let R = 1;
  for (let round = 0; round < 24; round++) {
    const C = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 5; y++) s[x + 5 * y] ^= D; }
    let x = 1, y = 0, cur = s[1];
    for (let t = 0; t < 24; t++) {
      const nx = y, ny = (2 * x + 3 * y) % 5, tmp = s[nx + 5 * ny];
      s[nx + 5 * ny] = rotl(cur, (((t + 1) * (t + 2)) / 2) % 64); cur = tmp; x = nx; y = ny;
    }
    for (let yy = 0; yy < 5; yy++) {
      const row = [0, 1, 2, 3, 4].map((xx) => s[xx + 5 * yy]);
      for (let xx = 0; xx < 5; xx++) s[xx + 5 * yy] = row[xx] ^ (~row[(xx + 1) % 5] & M64 & row[(xx + 2) % 5]);
    }
    for (let j = 0; j < 7; j++) { R = ((R << 1) ^ ((R >> 7) * 0x71)) & 0xff; if (R & 2) s[0] ^= 1n << BigInt((1 << j) - 1); }
  }
}
export function keccak256(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input, rate = 136;
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes); padded[bytes.length] ^= 0x01; padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) { let v = 0n; for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(padded[off + i * 8 + b]); s[i] ^= v; }
    keccakF(s);
  }
  let hex = ''; for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) hex += ((s[i] >> BigInt(8 * b)) & 0xffn).toString(16).padStart(2, '0');
  return hex;
}
export const selector = (sig) => keccak256(sig).slice(0, 8);

// ---------- ABI encoding (static types + bytes[]) ----------
const MASK = (1n << 256n) - 1n;
export const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);
export const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export function word(v) {
  if (typeof v === 'string' && v.startsWith('0x')) {
    if (!isAddress(v)) throw new Error('Bad address in transaction data.');
    return v.slice(2).toLowerCase().padStart(64, '0');
  }
  const n = BigInt(v);
  return (n < 0n ? (n + (1n << 256n)) & MASK : n).toString(16).padStart(64, '0');
}
const flat = (args) => args.flat(Infinity).map(word).join('');
/** Calldata for a function with static arguments (tuples are given as nested arrays). */
export const encode = (sig, ...args) => '0x' + selector(sig) + flat(args);
/** multicall(bytes[]) over already-encoded calls. */
export function encodeMulticall(calls) {
  const datas = calls.map((c) => c.replace(/^0x/, ''));
  let offsets = '', body = '', pos = datas.length * 32;
  for (const d of datas) {
    offsets += word(pos); const len = d.length / 2, padded = Math.ceil(len / 32) * 64;
    body += word(len) + d.padEnd(padded, '0'); pos += 32 + padded / 2;
  }
  return '0x' + selector('multicall(bytes[])') + word(32) + word(datas.length) + offsets + body;
}
export const slice = (hex, i) => hex.replace(/^0x/, '').slice(i * 64, i * 64 + 64);
export const uintAt = (hex, i) => BigInt('0x' + (slice(hex, i) || '0'));
export const intAt = (hex, i, bits = 256) => { const v = uintAt(hex, i), m = 1n << BigInt(bits); const x = v & (m - 1n); return x >= m / 2n ? x - m : x; };
export const addrAt = (hex, i) => '0x' + slice(hex, i).slice(24);

// ---------- units ----------
export function toUnits(amount, decimals) {            // decimal number -> raw BigInt, rounded down
  if (!(amount >= 0) || !Number.isFinite(amount)) throw new Error('Bad amount.');
  const s = amount.toFixed(Math.min(decimals, 18)), [i, f = ''] = s.split('.');
  return BigInt(i + f.padEnd(decimals, '0').slice(0, decimals));
}
export const fromUnits = (raw, decimals) => Number(raw) / 10 ** decimals;
export const hex = (n) => '0x' + BigInt(n).toString(16);

// ---------- Uniswap V3 maths ----------
export const MIN_TICK = -887272, MAX_TICK = 887272;
export const tickToPrice = (t) => 1.0001 ** t;                            // raw token1 per raw token0
export const priceToTick = (p) => Math.log(p) / Math.log(1.0001);
export const floorTick = (t, sp) => Math.floor(t / sp) * sp;
export const ceilTick = (t, sp) => Math.ceil(t / sp) * sp;
export const sqrtFromX96 = (x) => Number(x) / 2 ** 96;
/** Amounts of token0/token1 (raw units, per 1 unit of liquidity) for a range at sqrt price `sp`. */
export function unitAmounts(sp, tickLower, tickUpper) {
  const sa = 1.0001 ** (tickLower / 2), sb = 1.0001 ** (tickUpper / 2);
  if (sp <= sa) return { a0: 1 / sa - 1 / sb, a1: 0 };
  if (sp >= sb) return { a0: 0, a1: sb - sa };
  return { a0: 1 / sp - 1 / sb, a1: sp - sa };
}

// ---------- networks and contracts ----------
// Official Uniswap V3 deployments. The addresses are fixed in the code so nothing from a server or a page can swap them.
export const CHAINS = {
  base: {
    id: 8453, hex: '0x2105', name: 'Base', explorer: 'https://basescan.org', test: false,
    npm: '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1', factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
    weth: '0x4200000000000000000000000000000000000006',
    stables: { '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913': 'USDC', '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA': 'USDbC', '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb': 'DAI', '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2': 'USDT' },
  },
  sepolia: {
    id: 84532, hex: '0x14a34', name: 'Base Sepolia (test network)', explorer: 'https://sepolia.basescan.org', test: true,
    npm: '0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2', factory: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24',
    weth: '0x4200000000000000000000000000000000000006',
    stables: { '0x036CbD53842c5426634e7929541eC2318f3dCF7e': 'USDC' },
    rpc: 'https://sepolia.base.org',
  },
};
export const SIG = {
  mint: 'mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256))',
  decrease: 'decreaseLiquidity((uint256,uint128,uint256,uint256,uint256))',
  collect: 'collect((uint256,address,uint128,uint128))',
  positions: 'positions(uint256)',
  balanceOf: 'balanceOf(address)', tokenOfOwnerByIndex: 'tokenOfOwnerByIndex(address,uint256)',
  getPool: 'getPool(address,address,uint24)', slot0: 'slot0()', token0: 'token0()', token1: 'token1()', fee: 'fee()', tickSpacing: 'tickSpacing()',
  allowance: 'allowance(address,address)', approve: 'approve(address,uint256)', decimals: 'decimals()', symbol: 'symbol()', refundETH: 'refundETH()',
};
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const UINT128_MAX = (1n << 128n) - 1n;
export const ZERO = '0x0000000000000000000000000000000000000000';
