// Підміна мережі для тестів: синтетичні детерміновані свічки замість бірж.
// Підключається через `node -r tests/stub.js`. Сценарій — у файлі з env STUB_SCENARIO (JSON):
//   nowOffsetDays   — зсув «сьогодні» (імітація наступного дня)
//   binanceFail     — тикери, для яких Binance повертає 451 (перевірка резерву)
//   coinbaseShiftPct — {TICKER: %} — зсув цін Coinbase (перевірка звірки з другою біржею)
//   gap             — {TICKER: N} — прибрати свічку N днів тому (перевірка пропусків)
//   stale           — {TICKER: N} — останні N днів не віддавати (зупинка торгів)
//   zeroVol         — тикери з нульовим обсягом за останні 5 днів
//   coinbaseLag     — тикери, для яких Coinbase не має вчорашньої свічки (звірка має перейти на Kraken)
//   crash           — {fromUtc: мс, pct: −20} — усі свічки з t ≥ fromUtc зсунуті на pct % на всіх біржах (обвал)
const fs = require("fs");
const SC = process.env.STUB_SCENARIO ? JSON.parse(fs.readFileSync(process.env.STUB_SCENARIO, "utf8")) : {};
const DAY = 864e5, HOUR = 3600e3;

// «Зараз» у тестах = фіксована дата (tests/clock.js) + зсув сценарію + реальний час від старту процесу
// (щоб мітки часу всередині одного запуску йшли вперед). Від реальної дати результат не залежить.
const { TEST_NOW } = require("./clock.js");
const RealDate = Date, OFF = (SC.nowOffsetDays || 0) * DAY, T0 = RealDate.now();
const fakeNow = () => TEST_NOW + OFF + (RealDate.now() - T0);
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(fakeNow()); }
  static now() { return fakeNow(); }
};
global.setTimeout = f => f(); // без пауз

const BASE = { BTC: 60000, ETH: 1650, RSR: 0.00123, SOL: 71 };
function seed(str) { let h = 2166136261; for (const ch of str) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0) / 4294967296; }

// Детермінована «історія» з фіксованої точки: свічка дня D однакова в усіх запусках (як на справжній біржі)
const EPOCH = RealDate.UTC(2025, 0, 1);
function candleAt(sym, tStart, stepMs) {
  const rnd = seed(`${sym}|${stepMs}|${tStart}`);
  const k = (tStart - EPOCH) / DAY;
  const base = (BASE[sym] || 10) * (1 + 0.25 * Math.sin(k / 37) + 0.08 * Math.sin(k / 9));
  const o = base * (1 + (rnd() - 0.5) * 0.02), c = base * (1 + (rnd() - 0.5) * 0.02);
  const h = Math.max(o, c) * (1 + rnd() * 0.01), l = Math.min(o, c) * (1 - rnd() * 0.01);
  const m = SC.crash && tStart >= SC.crash.fromUtc ? 1 + SC.crash.pct / 100 : 1;
  return { t: tStart, o: o * m, h: h * m, l: l * m, c: c * m, v: 1000 + rnd() * 500 };
}
function series(sym, stepMs, n, { shift = 0, gapDays = 0, staleDays = 0, zero = false } = {}) {
  const now = Date.now(), cur = Math.floor(now / stepMs) * stepMs - staleDays * DAY;
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const t = cur - i * stepMs;
    if (gapDays && stepMs === DAY && t === Math.floor(now / DAY) * DAY - gapDays * DAY) continue;
    const x = candleAt(sym, t, stepMs);
    if (shift) for (const f of ["o", "h", "l", "c"]) x[f] *= 1 + shift / 100;
    if (zero && t > now - 5 * DAY) x.v = 0;
    out.push(x);
  }
  return out;
}
const opts = sym => ({ gapDays: SC.gap?.[sym] || 0, staleDays: SC.stale?.[sym] || 0, zero: (SC.zeroVol || []).includes(sym) });
const resp = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

global.fetch = async (url, init = {}) => {
  const u = new URL(url);
  if (u.host === "data-api.binance.vision") {
    const sym = u.searchParams.get("symbol").replace(/USDT$/, ""), iv = u.searchParams.get("interval");
    if ((SC.binanceFail || []).includes(sym)) return resp({ msg: "restricted" }, 451);
    const step = { "1d": DAY, "4h": 4 * HOUR, "1h": HOUR }[iv], lim = Math.min(+u.searchParams.get("limit") || 500, 1000);
    return resp(series(sym, step, step === DAY ? Math.min(lim, 400) : lim, opts(sym)).map(x => [x.t, x.o, x.h, x.l, x.c, x.v, x.t + step - 1, x.v * x.c]));
  }
  if (u.host === "api.kraken.com") {
    const pair = u.searchParams.get("pair"), sym = pair.replace(/USD$/, "").replace(/^XBT$/, "BTC");
    const step = +u.searchParams.get("interval") * 60e3;
    const k = series(sym, step, 720, opts(sym)).map(x => [x.t / 1000, x.o, x.h, x.l, x.c, x.c, x.v, 10]);
    return resp({ error: [], result: { [pair]: k, last: 0 } });
  }
  if (u.host === "api.exchange.coinbase.com") {
    const sym = u.pathname.split("/")[2].replace(/-USD$/, "");
    let cb = series(sym, DAY, 300, { ...opts(sym), shift: SC.coinbaseShiftPct?.[sym] || 0 });
    if ((SC.coinbaseLag || []).includes(sym)) cb = cb.slice(0, -2); // Coinbase відстає: немає вчорашньої й сьогоднішньої свічки
    return resp(cb.reverse().map(x => [x.t / 1000, x.l, x.h, x.o, x.c, x.v]));
  }
  if (u.host === "fapi.binance.com") return resp({ msg: "Service unavailable from a restricted location" }, 451);
  if (u.host === "api.hyperliquid.xyz") {
    const names = ["BTC", "ETH", "SOL"]; // RSR на Hyperliquid немає — перевірка поля missing
    const day = Math.floor(Date.now() / DAY);
    return resp([{ universe: names.map(n => ({ name: n })) }, names.map((n, i) => ({ funding: "0.0000125", openInterest: String(1000 * (i + 1) * (1 + 0.01 * (day % 7))), markPx: String(BASE[n]) }))]);
  }
  if (u.host === "api.alternative.me") return resp({ data: Array.from({ length: 8 }, (_, i) => ({ value: String(11 + i), value_classification: "Extreme Fear", timestamp: String(Math.floor((Date.now() - i * DAY) / 1000)) })) });
  return resp({ error: `stub: немає відповіді для ${u.host}` }, 404);
};
