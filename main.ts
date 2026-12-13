// Token Radar v4 — implied-value board for protocols that record no token yet.
// Reads the sealed snapshot, classifies every protocol into exactly one ledger
// bucket (ranked / live-token / set-aside), fits a value model and a launch-odds
// model with sequential term selection (placebos must be rejected), prices a
// 12-week farm scenario per row, and writes board.json + dashboard + dossier.
// Node 22 standard library only. Deterministic: seeded bootstrap, no clock reads
// beyond the snapshot's own as_of date.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

interface Protocol {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
interface Snapshot { as_of: string; floor_usd: number; protocols: Protocol[]; watchlist: string[] }

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}
const inputArg = arg('input', process.env.SNAPSHOT_PATH ?? '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
const outDir = arg('output', process.env.OUTPUT_DIR ?? process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snap = JSON.parse(readFileSync(inputFile, 'utf8')) as Snapshot;
const P = snap.protocols;
const watch = new Set(snap.watchlist);
const asOfMs = Date.parse(`${snap.as_of}T00:00:00Z`);

// ---------- ledger classification: every protocol in exactly one bucket ----------
// live-token: a token is recorded (symbol present). Of the rest, set-aside:
// bridge / CEX / liquid-staking / liquid-restaking categories, versioned names
// (V2, 2.0, CommunityV3), wrapped/staked/staking products, exchange-prefixed
// names. Everything else records no token and is ranked.
const ASIDE_CATS = new Set(['Bridge', 'Canonical Bridge', 'CEX', 'Liquid Staking', 'Cross Chain Bridge', 'Liquid Restaking']);
const VERSIONED = /\s?(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
function setAsideReason(p: Protocol): string | null {
  if (p.category !== null && ASIDE_CATS.has(p.category)) return p.category;
  if (VERSIONED.test(p.name) || PRODUCT_WORD.test(p.name) || EXCHANGES.some((e) => p.name.startsWith(e))) {
    return 'versioned/sub-product';
  }
  return null;
}
const live = P.filter((p) => p.symbol !== null);
const noToken = P.filter((p) => p.symbol === null);
const setAside = noToken.filter((p) => setAsideReason(p) !== null);
const rankedPool = noToken.filter((p) => setAsideReason(p) === null);
const priced = live.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);
// Clean value comps: priced, not a set-aside product, sane mcap/TVL ratio band.
const comps = priced.filter((p) => setAsideReason(p) === null
  && p.mcap_usd! / p.tvl_usd > 0.02 && p.mcap_usd! / p.tvl_usd < 5);
// Odds peers: the ranked pool (no token) against token-recorded protocols in
// rankable categories (bridges/CEX/liquid products never launch a first token).
const peers = [...rankedPool, ...live.filter((p) => p.category === null || !ASIDE_CATS.has(p.category))];

function ageYears(p: Protocol): number | null {
  if (p.listed_at === null) return null;
  return Math.max(0.02, (asOfMs - Date.parse(`${p.listed_at}T00:00:00Z`)) / (365.25 * 86400000));
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[clamp(Math.floor(q * s.length), 0, s.length - 1)]!;
};

// ---------- small linear algebra (normal equations, Gauss-Jordan) ----------
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    const d = M[c]![c]! || 1e-12;
    for (let j = c; j <= n; j++) M[c]![j]! /= d;
    for (let r = 0; r < n; r++) {
      if (r !== c && M[r]![c]! !== 0) {
        const f = M[r]![c]!;
        for (let j = c; j <= n; j++) M[r]![j]! -= f * M[c]![j]!;
      }
    }
  }
  return M.map((row) => row[n]!);
}
function ols(X: number[][], y: number[], w: number[] | null, ridge: number): number[] {
  const n = X[0]!.length;
  const A = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const b = new Array<number>(n).fill(0);
  X.forEach((x, i) => {
    const wi = w === null ? 1 : w[i]!;
    for (let a = 0; a < n; a++) {
      b[a]! += wi * x[a]! * y[i]!;
      for (let c = 0; c < n; c++) A[a]![c]! += wi * x[a]! * x[c]!;
    }
  });
  for (let a = 0; a < n; a++) A[a]![a]! += ridge;
  return solve(A, b);
}
const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i]!, 0);

