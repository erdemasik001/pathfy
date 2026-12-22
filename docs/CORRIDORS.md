# Mainnet corridor depth — Phase 0

Read-only measurement of how deep Stellar's native liquidity (SDEX order books plus classic liquidity pools) really is for path payments. Pathfy's slippage bounds and its `AT_RISK` verdict are calibrated from this data.

Measured on **2026-12-21** against `https://horizon.stellar.org`. Raw data is in `data/corridors/` and `data/corridors-short/`. Reproduce with:

```bash
npm run measure -- --rounds 3 --interval-min 30
npx tsx src/corridors/report.ts data/corridors
```

## Gate result: PASS

The spec requires at least **3 corridors** that are `ADEQUATE` or `DEEP` and keep a repeatable path at the **USD 1,000** level.

**13 of 14 corridors pass in every round:**

- 11 are `DEEP`: XLM↔USDC, USDC↔EURC, XLM↔EURC, AQUA→USDC, yXLM→USDC, XRP→USDC, USDC→PYUSD and USDC→CETES.
- 2 are `ADEQUATE`: VELO→USDC and SHX→USDC.
- BTC→USDC is the only `THIN` corridor at USD 1,000.
- Every measurement in every round found a path (126/126 in the 30-minute rounds).

## Method

| Item | Value |
| --- | --- |
| Corridors | 14, written as source → destination. Six are mandatory from the spec. Six pay the highest 7-day-volume mainnet assets (stellar.expert ranking) into USDC. Two are stablecoin/FX corridors: PYUSD, and CETES (a peso-denominated asset). |
| Sizes | USD 10 / 1,000 / 10,000 worth of the destination asset. The USD rate is a 100 USDC strict-send quote taken at the start of each round. |
| Path | `GET /paths/strict-receive` with `source_assets`. The path with the **cheapest** `source_amount` is chosen, which is what a naive integration does. |
| Hop depth | For each hop A→B: the `asks` from `GET /order_book?selling_asset=B&buying_asset=A`, plus every pool from `GET /liquidity_pools?reserves=A,B`. Depth is the amount of B obtainable at no worse than **best price × 1.02**. For a pool this is solved in closed form from x·y=k with a 30 bp fee (`src/corridors/depth.ts`). The 2% band matches the 200 bps slippage reserved for `THIN`. |
| Required amount | The path is walked backwards from the destination amount. Each hop's input is its output need × the hop's best price. The median error of this estimate against Horizon's `source_amount` is 9 bps (see Finding 2 for the outliers). |
| `headroomRatio` | Depth ÷ need on the **thinnest** hop. |
| Rounds | 3 rounds 30 minutes apart (ledgers 66115713 → 66116993). The third round was 76 minutes after the second because the host went to sleep. Then 3 more rounds about 1.5 minutes apart (ledgers 66117014 → 66117050) to calibrate against the 60-second quote lifetime. |
| Load | About 185 Horizon requests per round. No 429 responses. |

## Results — 30-minute rounds

"Price drift" is the max − min of the effective price (source_amount ÷ dest_amount) across rounds, in bps. "Pool share" is the share of depth on the thinnest hop that came from liquidity pools.

