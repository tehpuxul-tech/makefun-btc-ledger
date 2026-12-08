# STRATEGY.md — LedgerDip

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles. Every trade pays a 0.3% fee and must be 20–100% of
total holdings; orders fill at the next candle's open. The score is

    score = final BTC × (1 − worst drawdown)

so the score taxes drawdown twice: once in the final balance, once in the
multiplier. Churn loses (the house momentum baseline pays 0.23 BTC in fees
and scores 0.621 on the dev window), and so does riding a falling asset.
The bot therefore trades rarely and only with the trend.

## How it decides

The bot never receives a balance or a position — only candle lines — so it
mirrors the house ledger itself: BTC balance, quantities per asset and
pending orders. A pending order is settled when the asset's next line arrives
at exactly t + 15 minutes (filled at that candle's open); a later line means
the order was rejected and nothing changed. Total holdings E is the balance
plus every position at its latest close, computed the same way the house
does, so a buy is never sized beyond what the balance can cover.

Per asset it keeps the log closes and two EMAs of them: fast (10 steps,
2.5 h) and slow (24 steps, 6 h).

- **Entry — buy the dip in an uptrend.** After 24 closes of history, when
  the fast EMA is above the slow EMA (uptrend) and the close sits at least
  0.60% under the fast EMA (a pullback), buy 50% of total holdings, capped
  so one asset never exceeds 50% of holdings. The buy fills at the next
  open; that open becomes the entry price.
- **Exit — take profit, stop, trend turn, drawdown guard.** From the entry
  price: at +1.5% sell half the position (the rest keeps riding); at −1.8%
  sell everything; when the fast EMA falls under the slow EMA sell
  everything; and if total equity falls 2.5% off its peak, sell everything.
  A sell is always 100% of holdings for a full exit, which closes the whole
  position even after it shrank under 20% of holdings.
- **Otherwise hold.** When no asset trends up, the bot stays in BTC: score
  1.0 with no drawdown beats churning in a falling market.

## Why this shape

The dev window (1–4 Dec 2026) is choppy for two days, then all three assets
rise 7–10% against BTC in the last day. The bot stays nearly flat through
the chop (first-half score 0.9999) and captures the rally (second-half
1.0136, full window 1.0319). On a mirrored falling market it scores 0.988 —
the cost of two early dip-buys before the trend filter shuts entries off.

## Dev-window results (official kit scorer, `grade-local`, process driver)

| | score (pBTC) | final BTC | worst drawdown | trades | fees |
|---|---|---|---|---|---|
| LedgerDip | 1,031,931,454,210 | 1.0390 | 0.68% | 24 | 0.0304 BTC |
| momentum baseline | 620,892,344,722 | 0.7880 | 21.20% | 440 | 0.2324 BTC |
| hold baseline | 1,000,000,000,000 | 1.0000 | 0.00% | 0 | 0 |

Deterministic: two official runs give the identical action log
(`f89781fd9680c3d1c93c00f06d86b791888cb6671e81403f3389d9c9d58974a0`) and
score. No clock, no randomness; every decision is a pure function of the
candles seen so far. All money math is BigInt; only the EMAs use floats.

## Parameters

`FAST_SPAN 10`, `SLOW_SPAN 24`, `MIN_HISTORY 24`, `DIP_BPS 60`,
`BUY_PCT 50`, `MAX_ASSET_PCT 50`, `TP_BPS 150`, `TP_PCT 50`,
`SL_BPS 180`, `DD_GUARD_BPS 250`, `COOLDOWN 0`. Tuned by coordinate
descent on the dev window with a local scorer that is an exact port of the
house engine (verified to reproduce the momentum baseline's official score
to the pBTC); neighbouring parameter values score within ~0.01, so the
configuration sits on a plateau, not a razor edge. The stop-loss and the
drawdown guard never fire on the dev window — they exist for the unseen
final window.
