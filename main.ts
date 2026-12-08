// LedgerDip — a TrendDip bot for the BTC Ledger competition (btc-ledger/v1).
//
// Idea: the market pays 0.3% a trade and the score is final BTC times
// (1 - worst drawdown), so churn loses and drawdown is taxed twice. The bot
// therefore trades rarely: it only buys a dip while an asset trends up
// against BTC, sizes each buy as a fixed share of total holdings, and exits
// on a take-profit, a stop-loss, a trend turn, or a portfolio drawdown guard.
// When nothing trends up it stays in BTC (score 1.0, no drawdown) instead of
// churning like the momentum baseline (dev 0.621).
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// {"asset","t","open","high","low","close","volume":"0"} with prices as
// decimal integer strings in pBTC per whole unit; answer each line with one
// JSON decision {"action":"hold"} | {"action":"buy","pct":N} |
// {"action":"sell","pct":N}, N a whole number 20..100, % of total holdings.
// Orders fill at the next candle's open with a 0.3% fee. No balance is ever
// sent, so the bot mirrors the house ledger itself (balance, quantities,
// pending orders) to know its holdings and to never over-commit.
//
// Deterministic: no clock, no randomness; every decision is a pure function
// of the candles seen so far. All money math is BigInt; only the trend
// filter (log-price EMAs) uses floats, which are deterministic in Node.

// ---- tunable parameters (tuned on the dev window with the local scorer;
// the scorer is an exact port of the house engine, verified to reproduce the
// momentum baseline's official score 620892344722 to the pBTC) ----
const FAST_SPAN = 10; // steps (2.5h) for the fast log-price EMA
const SLOW_SPAN = 24; // steps (6h) for the slow log-price EMA
const MIN_HISTORY = 24; // closes seen before the first buy
const DIP_BPS = 60; // buy the dip: close this far under the fast EMA (0.60%)
const BUY_PCT = 50; // % of total holdings per buy
const MAX_ASSET_PCT = 50; // cap one asset's position value at this % of E
const TP_BPS = 150; // take profit: close this far above the entry price (1.5%)
const TP_PCT = 50; // % of holdings to sell on take-profit (rest keeps riding)
const SL_BPS = 180; // stop loss: close this far below the entry price (1.8%)
const DD_GUARD_BPS = 250; // sell everything if equity falls this far off peak
const COOLDOWN = 0; // steps to wait before rebuying an asset just sold
// ----------------------------------------------------------------------------

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_BPS = 30n;
const BPS = 10_000n;
const HOLD = '{"action":"hold"}\n';

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

interface AssetState {
  closes: number[]; // log closes, for the EMAs
  emaF: number; // fast EMA of log close
  emaS: number; // slow EMA of log close
  qty: bigint; // units held, in 1e-12 units
  entry: bigint | null; // fill price (open) of the current position
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  lastClose: bigint;
  cooldownUntil: number; // step index; no rebuy before this
}

const assets = new Map<string, AssetState>();
let balance: bigint = START_PBTC;
let peakEquity: bigint = START_PBTC;
let stepIndex = 0;
let lastT = -1;

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], emaF: 0, emaS: 0, qty: 0n, entry: null, pending: null, lastClose: 0n, cooldownUntil: 0 };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = balance;
  for (const s of assets.values()) if (s.qty > 0n) e += value(s.qty, s.lastClose);
  return e;
}

/** Apply a pending order that filled at this line's open (or reject it). */
function settlePending(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (t !== p.t + STEP_MS) return; // no candle at the next step: rejected
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * PBTC) / open;
    if (q === 0n) return; // zero-qty fill: rejected, no BTC moves
    balance -= p.amount;
    s.qty += q;
    s.entry = open;
  } else {
    const gross = value(p.amount, open);
    balance += afterFee(gross);
    s.qty -= p.amount;
    if (s.qty === 0n) s.entry = null;
  }
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const o = BigInt(open);
  const k = BigInt(close);
  const s = assetState(asset as string);
  if (t !== lastT) {
    stepIndex++;
    lastT = t as number;
  }
  const step = stepIndex;

  // 1. Settle the order decided on this asset's previous line.
  settlePending(s, t as number, o);
  s.lastClose = k;

  // 2. Update the trend filter on the log close.
  const lc = Math.log(Number(k));
  if (s.closes.length === 0) {
    s.emaF = lc;
    s.emaS = lc;
  } else {
    const aF = 2 / (FAST_SPAN + 1);
    const aS = 2 / (SLOW_SPAN + 1);
    s.emaF += aF * (lc - s.emaF);
    s.emaS += aS * (lc - s.emaS);
  }
  s.closes.push(lc);

  // 3. Portfolio state for sizing and the drawdown guard.
  const e = equity();
  if (e > peakEquity) peakEquity = e;
  const drawdown = Number((peakEquity - e) * 10000n / peakEquity); // in bps

  const heldValue = s.qty > 0n ? value(s.qty, k) : 0n;
  const uptrend = s.emaF > s.emaS;
  const dipBps = Math.round((s.emaF - lc) * 10000); // how far under the fast EMA

  // 4. Exits first: drawdown guard, stop-loss, take-profit, trend turn.
  if (s.qty > 0n && s.entry !== null) {
    if (drawdown >= DD_GUARD_BPS) {
      s.pending = { side: 'sell', amount: s.qty, t: t as number };
      s.cooldownUntil = step + COOLDOWN;
      return '{"action":"sell","pct":100}\n';
    }
    // Price move vs entry, in bps (integer math on the ratio).
    const moveBps = Number(((k - s.entry) * 10000n) / s.entry);
    if (moveBps <= -SL_BPS) {
      s.pending = { side: 'sell', amount: s.qty, t: t as number };
      s.cooldownUntil = step + COOLDOWN;
      return '{"action":"sell","pct":100}\n';
    }
    if (moveBps >= TP_BPS) {
      const want = (e * BigInt(TP_PCT)) / 100n;
      const q = (want * PBTC) / k;
      const sellQty = q >= s.qty ? s.qty : q;
      s.pending = { side: 'sell', amount: sellQty, t: t as number };
      s.cooldownUntil = step + COOLDOWN;
      return `{"action":"sell","pct":${TP_PCT}}\n`;
    }
    if (!uptrend) {
      s.pending = { side: 'sell', amount: s.qty, t: t as number };
      s.cooldownUntil = step + COOLDOWN;
      return '{"action":"sell","pct":100}\n';
    }
  }

  // 5. Entries: a dip in an uptrend, with room under the per-asset cap.
  if (s.pending === null && s.closes.length >= MIN_HISTORY && uptrend && dipBps >= DIP_BPS && step >= s.cooldownUntil) {
    const capValue = (e * BigInt(MAX_ASSET_PCT)) / 100n;
    if (heldValue < capValue) {
      const room = capValue - heldValue;
      let spend = (e * BigInt(BUY_PCT)) / 100n;
      if (spend > room) spend = room;
      // Never commit BTC the balance cannot cover (pending buys excluded).
      let pendingBuys = 0n;
      for (const a of assets.values()) if (a.pending?.side === 'buy') pendingBuys += a.pending.amount;
      const available = balance - pendingBuys;
      if (spend > available) spend = available;
      if (spend > 0n) {
        // pct must be a whole number 20..100 of total holdings.
        const pct = Number((spend * 100n) / e);
        if (pct >= 20) {
          const realSpend = (e * BigInt(pct)) / 100n;
          s.pending = { side: 'buy', amount: realSpend, t: t as number };
          return `{"action":"buy","pct":${pct}}\n`;
        }
      }
    }
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = decide(line);
  if (!process.stdout.write(out)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