// ---------- value model: log10(mcap) ~ alpha + beta*log10(TVL) + category ----------
// Category effects are shrunken residual means, k = 8 pseudo-observations.
type ValueTerm = 'curvature' | 'growth7d' | 'log-age' | 'log-chains' | 'placebo-slug-len' | 'huber';
function valueFeatures(p: Protocol, terms: ValueTerm[]): number[] {
  const x = Math.log10(p.tvl_usd);
  const f = [1, x];
  for (const t of terms) {
    if (t === 'curvature') f.push((x - 8) ** 2);
    else if (t === 'growth7d') f.push(clamp(p.change_7d ?? 0, -50, 50) / 50);
    else if (t === 'log-age') f.push(Math.log10((ageYears(p) ?? 1.5) + 0.1));
    else if (t === 'log-chains') f.push(Math.log10(p.chains.length + 1));
    else if (t === 'placebo-slug-len') f.push(p.slug.length / 20);
  }
  return f;
}
interface ValueModel { coef: number[]; catEff: Map<string, number>; terms: ValueTerm[]; huber: boolean }
function fitValue(train: Protocol[], terms: ValueTerm[], huber: boolean): ValueModel {
  const eff = new Map<string, number>();
  let coef: number[] = [];
  for (let iter = 0; iter < 30; iter++) {
    const X = train.map((p) => valueFeatures(p, terms));
    const y = train.map((p) => Math.log10(p.mcap_usd!) - (eff.get(p.category ?? '—') ?? 0));
    let w: number[] | null = null;
    if (huber) {
      const c0 = ols(X, y, null, 1e-6);
      const res = y.map((v, i) => v - dot(c0, X[i]!));
      const mad = median(res.map((r) => Math.abs(r - median(res))));
      const scale = 1.4826 * mad || 0.3;
      w = res.map((r) => (Math.abs(r) <= 1.345 * scale ? 1 : (1.345 * scale) / Math.abs(r)));
    }
    coef = ols(X, y, w, 1e-6);
    const resid = new Map<string, number[]>();
    for (const p of train) {
      const r = Math.log10(p.mcap_usd!) - dot(coef, valueFeatures(p, terms));
      const key = p.category ?? '—';
      if (!resid.has(key)) resid.set(key, []);
      resid.get(key)!.push(r);
    }
    let delta = 0;
    for (const [cat, rs] of resid) {
      const next = (rs.length / (rs.length + 8)) * (rs.reduce((a, b) => a + b, 0) / rs.length);
      delta = Math.max(delta, Math.abs(next - (eff.get(cat) ?? 0)));
      eff.set(cat, next);
    }
    if (delta < 1e-9) break;
  }
  return { coef, catEff: eff, terms, huber };
}
const predictLogCap = (m: ValueModel, p: Protocol) =>
  dot(m.coef, valueFeatures(p, m.terms)) + (m.catEff.get(p.category ?? '—') ?? 0);