| Corridor | Size (USD) | Path found | Hops | Path | Min headroom | Median headroom | Worst verdict | Price drift (bps) | Pool share, thinnest hop |
| --- | ---: | :---: | :---: | --- | ---: | ---: | --- | ---: | ---: |
| XLM->USDC | 10 | 3/3 | 1,3 | XLM → USDC<br>XLM → SGB → AQUA → USDC | 0.40 | 0.40 | THIN | 3.3e+3 | 0% |
| XLM->USDC | 1,000 | 3/3 | 1 | XLM → USDC | 123.87 | 127.45 | DEEP | 35.9 | 5% |
| XLM->USDC | 10,000 | 3/3 | 1 | XLM → USDC | 12.38 | 12.75 | DEEP | 35.2 | 5% |
| USDC->XLM | 10 | 3/3 | 1 | USDC → XLM | 2.4e+3 | 2.6e+3 | DEEP | 32.6 | 17% |
| USDC->XLM | 1,000 | 3/3 | 1 | USDC → XLM | 23.50 | 25.73 | DEEP | 32.1 | 17% |
| USDC->XLM | 10,000 | 3/3 | 1 | USDC → XLM | 2.35 | 2.57 | ADEQUATE | 73.5 | 17% |
| USDC->EURC | 10 | 3/3 | 1 | USDC → EURC | 6.4e+3 | 6.7e+3 | DEEP | 4.6 | 0% |
| USDC->EURC | 1,000 | 3/3 | 1 | USDC → EURC | 63.94 | 66.57 | DEEP | 4.6 | 0% |
| USDC->EURC | 10,000 | 3/3 | 1 | USDC → EURC | 6.39 | 6.66 | DEEP | 7.0 | 0% |
| EURC->USDC | 10 | 3/3 | 1 | EURC → USDC | 5.3e+3 | 5.4e+3 | DEEP | 8.1 | 0% |
| EURC->USDC | 1,000 | 3/3 | 1 | EURC → USDC | 53.21 | 53.66 | DEEP | 7.9 | 0% |
| EURC->USDC | 10,000 | 3/3 | 1 | EURC → USDC | 5.32 | 5.37 | DEEP | 8.7 | 0% |
| XLM->EURC | 10 | 3/3 | 2 | XLM → USDC → EURC | 6.4e+3 | 6.7e+3 | DEEP | 38.9 | 0% |
| XLM->EURC | 1,000 | 3/3 | 2 | XLM → USDC → EURC | 63.94 | 66.57 | DEEP | 30.2 | 0% |
| XLM->EURC | 10,000 | 3/3 | 2 | XLM → USDC → EURC | 6.39 | 6.66 | DEEP | 36.6 | 0% |
| EURC->XLM | 10 | 3/3 | 2 | EURC → USDC → XLM | 2.4e+3 | 2.6e+3 | DEEP | 37.0 | 17% |
| EURC->XLM | 1,000 | 3/3 | 2 | EURC → USDC → XLM | 23.57 | 25.73 | DEEP | 37.4 | 17% |
| EURC->XLM | 10,000 | 3/3 | 2 | EURC → USDC → XLM | 2.36 | 2.57 | ADEQUATE | 82.7 | 17% |
| AQUA->USDC | 10 | 3/3 | 2 | AQUA → XLM → USDC | 3.7e+3 | 3.7e+3 | DEEP | 35.9 | 1% |
| AQUA->USDC | 1,000 | 3/3 | 2 | AQUA → XLM → USDC | 37.06 | 37.15 | DEEP | 27.2 | 1% |
| AQUA->USDC | 10,000 | 3/3 | 2 | AQUA → XLM → USDC | 3.71 | 3.71 | ADEQUATE | 28.5 | 1% |
| yXLM->USDC | 10 | 3/3 | 2,3 | yXLM → XLM → USDC<br>yXLM → SGB → AQUA → USDC | 0.27 | 0.27 | THIN | 1.4e+4 | 0% |
| yXLM->USDC | 1,000 | 3/3 | 2 | yXLM → XLM → USDC | 123.80 | 127.44 | DEEP | 26.2 | 5% |
| yXLM->USDC | 10,000 | 3/3 | 2 | yXLM → XLM → USDC | 12.38 | 12.75 | DEEP | 27.6 | 5% |
| VELO->USDC | 10 | 3/3 | 3,1 | VELO → SHX → XLM → USDC<br>VELO → USDC | 1.40 | 23.74 | THIN | 18.7 | 100% |
| VELO->USDC | 1,000 | 3/3 | 2 | VELO → XLM → USDC | 2.42 | 2.43 | ADEQUATE | 47.9 | 18% |
| VELO->USDC | 10,000 | 3/3 | 2 | VELO → XLM → USDC | 0.24 | 0.24 | THIN | 34.5 | 18% |
| SHX->USDC | 10 | 3/3 | 2 | SHX → XLM → USDC | 316.12 | 328.83 | DEEP | 198.1 | 59% |
| SHX->USDC | 1,000 | 3/3 | 2 | SHX → XLM → USDC | 3.16 | 3.29 | ADEQUATE | 191.4 | 59% |
| SHX->USDC | 10,000 | 3/3 | 2 | SHX → XLM → USDC | 0.32 | 0.33 | THIN | 197.8 | 59% |
| XRP->USDC | 10 | 3/3 | 1,2 | XRP → USDC<br>XRP → XLM → USDC | 30.27 | 30.32 | DEEP | 54.6 | 5% |
| XRP->USDC | 1,000 | 3/3 | 2 | XRP → XLM → USDC | 6.96 | 8.16 | DEEP | 57.7 | 5% |
| XRP->USDC | 10,000 | 3/3 | 2 | XRP → XLM → USDC | 0.70 | 0.82 | THIN | 37.2 | 5% |
| BTC->USDC | 10 | 3/3 | 1 | BTC → USDC | 34.28 | 40.69 | DEEP | 99.6 | 47% |
| BTC->USDC | 1,000 | 3/3 | 3 | BTC → BTCLN → XLM → USDC | 0.62 | 0.67 | THIN | 41.2 | 100% |
| BTC->USDC | 10,000 | 3/3 | 3 | BTC → BTCLN → XLM → USDC | 0.06 | 0.07 | THIN | 42.2 | 100% |
| USDC->PYUSD | 10 | 3/3 | 1 | USDC → PYUSD | 3.5e+3 | 3.6e+3 | DEEP | 1.3 | 0% |
| USDC->PYUSD | 1,000 | 3/3 | 1 | USDC → PYUSD | 35.49 | 35.51 | DEEP | 1.3 | 0% |
| USDC->PYUSD | 10,000 | 3/3 | 1 | USDC → PYUSD | 3.55 | 3.55 | ADEQUATE | 0.3 | 0% |
| USDC->CETES | 10 | 3/3 | 1 | USDC → CETES | 5.8e+3 | 1.9e+4 | DEEP | 20.7 | 0% |
| USDC->CETES | 1,000 | 3/3 | 1 | USDC → CETES | 58.17 | 185.27 | DEEP | 20.7 | 0% |
| USDC->CETES | 10,000 | 3/3 | 1 | USDC → CETES | 5.82 | 18.53 | DEEP | 20.8 | 0% |

