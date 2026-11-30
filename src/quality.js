// Перевірки якості даних до розрахунку сигналів (чисті функції — покриті tests/run.js).
// Мета: не рахувати сигнали на застарілих, діравих або хибних свічках і не видавати їх за правду.
const DAY = 864e5;
const dayOf = t => new Date(t).toISOString().slice(0, 10);

// d — денні свічки {t,o,h,l,c,v}; останній елемент — поточна (неповна) свічка.
// Повертає { errors: [...], warnings: [...] }. errors → сигнали для монети в цьому запуску не рахуються.
function checkDaily(d, nowMs = Date.now()) {
  const errors = [], warnings = [];
  const N = d.c.length - 1, iC = N - 1;
  if (N < 210) errors.push(`мало свічок (${d.c.length})`);
  // 1) свіжість: поточна (неповна) свічка — сьогоднішня за UTC; разом із перевіркою пропусків це означає,
  //    що остання закрита — вчорашня. Інакше біржа віддає застарілі дані (зупинка торгів, делістинг).
  const today = dayOf(nowMs);
  if (dayOf(d.t[N]) !== today) errors.push(`дані застаріли: остання свічка ${dayOf(d.t[N])}, очікувалась ${today} (UTC)`);
  // 2) пропуски днів за останні 60 закритих свічок
  const gaps = [];
  for (let i = Math.max(1, N - 60); i <= N; i++) { const dt = d.t[i] - d.t[i - 1]; if (dt !== DAY) gaps.push(`${dayOf(d.t[i - 1])}→${dayOf(d.t[i])}`); }
  if (gaps.length) errors.push(`пропуски свічок: ${gaps.slice(0, 3).join(", ")}${gaps.length > 3 ? ` (+${gaps.length - 3})` : ""}`);
  // 3) некоректні ціни / нульовий обсяг за останні 30 закритих свічок
  let badPx = 0, zeroV = 0;
  for (let i = Math.max(0, iC - 29); i <= iC; i++) {
    const ok = [d.o[i], d.h[i], d.l[i], d.c[i]].every(x => isFinite(x) && x > 0) && d.h[i] >= d.l[i];
    if (!ok) badPx++;
    if (!(d.v[i] > 0)) zeroV++;
  }
  if (badPx) errors.push(`некоректні ціни у ${badPx} з 30 останніх свічок`);
  if (zeroV) errors.push(`нульовий обсяг у ${zeroV} з 30 останніх свічок (торги зупинено?)`);
  // 4) аномальний стрибок останньої закритої свічки (> 50 % за день) — потребує підтвердження іншою біржею
  const jump = d.c[iC] / d.c[iC - 1] - 1;
  if (isFinite(jump) && Math.abs(jump) > 0.5) warnings.push(`аномальна зміна за день ${(jump * 100).toFixed(1)} % — перевірити іншою біржею`);
  return { errors, warnings, jump };
}

// Звірка закриття останньої закритої свічки з другою біржею.
// primary/second — свічки {t,c}; date — 'YYYY-MM-DD'. Повертає {status, diff_pct, ...}.
// > LIMIT % → error (сигнали не рахуються). Пара Binance — USDT, інші — USD: різниця включає курс USDT.
const LIMIT = 2;
function crossCheck(primaryClose, date, second, srcName) {
  if (!second) return { status: "недоступно", note: "друга біржа не має цієї пари" };
  const j = second.t.findIndex(t => dayOf(t) === date);
  if (j < 0) return { status: "недоступно", source: srcName, note: `у ${srcName} немає свічки ${date}` };
  const diff = (primaryClose / second.c[j] - 1) * 100;
  return { status: Math.abs(diff) > LIMIT ? "розбіжність" : "ок", source: srcName, close: +(+second.c[j]).toPrecision(6), diff_pct: +diff.toFixed(2), limit_pct: LIMIT };
}

// Годинні свічки → рух за останні 24 год (точніше за sparkline CoinGecko з кроком ~3,5 год).
// h — {t,h,l,c}, останній елемент може бути поточною годиною.
function intraday(h) {
  const n = h.c.length;
  if (n < 49) return null;
  const from = n - 24;
  let hi = -Infinity, lo = Infinity, hiT = null, loT = null, up = -Infinity, dn = Infinity, upT = null, dnT = null;
  for (let i = from; i < n; i++) {
    if (h.h[i] > hi) { hi = h.h[i]; hiT = h.t[i]; }
    if (h.l[i] < lo) { lo = h.l[i]; loT = h.t[i]; }
    const base = h.c[i - 24];
    const u = h.h[i] / base - 1, w = h.l[i] / base - 1;
    if (u > up) { up = u; upT = h.t[i]; }
    if (w < dn) { dn = w; dnT = h.t[i]; }
  }
  const iso = t => new Date(t).toISOString().slice(0, 16) + "Z";
  const p = x => +(+x).toPrecision(6), pc = x => +(x * 100).toFixed(2);
  return {
    window: `${iso(h.t[from])} – ${iso(h.t[n - 1] + 3600e3)}`,
    high: p(hi), high_utc: iso(hiT), low: p(lo), low_utc: iso(loT), range_pct: pc(hi / lo - 1),
    max_up_24h_pct: pc(up), max_up_utc: iso(upT), max_down_24h_pct: pc(dn), max_down_utc: iso(dnT),
    note: "максимальна зміна проти ціни за 24 год до кожної години (за годинними high/low)",
  };
}

module.exports = { checkDaily, crossCheck, intraday, dayOf, LIMIT };