const foldMiss = (res: number[]) => median(res.map((r) => 10 ** Math.abs(r)));
function valueLoo(terms: ValueTerm[], huber: boolean): { miss: number; res: number[] } {
  const res = comps.map((p, i) => {
    const m = fitValue(comps.filter((_, j) => j !== i), terms, huber);
    return Math.log10(p.mcap_usd!) - predictLogCap(m, p);
  });
  return { miss: foldMiss(res), res };
}
function valueWalkForward(terms: ValueTerm[], huber: boolean): { miss: number; res: number[] } {
  // Expanding-window folds by listed date: train on the oldest share, test the next.
  const dated = comps.filter((p) => p.listed_at !== null)
    .sort((a, b) => a.listed_at!.localeCompare(b.listed_at!));
  const res: number[] = [];
  for (const frac of [0.5, 0.625, 0.75, 0.875]) {
    const k = Math.floor(dated.length * frac);
    const test = dated.slice(k, frac < 0.875 ? Math.floor(dated.length * (frac + 0.125)) : undefined);
    const m = fitValue(dated.slice(0, k), terms, huber);
    for (const p of test) res.push(Math.log10(p.mcap_usd!) - predictLogCap(m, p));
  }
  return { miss: foldMiss(res), res };
}
interface TermRow { term: string; kept: boolean; loo: number; wf: number }
const valueTermRows: TermRow[] = [];
let valueTerms: ValueTerm[] = [];
let valueHuber = false;
let curLoo = valueLoo(valueTerms, false);
let curWf = valueWalkForward(valueTerms, false);
valueTermRows.push({ term: 'log10 TVL + category (k=8)', kept: true, loo: curLoo.miss, wf: curWf.miss });
for (const cand of ['curvature', 'growth7d', 'log-age', 'log-chains', 'placebo-slug-len', 'huber'] as ValueTerm[]) {
  const terms2 = cand === 'huber' ? valueTerms : [...valueTerms, cand];
  const huber2 = valueHuber || cand === 'huber';
  const loo2 = valueLoo(terms2, huber2);
  const wf2 = valueWalkForward(terms2, huber2);
  const kept = loo2.miss < curLoo.miss - 0.0005 && wf2.miss < curWf.miss - 0.0005;
  valueTermRows.push({ term: cand, kept, loo: loo2.miss, wf: wf2.miss });
  if (kept) { valueTerms = terms2; valueHuber = huber2; curLoo = loo2; curWf = wf2; }
}
const valueModel = fitValue(comps, valueTerms, valueHuber);
const capIfLaunches = quantile(comps.map((p) => p.mcap_usd!), 0.8);
const looRes = curLoo.res;
const band = (lo: number, hi: number) => {
  const a = quantile(looRes, lo); const b = quantile(looRes, hi);
  return { a, b, measured: looRes.filter((r) => r >= a && r <= b).length / looRes.length };
};
const bandInner = band(0.25, 0.75);
const bandOuter = band(0.1, 0.9);

// ---------- odds model: logistic regression on peers ----------
// A protocol's family already records a token when a sibling (same slug prefix)
// carries a symbol — counted excluding the protocol itself.
const famTokenCount = new Map<string, number>();
for (const p of P) {
  if (p.symbol !== null) {
    const pre = p.slug.split('-')[0]!;
    famTokenCount.set(pre, (famTokenCount.get(pre) ?? 0) + 1);
  }
}
const familyHasToken = (p: Protocol) =>
  ((famTokenCount.get(p.slug.split('-')[0]!) ?? 0) - (p.symbol !== null ? 1 : 0)) > 0 ? 1 : 0;
const YIELD_CATS = new Set(['Yield', 'Yield Aggregator', 'Risk Curators', 'Onchain Capital Allocator',
  'Basis Trading', 'Leveraged Farming', 'Farm', 'Liquidity Manager']);
type OddsTerm = 'years-listed' | 'log10-tvl' | 'growth7d' | 'family-token' | 'category'
  | 'yield-family' | 'log-chains' | 'placebo-slug-len';