## Results — short-interval rounds (~1.5 min apart)

These rounds stand in for "the market moves between quote and submit". The quote lifetime is 60 seconds.

| Corridor | Size (USD) | Path found | Hops | Path | Min headroom | Median headroom | Worst verdict | Price drift (bps) | Pool share, thinnest hop |
| --- | ---: | :---: | :---: | --- | ---: | ---: | --- | ---: | ---: |
| XLM->USDC | 10 | 3/3 | 3 | XLM → SGB → AQUA → USDC | 0.40 | 0.40 | THIN | 1.1e+3 | 0% |
| XLM->USDC | 1,000 | 3/3 | 1 | XLM → USDC | 127.66 | 127.67 | DEEP | 1.4 | 5% |
| XLM->USDC | 10,000 | 3/3 | 1 | XLM → USDC | 12.77 | 12.77 | DEEP | 0.7 | 5% |
| USDC->XLM | 10 | 3/3 | 1 | USDC → XLM | 3.2e+3 | 3.2e+3 | DEEP | 6.0 | 18% |
| USDC->XLM | 1,000 | 3/3 | 1 | USDC → XLM | 32.03 | 32.06 | DEEP | 7.6 | 18% |
| USDC->XLM | 10,000 | 3/3 | 1 | USDC → XLM | 3.20 | 3.21 | ADEQUATE | 13.9 | 18% |
| USDC->EURC | 10 | 3/3 | 1 | USDC → EURC | 6.4e+3 | 6.4e+3 | DEEP | 2.6 | 0% |
| USDC->EURC | 1,000 | 3/3 | 1 | USDC → EURC | 63.85 | 64.42 | DEEP | 2.5 | 0% |
| USDC->EURC | 10,000 | 3/3 | 1 | USDC → EURC | 6.38 | 6.44 | DEEP | 2.6 | 0% |
| EURC->USDC | 10 | 3/3 | 1 | EURC → USDC | 5.6e+3 | 5.6e+3 | DEEP | 2.6 | 0% |
| EURC->USDC | 1,000 | 3/3 | 1 | EURC → USDC | 55.67 | 56.13 | DEEP | 0.5 | 0% |
| EURC->USDC | 10,000 | 3/3 | 1 | EURC → USDC | 5.57 | 5.61 | DEEP | 0.5 | 0% |
| XLM->EURC | 10 | 3/3 | 2 | XLM → USDC → EURC | 6.4e+3 | 6.4e+3 | DEEP | 10.4 | 0% |
| XLM->EURC | 1,000 | 3/3 | 2 | XLM → USDC → EURC | 63.85 | 64.42 | DEEP | 10.6 | 0% |
| XLM->EURC | 10,000 | 3/3 | 2 | XLM → USDC → EURC | 6.38 | 6.44 | DEEP | 10.6 | 0% |
| EURC->XLM | 10 | 3/3 | 2,3 | EURC → USDC → XLM<br>EURC → USDC → BTC → XLM | 29.17 | 31.75 | DEEP | 9.5 | 80% |
| EURC->XLM | 1,000 | 3/3 | 2 | EURC → USDC → XLM | 32.05 | 32.46 | DEEP | 10.0 | 18% |
| EURC->XLM | 10,000 | 3/3 | 2 | EURC → USDC → XLM | 3.21 | 3.25 | ADEQUATE | 9.9 | 18% |
| AQUA->USDC | 10 | 3/3 | 2 | AQUA → XLM → USDC | 3.7e+3 | 3.7e+3 | DEEP | 8.7 | 1% |
| AQUA->USDC | 1,000 | 3/3 | 2 | AQUA → XLM → USDC | 37.08 | 37.10 | DEEP | 8.9 | 1% |
| AQUA->USDC | 10,000 | 3/3 | 2 | AQUA → XLM → USDC | 3.71 | 3.71 | ADEQUATE | 8.0 | 1% |
| yXLM->USDC | 10 | 3/3 | 3 | yXLM → SGB → AQUA → USDC | 0.27 | 0.27 | THIN | 0.0 | 0% |
| yXLM->USDC | 1,000 | 3/3 | 2 | yXLM → XLM → USDC | 127.65 | 127.70 | DEEP | 9.0 | 5% |
| yXLM->USDC | 10,000 | 3/3 | 2 | yXLM → XLM → USDC | 12.77 | 12.77 | DEEP | 8.5 | 5% |
| VELO->USDC | 10 | 3/3 | 3,2 | VELO → SHX → XLM → USDC<br>VELO → XLM → USDC | 0.59 | 1.40 | THIN | 19.1 | 17% |
| VELO->USDC | 1,000 | 3/3 | 2 | VELO → XLM → USDC | 2.50 | 2.65 | ADEQUATE | 4.3 | 17% |
| VELO->USDC | 10,000 | 3/3 | 2 | VELO → XLM → USDC | 0.25 | 0.27 | THIN | 10.9 | 17% |
| SHX->USDC | 10 | 3/3 | 2 | SHX → XLM → USDC | 376.05 | 376.18 | DEEP | 9.6 | 60% |
| SHX->USDC | 1,000 | 3/3 | 2 | SHX → XLM → USDC | 3.76 | 3.76 | ADEQUATE | 9.1 | 60% |
| SHX->USDC | 10,000 | 3/3 | 2 | SHX → XLM → USDC | 0.38 | 0.38 | THIN | 8.4 | 60% |
| XRP->USDC | 10 | 3/3 | 2,1 | XRP → XLM → USDC<br>XRP → USDC | 30.39 | 815.34 | DEEP | 8.7 | 1% |
| XRP->USDC | 1,000 | 3/3 | 2 | XRP → XLM → USDC | 8.14 | 8.15 | DEEP | 13.6 | 5% |
| XRP->USDC | 10,000 | 3/3 | 2 | XRP → XLM → USDC | 0.81 | 0.82 | THIN | 8.2 | 5% |
| BTC->USDC | 10 | 3/3 | 1 | BTC → USDC | 70.39 | 70.44 | DEEP | 9.0 | 46% |
| BTC->USDC | 1,000 | 3/3 | 3 | BTC → BTCLN → XLM → USDC | 0.60 | 0.62 | THIN | 15.1 | 100% |
| BTC->USDC | 10,000 | 3/3 | 3 | BTC → BTCLN → XLM → USDC | 0.06 | 0.06 | THIN | 8.3 | 100% |
| USDC->PYUSD | 10 | 3/3 | 1 | USDC → PYUSD | 3.6e+3 | 3.6e+3 | DEEP | 0.0 | 0% |
| USDC->PYUSD | 1,000 | 3/3 | 1 | USDC → PYUSD | 36.15 | 36.15 | DEEP | 0.0 | 0% |
| USDC->PYUSD | 10,000 | 3/3 | 1 | USDC → PYUSD | 3.61 | 3.61 | ADEQUATE | 0.0 | 0% |
| USDC->CETES | 10 | 3/3 | 1 | USDC → CETES | 9.7e+3 | 9.7e+3 | DEEP | 2.5 | 0% |
| USDC->CETES | 1,000 | 3/3 | 1 | USDC → CETES | 96.56 | 96.59 | DEEP | 2.5 | 0% |
| USDC->CETES | 10,000 | 3/3 | 1 | USDC → CETES | 9.66 | 9.66 | DEEP | 2.1 | 0% |

