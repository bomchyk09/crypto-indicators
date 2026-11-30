#!/usr/bin/env python3
"""Еталонні значення індикаторів для tests/run.js (розділ «Еталони»).

Незалежна від docs/js/engine.js реалізація за класичними формулами (Вайлдер, Боллінджер,
Лейн, Ламберт, Чайкін, Кельтнер/StockCharts, TradingView для Supertrend і Ішимоку — зсув хмари 25).
Свічки — детермінований випадковий блукач (numpy, seed 20261130), 400 днів.
Запуск: python3 tests/make_reference.py  → tests/fixtures/reference.json
Перегенеровувати лише свідомо: еталон — це те, з чим звіряється рушій, а не його копія.
"""
import json, math, os
import numpy as np
import pandas as pd

N = 400
rng = np.random.default_rng(20261130)
ret = rng.normal(0.0005, 0.03, N)
c = 100 * np.exp(np.cumsum(ret))
o = np.r_[c[0] * 0.995, c[:-1]] * (1 + rng.normal(0, 0.003, N))
h = np.maximum(o, c) * (1 + np.abs(rng.normal(0, 0.012, N)))
l = np.minimum(o, c) * (1 - np.abs(rng.normal(0, 0.012, N)))
v = 1e6 * np.exp(rng.normal(0, 0.4, N))
r6 = lambda a: [float(f"{x:.6g}") for x in a]
o, h, l, c, v = (np.array(r6(a)) for a in (o, h, l, c, v))
C, H, L, V = (pd.Series(a) for a in (c, h, l, v))


def wilder(s, n):
    """RMA Вайлдера: перше значення — середнє перших n непорожніх, далі (prev*(n-1)+x)/n."""
    out = np.full(len(s), np.nan); vals = s.to_numpy(); start = None
    for i, x in enumerate(vals):
        if np.isnan(x):
            continue
        if start is None:
            start = i
        if i - start + 1 == n:
            out[i] = np.mean(vals[start:i + 1])
        elif i - start + 1 > n:
            out[i] = (out[i - 1] * (n - 1) + x) / n
    return pd.Series(out)


ema = lambda s, n: s.ewm(span=n, adjust=False).mean()
sma = lambda s, n: s.rolling(n).mean()
pstd = lambda s, n: s.rolling(n).std(ddof=0)
R = {}
for n in (7, 30, 50, 200):
    R[f"sma{n}"] = sma(C, n)
R["ema21"], R["ema50"] = ema(C, 21), ema(C, 50)
R["macd"] = ema(C, 12) - ema(C, 26)
R["macdSig"] = ema(R["macd"], 9)
R["macdHist"] = R["macd"] - R["macdSig"]
d = C.diff()
for n, k in ((14, "rsi"), (7, "rsi7")):
    g, ls = wilder(d.clip(lower=0), n), wilder((-d).clip(lower=0), n)
    R[k] = 100 - 100 / (1 + g / ls)
H14, L14 = H.rolling(14).max(), L.rolling(14).min()
R["stochK"] = sma(100 * (C - L14) / (H14 - L14), 3)
R["stochD"] = sma(R["stochK"], 3)
R["willR"] = -100 * (H14 - C) / (H14 - L14)
TP = (H + L + C) / 3
mad = TP.rolling(20).apply(lambda w: np.mean(np.abs(w - w.mean())), raw=True)
R["cci"] = (TP - sma(TP, 20)) / (0.015 * mad)
mid, sd = sma(C, 20), pstd(C, 20)
R["bbUp"], R["bbLo"] = mid + 2 * sd, mid - 2 * sd
R["bbPctB"] = (C - R["bbLo"]) / (R["bbUp"] - R["bbLo"])
R["bbWidth"] = 4 * sd / mid * 100
R["z20"] = (C - mid) / sd
pc = C.shift(1)
TR = pd.concat([H - L, (H - pc).abs(), (L - pc).abs()], axis=1).max(axis=1)  # перший бар: H−L
R["atr"] = wilder(TR, 14)
R["kcUp"] = ema(C, 20) + 2 * wilder(TR, 10)
R["kcLo"] = ema(C, 20) - 2 * wilder(TR, 10)
up, dn = H.diff(), -L.diff()
pdm = pd.Series(np.where((up > dn) & (up > 0), up, 0.0)); pdm[0] = np.nan
ndm = pd.Series(np.where((dn > up) & (dn > 0), dn, 0.0)); ndm[0] = np.nan
TR1 = TR.copy(); TR1[0] = np.nan
atr_dm = wilder(TR1, 14)
R["diP"], R["diN"] = 100 * wilder(pdm, 14) / atr_dm, 100 * wilder(ndm, 14) / atr_dm
R["adx"] = wilder(100 * (R["diP"] - R["diN"]).abs() / (R["diP"] + R["diN"]), 14)
dc = lambda n: (H.rolling(n).max() + L.rolling(n).min()) / 2
R["tenkan"], R["kijun"] = dc(9), dc(26)
R["spanA"] = ((R["tenkan"] + R["kijun"]) / 2).shift(25)  # хмара під поточним баром: offset = displacement − 1 = 25 (вбудований Ішимоку TradingView)
R["spanB"] = dc(52).shift(25)
R["obv"] = (np.sign(C.diff()).fillna(0) * V).cumsum()
mfv = ((C - L) - (H - C)) / (H - L) * V
R["cmf"] = mfv.rolling(20).sum() / V.rolling(20).sum()
R["force"] = ema((C.diff() * V).iloc[1:], 13).reindex(range(N))
RMF = TP * V; dtp = TP.diff()
pos, neg = RMF.where(dtp > 0, 0.0).rolling(14).sum(), RMF.where(dtp < 0, 0.0).rolling(14).sum()
R["mfi"] = 100 - 100 / (1 + pos / neg)
R["vwap20"] = (TP * V).rolling(20).sum() / V.rolling(20).sum()
R["volRatio"] = V / sma(V, 20)
R["donHi"], R["donLo"] = H.rolling(20).max(), L.rolling(20).min()
R["roc"] = (C / C.shift(14) - 1) * 100
R["mayer"] = C / R["sma200"]
R["rvol"] = pstd(np.log(C / C.shift(1)), 30) * math.sqrt(365) * 100