function oddsCatEffects(train: Protocol[]): Map<string, number> {
  const base = train.filter((p) => p.symbol !== null).length / train.length;
  const baseLogit = Math.log(base / (1 - base));
  const by = new Map<string, number[]>();
  for (const p of train) {
    const key = p.category ?? '—';
    if (!by.has(key)) by.set(key, []);
    by.get(key)!.push(p.symbol !== null ? 1 : 0);
  }
  const eff = new Map<string, number>();
  for (const [cat, ys] of by) {
    const rate = (ys.reduce((a, b) => a + b, 0) + 8 * base) / (ys.length + 8);
    eff.set(cat, Math.log(rate / (1 - rate)) - baseLogit);
  }
  return eff;
}
function oddsFeatures(p: Protocol, terms: OddsTerm[], catEff: Map<string, number>): number[] {
  const f = [1];
  for (const t of terms) {
    if (t === 'years-listed') f.push(ageYears(p) ?? 1.5);
    else if (t === 'log10-tvl') f.push(Math.log10(p.tvl_usd) - 8);
    else if (t === 'growth7d') f.push(clamp(p.change_7d ?? 0, -50, 50) / 50);
    else if (t === 'family-token') f.push(familyHasToken(p));
    else if (t === 'category') f.push(catEff.get(p.category ?? '—') ?? 0);
    else if (t === 'yield-family') f.push(p.category !== null && YIELD_CATS.has(p.category) ? 1 : 0);
    else if (t === 'log-chains') f.push(Math.log10(p.chains.length + 1));
    else if (t === 'placebo-slug-len') f.push(p.slug.length / 20);
  }
  return f;
}
interface OddsModel { w: number[]; catEff: Map<string, number>; terms: OddsTerm[] }
function fitOdds(train: Protocol[], terms: OddsTerm[]): OddsModel {
  const catEff = oddsCatEffects(train);
  const X = train.map((p) => oddsFeatures(p, terms, catEff));
  const y = train.map((p) => (p.symbol !== null ? 1 : 0));
  const ridge = 0.001;
  let w = new Array<number>(X[0]!.length).fill(0);
  for (let iter = 0; iter < 100; iter++) {
    const g = new Array<number>(w.length).fill(0);
    const H = Array.from({ length: w.length }, () => new Array<number>(w.length).fill(0));
    X.forEach((x, i) => {
      const z = clamp(dot(w, x), -30, 30);
      const pr = 1 / (1 + Math.exp(-z));
      for (let a = 0; a < w.length; a++) {
        g[a]! += x[a]! * (pr - y[i]!) + (a > 0 ? ridge * w[a]! : 0);
        for (let b = 0; b < w.length; b++) {
          H[a]![b]! += x[a]! * x[b]! * pr * (1 - pr) + (a === b && a > 0 ? ridge : 0);
        }
      }
    });
    const step = solve(H, g);
    w = w.map((v, i) => v - step[i]!);
    if (Math.max(...step.map(Math.abs)) < 1e-8) break;
  }
  return { w, catEff, terms };
}
const predictOdds = (m: OddsModel, p: Protocol) =>
  clamp(1 / (1 + Math.exp(-clamp(dot(m.w, oddsFeatures(p, m.terms, m.catEff)), -30, 30))), 0.02, 0.92);
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const brierOf = (pairs: [number, number][]) =>
  pairs.reduce((s, [pr, y]) => s + (pr - y) ** 2, 0) / pairs.length;
function aucOf(pairs: [number, number][]): number {
  const pos = pairs.filter(([, y]) => y === 1).map(([pr]) => pr);
  const neg = pairs.filter(([, y]) => y === 0).map(([pr]) => pr);
  let score = 0;
  for (const a of pos) for (const b of neg) score += a > b ? 1 : a === b ? 0.5 : 0;
  return score / (pos.length * neg.length);
}
function oddsCv(terms: OddsTerm[]): { brier: number; auc: number } {
  const idx = peers.map((_, i) => i);
  const rng = mulberry32(42);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [idx[i], idx[j]] = [idx[j]!, idx[i]!];
  }
  const pairs: [number, number][] = [];
  for (let k = 0; k < 10; k++) {
    const testSet = new Set(idx.filter((_, i) => i % 10 === k));
    const train = idx.filter((i) => !testSet.has(i)).map((i) => peers[i]!);
    const m = fitOdds(train, terms);
    for (const i of testSet) pairs.push([predictOdds(m, peers[i]!), peers[i]!.symbol !== null ? 1 : 0]);
  }
  return { brier: brierOf(pairs), auc: aucOf(pairs) };
}
function oddsWalkForward(terms: OddsTerm[]): { brier: number; auc: number } {
  const dated = peers.filter((p) => p.listed_at !== null)
    .sort((a, b) => a.listed_at!.localeCompare(b.listed_at!));
  const pairs: [number, number][] = [];
  for (const frac of [0.5, 0.625, 0.75, 0.875]) {
    const k = Math.floor(dated.length * frac);
    const test = dated.slice(k, frac < 0.875 ? Math.floor(dated.length * (frac + 0.125)) : undefined);
    const m = fitOdds(dated.slice(0, k), terms);
    for (const p of test) pairs.push([predictOdds(m, p), p.symbol !== null ? 1 : 0]);
  }
  return { brier: brierOf(pairs), auc: aucOf(pairs) };
}
interface OddsTermRow { term: string; kept: boolean; cv: number; wf: number }
const oddsTermRows: OddsTermRow[] = [];
let oddsTerms: OddsTerm[] = [];
let curCv = oddsCv(oddsTerms);
let curOddsWf = oddsWalkForward(oddsTerms);
oddsTermRows.push({ term: 'intercept (base rate)', kept: true, cv: curCv.brier, wf: curOddsWf.brier });
for (const cand of ['years-listed', 'log10-tvl', 'growth7d', 'family-token', 'category',
  'yield-family', 'log-chains', 'placebo-slug-len'] as OddsTerm[]) {
  const terms2 = [...oddsTerms, cand];
  const cv2 = oddsCv(terms2);
  const wf2 = oddsWalkForward(terms2);
  // A term survives only on a material gain in BOTH validations — noise and the
  // placebo die here.
  const kept = cv2.brier < curCv.brier - 0.001 && wf2.brier < curOddsWf.brier - 0.001;
  oddsTermRows.push({ term: cand, kept, cv: cv2.brier, wf: wf2.brier });
  if (kept) { oddsTerms = terms2; curCv = cv2; curOddsWf = wf2; }
}
const oddsModel = fitOdds(peers, oddsTerms);

