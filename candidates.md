# Candidate strategies — dev replay comparison

Task: `u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123` (pumpfun-replay,
ranked by net PnL, top 10 paid only if net PnL > 0, guardrails: round trip of
at least 0.01 SOL on at least 20 coins, max drawdown at most 50%).
At scan time: 73 submissions, 10 paid places (13.7% of the field then, but the
field grows until the deadline and most pump entries historically finish with
negative PnL, so the binding bar is finishing above 0, not the raw share).

Past winners: blind rounds are sealed; no prior winning entries could be
inspected. The only anchors are the calibration history (earlier pump entries
with untuned momentum finished at negative PnL, ranks 1052/3221 and 780/3582)
and the kit's own dev window.

Method: every candidate below was run through the kit's official local grader
(`grade-local --driver process`) on the published dev window (24 h of chain
data, 128,058 events, 1,222 coins; the scored final window is a fresh 6 h).
Offline feature analysis of the same window showed forward returns mean-revert
hard after 2-minute momentum (mom +15–30% → mean −7.1% over the next 10 min),
while flat price + buy-dominated flow in mature coins was the least-bad bucket.

## Headline candidates (dev net PnL, SOL)

| candidate | idea | net PnL | round trips | coins | win rate | max DD | guardrails |
|---|---|---:|---:|---:|---:|---:|---|
| A conservative momentum | real ≥5, mom +4–35%, flow ≥0.68, TP22/SL10 | −0.689 | 70 | 57 | 25.7% | 6.9% | pass |
| B balanced momentum | real ≥2.5, mom +3–50%, flow ≥0.62, TP30/SL13 | −0.416 | 106 | 87 | 28.3% | 5.5% | pass |
| C aggressive momentum | real ≥0.8, mom +5–80%, flow ≥0.60, TP45/SL16 | −1.140 | 128 | 103 | 24.2% | 12.9% | pass |
| F strict momentum | real ≥15, flow ≥0.75, vol ≥3, TP25/SL8 | −0.357 | 39 | 28 | 17.9% | 4.4% | pass |
| G near-completion | real ≥40, flow ≥0.55, TP35/SL10 | −0.798 | 41 | 32 | 14.6% | 8.0% | pass |
| L quiet, wide | real 6–45, age ≥20m, dd −40…−3%, flow ≥0.65, TP12/SL8 | −0.159 | 45 | 29 | 22.2% | 1.9% | pass |
| **N quiet accumulation (chosen)** | real 8–40, age ≥30m, dd −35…−5%, mom −5…+6%, flow ≥0.70, TP12/SL8, 15m stop | **+0.002** | 33 | 25 | 24.2% | 0.5% | pass |
| Q quiet, wider exits | N with TP10/SL10, 30m stop | −0.003 | 33 | 25 | 27.3% | 0.5% | pass |
| T quiet, tighter band | N with dd −30…−8%, mom −4…+4% | −0.032 | 29 | 23 | 27.6% | 0.8% | pass |

Pairwise: N beats B by 0.42 SOL and A by 0.69 SOL on dev; N vs Q is a coin
flip (−0.003 vs +0.002, same trades, different exits), so the offline exit
simulation (TP12/SL8/15m had the best mean, +1.7%/trade on H-like entries)
broke the tie toward N rather than chasing the dev maximum. Widening N (L, M,
U-reentry) consistently lost more, so selectivity was kept. Filler trades for
the 20-coin guardrail were cut to 0.015–0.03 SOL stakes, which alone moved
the quiet strategy from −0.046 to +0.002 SOL.

## Honest limits

- Dev net PnL is essentially zero (+0.002 SOL on 10 SOL) and concentrated:
  without its 3 best coins it is −0.088 SOL. This is a capital-preservation
  entry, not a proven edge; the final 6 h window is unseen data.
- Simulated-judge score, discounted for field growth and the calibration
  history (untuned pump entries finished deep negative): **4/10**. The score
  reflects "plausibly finishes near or above 0 while most of the field loses",
  not a strong positive expectancy.
- Expected final rank: wide interval, roughly top 5–15% of the eventual field
  if PnL lands near 0 or above; a paid top-10 place needs net PnL > 0 and a
  small final field, which cannot be promised. If the final window is
  strongly trending, momentum entries will beat this bot.