# Parabolic SAR (Вайлдер 0,02/0,2), старт — висхідний тренд з SAR = low[0], EP = high[0]
sar = [l[0]]; bull, af, ep, ps = True, 0.02, h[0], l[0]
for i in range(1, N):
    s = ps + af * (ep - ps)
    if bull:
        s = min(s, l[i - 1], l[i - 2] if i > 1 else l[i - 1])
        if l[i] < s:
            bull, s, ep, af = False, ep, l[i], 0.02
        elif h[i] > ep:
            ep, af = h[i], min(af + 0.02, 0.2)
    else:
        s = max(s, h[i - 1], h[i - 2] if i > 1 else h[i - 1])
        if h[i] > s:
            bull, s, ep, af = True, ep, h[i], 0.02
        elif l[i] < ep:
            ep, af = l[i], min(af + 0.02, 0.2)
    sar.append(s); ps = s
R["psar"] = pd.Series(sar)

# Supertrend 10/3 (алгоритм TradingView): лінія = нижня смуга при висхідному, верхня — при низхідному
atr10 = wilder(TR, 10).to_numpy(); fu = [np.nan] * N; fl = [np.nan] * N; dr = [1] * N; st = [np.nan] * N
for i in range(N):
    if np.isnan(atr10[i]):
        continue
    m = (h[i] + l[i]) / 2; bu, bl = m + 3 * atr10[i], m - 3 * atr10[i]
    pu = bu if np.isnan(fu[i - 1]) else fu[i - 1]; pl = bl if np.isnan(fl[i - 1]) else fl[i - 1]
    fu[i] = bu if (bu < pu or c[i - 1] > pu) else pu
    fl[i] = bl if (bl > pl or c[i - 1] < pl) else pl
    dd = dr[i - 1]
    if dd == 1 and c[i] < fl[i]:
        dd = -1
    elif dd == -1 and c[i] > fu[i]:
        dd = 1
    dr[i] = dd; st[i] = fl[i] if dd == 1 else fu[i]
R["supertrend"], R["stDir"] = pd.Series(st), pd.Series(dr, dtype=float)

IDX = [N - 1, N - 2, 300, 250]
P = (h[N - 2] + l[N - 2] + c[N - 2]) / 3
hi, lo = h[N - 90:].max(), l[N - 90:].min()
out = {
    "about": "Еталон: tests/make_reference.py (незалежна реалізація на Python/pandas). Порівняння — відносна похибка ≤ 1e-6.",
    "candles": {"o": o.tolist(), "h": h.tolist(), "l": l.tolist(), "c": c.tolist(), "v": v.tolist()},
    "idx": IDX,
    "series": {k: [None if pd.isna(s.iloc[i]) else float(s.iloc[i]) for i in IDX] for k, s in R.items()},
    "scalars": {"pivot": {"P": P, "R1": 2 * P - l[N - 2], "S1": 2 * P - h[N - 2], "R2": P + h[N - 2] - l[N - 2], "S2": P - (h[N - 2] - l[N - 2])},
                "fib": {"hi": float(hi), "lo": float(lo), "f382": hi - (hi - lo) * .382, "f5": hi - (hi - lo) * .5, "f618": hi - (hi - lo) * .618}},
}
os.makedirs(os.path.join(os.path.dirname(__file__), "fixtures"), exist_ok=True)
with open(os.path.join(os.path.dirname(__file__), "fixtures", "reference.json"), "w") as f:
    json.dump(out, f)
print("ok:", len(R), "серій ×", len(IDX), "точок")