// ---------- farm economics: $7,500 for 12 weeks ----------
const CAPITAL = 7500; const WEEKS = 12; const WAGE_BAR = 85;
const GAS_BY_CHAIN: Record<string, number> = {
  Ethereum: 14, Solana: 0.4, Base: 0.6, Arbitrum: 0.8, Optimism: 0.7, Polygon: 0.5,
  BSC: 0.9, Avalanche: 1.1, Bitcoin: 6, Tron: 2.5, Sui: 0.5, Aptos: 0.5,
};
const cheapestGas = (p: Protocol) => Math.min(...p.chains.map((c) => GAS_BY_CHAIN[c] ?? 3), 14);
const CATEGORY_ACTION: Record<string, string> = {
  Dexs: 'provide two-sided liquidity in the deepest pool and route one genuine swap a week through it',
  Lending: 'supply the main collateral market and keep a small borrow open so both sides of the book see you',
  Derivatives: 'keep a small delta-neutral perp position open and rebalance it once a week',
  Yield: 'deposit into the flagship vault and let the strategy run; top up only on the weekly check',
  'Yield Aggregator': 'deposit into the flagship vault and let the strategy run; top up only on the weekly check',
  'Risk Curators': 'deposit into the curated vault with the largest TVL and stay through curator rotations',
  'Onchain Capital Allocator': 'deposit into the main allocator vault and keep the position through weekly rebalances',
  RWA: 'hold the tokenized treasury product and complete any identity step the issuer asks for',
  CDP: 'open a conservative CDP against blue-chip collateral and keep the health factor above 2',
  Chain: 'bridge in, use the native bridge and two native apps weekly so activity is broad, not one contract',
  Restaking: 'restake through the main operator set and keep the delegation unchanged for the full window',
  'Restaked BTC': 'deposit BTC into the restaking product and keep the receipt token in the same wallet',
  'Anchor BTC': 'deposit BTC into the anchor product and keep the receipt token in the same wallet',
  'Decentralized BTC': 'mint or hold the decentralized BTC asset and use it in one lending market weekly',
};
interface FarmPlan {
  gross: number; carry: number; gas: number; hours: number; net: number;
  netPerHour: number; verdict: 'Farm' | 'Marginal' | 'Skip'; steps: string[];
}
function farmPlan(p: Protocol, implied: number, odds: number): FarmPlan {
  // Assumptions, stated on the page: 12% of supply reaches farmers, split
  // pro-rata over the half of TVL assumed actively farming; implied already
  // carries the launch odds, so gross is the odds-weighted expectation.
  const gross = implied * 0.12 * (CAPITAL / (0.5 * p.tvl_usd + CAPITAL));
  const carry = CAPITAL * 0.06 * (WEEKS / 52);
  const gasPerTx = cheapestGas(p);
  const txCount = 26;
  const gas = gasPerTx * txCount;
  const hours = 1.5 + WEEKS * 0.35 + 0.5;
  const net = gross - carry - gas;
  const netPerHour = net / hours;
  const verdict = netPerHour >= WAGE_BAR ? 'Farm' : netPerHour >= WAGE_BAR * 0.35 ? 'Marginal' : 'Skip';
  const chain = p.chains.reduce((best, c) =>
    ((GAS_BY_CHAIN[c] ?? 3) < (GAS_BY_CHAIN[best] ?? 3) ? c : best), p.chains[0] ?? 'Ethereum');
  const action = CATEGORY_ACTION[p.category ?? ''] ??
    'deposit into the flagship product and use the core feature once a week with real size';
  const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`;
  const steps = [
    `Week 0, budget check: commit ${money(CAPITAL)} only if losing the carry (${money(carry)} at 6%/yr for 12 weeks) is acceptable; expected gross here is ${money(gross)} at ${(odds * 100).toFixed(0)}% launch odds, verdict ${verdict}.`,
    `Bridge ${money(CAPITAL)} to ${chain} (cheapest of its ${p.chains.length} chain${p.chains.length === 1 ? '' : 's'}, about $${gasPerTx.toFixed(2)} gas per transaction) and split it 70/30 between the main position and a reserve for weekly activity.`,
    `Deposit the 70% tranche: ${action}; keep the receipt position in one wallet so the full history reads as one farmer.`,
    `Every week for 12 weeks: one genuine use with the 30% tranche (swap, borrow, vote or rebalance as the product allows), about 20 minutes and one transaction each time.`,
    `Thursday check, 10 minutes: confirm TVL and your share have not diluted below half the starting share; if they have, stop adding and let the position ride to week 12.`,
    `Exit rule: leave early only if TVL falls 40% from entry or the team rules out a token in writing; otherwise hold the full 12 weeks (${hours.toFixed(1)} hours total, net ${money(net)}, ${money(netPerHour)}/hour against the $85/hour bar).`,
    `Week 12: withdraw principal, claim anything distributed, and record the outcome against the ${money(gross)} expectation before deciding on a second window.`,
  ];
  return { gross, carry, gas, hours, net, netPerHour, verdict, steps };
}

// ---------- board assembly ----------
interface Row {
  slug: string; name: string; rank: number; implied_value_usd: number;
  category: string; chains: string[]; tvl_usd: number; change_7d: number | null;
  age_years: number | null; watchlist: boolean; odds: number;
  if_launches_usd: number; uncapped_usd: number; capped: boolean;
  p25_usd: number; p75_usd: number; p10_usd: number; p90_usd: number;
  rank_lo: number; rank_hi: number; verdict: string; net_per_hour: number;
  gross_usd: number; carry_usd: number; gas_usd: number; hours: number; net_usd: number;
  farm_steps: string[];
}
function impliedOf(vm: ValueModel, om: OddsModel, p: Protocol) {
  const uncapped = 10 ** predictLogCap(vm, p);
  const ifLaunches = Math.min(uncapped, capIfLaunches);
  const odds = predictOdds(om, p);
  return { uncapped, ifLaunches, odds, implied: ifLaunches * odds };
}
const scored = rankedPool.map((p) => ({ p, ...impliedOf(valueModel, oddsModel, p) }))
  .sort((a, b) => b.implied - a.implied || a.p.slug.localeCompare(b.p.slug));
// Bootstrap: 200 seeded refits of both models; rank range = P10-P90 of ranks.
const bootRanks = new Map<string, number[]>(scored.map(({ p }) => [p.slug, []]));
{
  const rng = mulberry32(20261214);
  const resample = <T,>(xs: T[]) => xs.map(() => xs[Math.floor(rng() * xs.length)]!);
  for (let b = 0; b < 200; b++) {
    const vm = fitValue(resample(comps), valueTerms, valueHuber);
    const om = fitOdds(resample(peers), oddsTerms);
    const order = rankedPool.map((p) => ({ slug: p.slug, v: impliedOf(vm, om, p).implied }))
      .sort((a, b2) => b2.v - a.v || a.slug.localeCompare(b2.slug));
    order.forEach((o, i) => bootRanks.get(o.slug)!.push(i + 1));
  }
}
const rows: Row[] = scored.map((s, i) => {
  const farm = farmPlan(s.p, s.implied, s.odds);
  const ranks = bootRanks.get(s.p.slug)!;
  const impliedInt = Math.max(1, Math.round(s.implied));
  return {
    slug: s.p.slug, name: s.p.name, rank: i + 1, implied_value_usd: impliedInt,
    category: s.p.category ?? '—', chains: s.p.chains, tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d, age_years: ageYears(s.p), watchlist: watch.has(s.p.slug),
    odds: s.odds, if_launches_usd: Math.round(s.ifLaunches), uncapped_usd: Math.round(s.uncapped),
    capped: s.uncapped > capIfLaunches,
    // Ranges carry the held-out value uncertainty, capped the same way the
    // point estimate is: min(cap, uncapped x residual quantile) x odds.
    p25_usd: Math.round(Math.min(capIfLaunches, s.uncapped * 10 ** bandInner.a) * s.odds),
    p75_usd: Math.round(Math.min(capIfLaunches, s.uncapped * 10 ** bandInner.b) * s.odds),
    p10_usd: Math.round(Math.min(capIfLaunches, s.uncapped * 10 ** bandOuter.a) * s.odds),
    p90_usd: Math.round(Math.min(capIfLaunches, s.uncapped * 10 ** bandOuter.b) * s.odds),
    rank_lo: Math.round(quantile(ranks, 0.1)), rank_hi: Math.round(quantile(ranks, 0.9)),
    verdict: farm.verdict, net_per_hour: Math.round(farm.netPerHour),
    gross_usd: Math.round(farm.gross), carry_usd: Math.round(farm.carry),
    gas_usd: Math.round(farm.gas), hours: farm.hours, net_usd: Math.round(farm.net),
    farm_steps: farm.steps,
  };
});
// Implied values must not rise as rank ascends (rounding guard).
for (let i = 1; i < rows.length; i++) {
  if (rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) {
    rows[i]!.implied_value_usd = rows[i - 1]!.implied_value_usd;
  }
}
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
const checksum = fnv1a(rows.map((r) => `${r.slug}:${r.implied_value_usd}`).join('|'));
const asideByReason = new Map<string, number>();
for (const p of setAside) {
  const reason = setAsideReason(p)!;
  asideByReason.set(reason, (asideByReason.get(reason) ?? 0) + 1);
}
const meta = {
  as_of: snap.as_of, floor_usd: snap.floor_usd, checksum,
  ledger: {
    total: P.length, ranked: rankedPool.length,
    watchlist: rows.filter((r) => r.watchlist).length,
    off_list: rankedPool.filter((p) => p.tvl_usd >= snap.floor_usd && !watch.has(p.slug)).length,
    early: rankedPool.filter((p) => p.tvl_usd < snap.floor_usd).length,
    live: live.length, priced: priced.length, no_cap: live.length - priced.length,
    set_aside: setAside.length,
    aside_reasons: [...asideByReason.entries()].sort((a, b) => b[1] - a[1]),
  },
  never_ranked: [...setAside].sort((a, b) => b.tvl_usd - a.tvl_usd).slice(0, 5)
    .map((p) => ({ name: p.name, tvl_usd: p.tvl_usd, reason: setAsideReason(p)! })),
  value: {
    comps: comps.length, alpha: valueModel.coef[0]!, beta: valueModel.coef[1]!,
    coef: valueModel.coef, terms: valueTerms, huber: valueHuber,
    cat_eff: Object.fromEntries(valueModel.catEff),
    cap_usd: Math.round(capIfLaunches),
    loo_miss: curLoo.miss, wf_miss: curWf.miss,
    loo_med_log_err: median(looRes.map(Math.abs)),
    band_inner: { stated: 50, measured: Math.round(bandInner.measured * 100) },
    band_outer: { stated: 80, measured: Math.round(bandOuter.measured * 100) },
    term_rows: valueTermRows,
    comp_points: comps.map((p) => ({
      slug: p.slug, category: p.category ?? '—', tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!,
      change_7d: p.change_7d, chains: p.chains.length, age_years: ageYears(p),
    })),
  },
  odds: {
    peers: peers.length, token_peers: peers.filter((p) => p.symbol !== null).length,
    coef: oddsModel.w, terms: oddsTerms, cv_brier: curCv.brier, cv_auc: curCv.auc,
    wf_brier: curOddsWf.brier, wf_auc: curOddsWf.auc, term_rows: oddsTermRows,
  },
  farm: {
    capital: CAPITAL, weeks: WEEKS, wage_bar: WAGE_BAR,
    worth: rows.filter((r) => r.verdict === 'Farm').length,
    marginal: rows.filter((r) => r.verdict === 'Marginal').length,
    never_farm: [...rows].sort((a, b) => a.net_per_hour - b.net_per_hour).slice(0, 5)
      .map((r) => ({ rank: r.rank, name: r.name, net_per_hour: r.net_per_hour, tvl_usd: r.tvl_usd })),
  },
  board_total_usd: rows.reduce((s, r) => s + r.implied_value_usd, 0),
};

// ---------- write outputs ----------
mkdirSync(join(outDir, 'dashboard'), { recursive: true });
mkdirSync(join(outDir, 'screenshots'), { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows })}\n`);
for (const dir of ['dashboard', 'screenshots']) {
  for (const name of readdirSync(join(here, dir))) {
    if (name.startsWith('.')) continue;
    const src = join(here, dir, name);
    if (statSync(src).isFile()) copyFileSync(src, join(outDir, dir, name));
  }
}
// Data last by name (zz-) so the dossier text shows the app source whole first.
writeFileSync(join(outDir, 'dashboard', 'zz-data.js'),
  `window.RADAR=${JSON.stringify({ meta, rows })};\n`);