## Calibration

### Slippage thresholds

| Verdict | Spec default | Drift seen over ~1.5 min (max / median) | Drift seen over 30–106 min (max / median) | **Pathfy value** |
| --- | ---: | ---: | ---: | ---: |
| `DEEP` (headroom ≥ 5) | 10 bps | 13.6 / 6.8 | 198 / 29 | **25 bps** |
| `ADEQUATE` (1.5 – 5) | 50 bps | 13.9 / 8.5 | 191 / 61 | **50 bps** |
| `THIN` (< 1.5) | 200 bps | 1,120 / 9.7 | 13,560 / 42 | **200 bps, and `AT_RISK`** |

- **DEEP: 10 bps is too tight.** Within 1.5 minutes XLM-legged corridors already drifted up to 13.6 bps, so a 10 bps `sendMax` would fail with `OVER_SENDMAX` on an ordinary price move. 25 bps covers about 2× the worst short-interval drift. Stablecoin↔stablecoin corridors (USDC↔EURC, USDC→PYUSD, USDC→CETES) drifted ≤ 2.6 bps. Phase 6 could give them a tighter bound.
- **ADEQUATE: 50 bps is kept.** It covers the short-interval drift with a wide margin. The 30-minute drift is larger (SHX moved about 190 bps), but a 60-second quote never carries that long.
- **THIN: 200 bps is kept, but it is a fee, not a guarantee.** The extreme drifts in the `THIN` bucket come from Finding 1. A slippage margin alone cannot save those paths, so `THIN` must also raise `AT_RISK`.
- **Headroom thresholds 5.0 / 1.5 are kept.** They separate the data cleanly: every `DEEP` row kept the same path across all rounds at USD 1,000 and above.