writeFileSync(join(outDir, 'dossier.json'),
  buildDossier(outDir, { text_max_bytes: 65536 }));
const keptValue = valueTermRows.filter((t) => t.kept).length - 1;
const keptOdds = oddsTermRows.filter((t) => t.kept).length - 1;
process.stdout.write(
  `token radar v4: ledger ranked=${meta.ledger.ranked} live=${meta.ledger.live} set-aside=${meta.ledger.set_aside} of ${meta.ledger.total}\n`
  + `value: comps=${meta.value.comps} alpha=${meta.value.alpha.toFixed(2)} beta=${meta.value.beta.toFixed(2)} cap=$${(meta.value.cap_usd / 1e6).toFixed(1)}M LOO x${meta.value.loo_miss.toFixed(2)} WF x${meta.value.wf_miss.toFixed(2)} terms ${keptValue}/${valueTermRows.length - 1} honesty ${meta.value.band_inner.measured}/${meta.value.band_outer.measured}\n`
  + `odds: peers=${meta.odds.peers} token=${meta.odds.token_peers} Brier ${meta.odds.cv_brier.toFixed(3)} AUC ${meta.odds.cv_auc.toFixed(3)} WF Brier ${meta.odds.wf_brier.toFixed(3)} terms ${keptOdds}/${oddsTermRows.length - 1}\n`
  + `board: ${rows.length} rows, watchlist ${meta.ledger.watchlist}/${snap.watchlist.length}, farm-now ${meta.farm.worth}/${rows.length}, checksum ${checksum}\n`
  + `top5: ${rows.slice(0, 5).map((r) => `#${r.rank} ${r.name} $${(r.implied_value_usd / 1e6).toFixed(1)}M odds ${(r.odds * 100).toFixed(0)}% ${r.verdict} $${r.net_per_hour}/h`).join(' | ')}\n`);
if (!existsSync(join(outDir, 'board.json'))) process.exit(1);