### Quote lifetime

60 seconds is kept. Over the ~1.5-minute interval every non-`THIN` corridor stayed within 14 bps, which is inside the calibrated bounds.

## Findings

**1. The cheapest path Horizon returns is often not a safe path.**

- At USD 10, the cheapest XLM→USDC path was XLM → SGB → AQUA → USDC. It was up to 25% cheaper than the direct book (67.4 XLM against about 89.9 XLM), but it sat on a single thin offer: headroom 0.40, with 1,100–3,300 bps of drift between rounds. yXLM→USDC and VELO→USDC show the same pattern.
- A naive integration would pick this path, and the result depends on whether someone else takes that offer first.
- **Pathfy must therefore score every returned record by depth and choose the cheapest path *that clears the depth threshold*, not the raw minimum of `source_amount`.** This now feeds into Phase 2 (`quote/build.ts`).

**2. Path estimates are reliable on deep paths and break down on thin ones.** Walking a path backwards at each hop's best price lands within about 10 bps of Horizon (median). The outliers are exactly the thin, multi-level paths from Finding 1, which is one more reason to treat them as `AT_RISK`.

**3. Pools matter on some corridors and must be measured separately.** Horizon's path records do not say whether a hop used the order book or a pool.

| Corridor | Liquidity on the thinnest hop |
| --- | --- |
| XLM/USDC, USDC/EURC, stablecoins | Almost all order book (0–18% pool) |
| SHX→XLM | 60% pool |
| BTC→USDC, via BTCLN | 100% pool |

A depth check based only on the order book would report zero liquidity for BTC→USDC, even though that path settles.

**4. Where paths stop being safe.** No corridor lost its path entirely, even at USD 10,000. The constraint is depth, not connectivity:

| Corridor | Becomes `THIN` at |
| --- | --- |
| BTC→USDC | USD 1,000 |
| VELO→USDC, SHX→USDC, XRP→USDC | USD 10,000 |

These are the demo's real `AT_RISK` cases.

**5. Stellar finds multi-hop routes on its own.**

- EURC→XLM routes via USDC.
- AQUA, SHX, VELO and XRP all route via XLM.
- BTC routes via BTCLN and XLM, a 3-hop path.

That is up to 3 hops, inside a single operation, with no router contract.
