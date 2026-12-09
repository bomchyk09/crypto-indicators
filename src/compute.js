// Отримує денні свічки, рахує індикатори (engine.js), визначає переходи станів (сигнали),
// пише data/latest.json, data/series_<SYM>.json (для графіків), data/state.json, data/journal.csv,
// data/levels.json, data/hourly.json, data/deriv_history.json. Перед сигналами — перевірка якості даних (quality.js).
// Лише публічні ринкові дані, без ключів і без торгівлі.
const fs = require("fs");
const path = require("path");
const IND = require("./engine.js");
const { analyze } = require("./ta.js");
const Q = require("./quality.js");
const { derivatives } = require("./derivs.js");

const ROOT = path.join(__dirname, "..");
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const DATA = path.join(ROOT, "data");
fs.mkdirSync(DATA, { recursive: true });

async function getJSON(url) {
  const r = await fetch(url, { headers: { "User-Agent": "crypto-indicators-bot" } });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}

// Джерело 1: Binance (публічний ендпоінт лише для ринкових даних). Може повертати 451 із серверів у США.
async function fromBinance(a) {
  const k = await getJSON(`https://data-api.binance.vision/api/v3/klines?symbol=${a.binance}&interval=1d&limit=400`);
  if (!Array.isArray(k)) throw new Error("неочікувана відповідь");
  return { src: `Binance ${a.binance}`, t: k.map(x => x[0]), o: k.map(x => +x[1]), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]), v: k.map(x => +x[7]) };
}
// Джерело 2: Kraken (США дозволені). До 720 денних свічок: [time, o, h, l, c, vwap, volume, count].
async function fromKraken(a) {
  const j = await getJSON(`https://api.kraken.com/0/public/OHLC?pair=${a.kraken}&interval=1440`);
  if (j.error && j.error.length) throw new Error("Kraken: " + j.error.join(","));
  const key = Object.keys(j.result).find(k => k !== "last");
  const k = j.result[key].slice(-400);
  return { src: `Kraken ${a.kraken}`, t: k.map(x => x[0] * 1000), o: k.map(x => +x[1]), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]), v: k.map(x => +x[6] * +x[5]) };
}

// Джерело 3: Coinbase Exchange (США). До 300 денних свічок: [time, low, high, open, close, volume], нові першими.
async function fromCoinbase(a) {
  const k = (await getJSON(`https://api.exchange.coinbase.com/products/${a.coinbase}/candles?granularity=86400`)).slice().reverse();
  return { src: `Coinbase ${a.coinbase}`, t: k.map(x => x[0] * 1000), o: k.map(x => +x[3]), h: k.map(x => +x[2]), l: k.map(x => +x[1]), c: k.map(x => +x[4]), v: k.map(x => +x[5] * +x[4]) };
}

// Звірка закриття з іншими біржами: перша, що має свічку цієї дати (Coinbase → Kraken → Binance, крім основної).
async function crossCheckAll(a, primaryName, close, date) {
  let last = { status: "недоступно", note: "друга біржа не має цієї пари" };
  for (const f of [fromCoinbase, fromKraken, fromBinance]) {
    const name = f.name.replace("from", "");
    if (name === primaryName) continue;
    let d = null; try { d = await f(a); } catch { continue; }
    const cc = Q.crossCheck(close, date, d, name);
    if (cc.status !== "недоступно") return cc;
    last = cc;
  }
  return last;
}

// Годинні свічки (останні 72 год) для точного внутрішньодобового руху: Binance → Kraken.
async function hourly(a) {
  try {
    const k = await getJSON(`https://data-api.binance.vision/api/v3/klines?symbol=${a.binance}&interval=1h&limit=72`);
    return { src: "Binance", t: k.map(x => x[0]), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]) };
  } catch {
    const j = await getJSON(`https://api.kraken.com/0/public/OHLC?pair=${a.kraken}&interval=60`);
    if (j.error && j.error.length) throw new Error("Kraken: " + j.error.join(","));
    const k = j.result[Object.keys(j.result).find(x => x !== "last")].slice(-72);
    return { src: "Kraken", t: k.map(x => x[0] * 1000), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]) };
  }
}

// Тикер → пари на біржах (BTC на Kraken — XBT).
const pairs = s => ({ symbol: s, binance: `${s}USDT`, kraken: `${s === "BTC" ? "XBT" : s}USD`, coinbase: `${s}-USD` });

async function candles(a) {
  const errs = [];
  for (const f of [fromBinance, fromKraken, fromCoinbase]) {
    try { const d = await f(a); if (d.c.length >= 210) return d; errs.push(`${f.name}: мало свічок (${d.c.length})`); }
    catch (e) { errs.push(`${f.name}: ${e.message}`); }
  }
  throw new Error(errs.join(" | "));
}

const r = (x, n = 2) => (x == null || !isFinite(x) ? null : +(+x).toFixed(n));
// Ціна (і всі величини в одиницях ціни: SMA, EMA, BB, ATR, MACD, рівні) — 6 значущих цифр.
// r(x, 2/4) обрізав дешеві монети (RSR 0.001231 → 0.0012, SMA50 → 0) — хибні пробої й нулі.
const px = x => (x == null || !isFinite(x) ? null : +(+x).toPrecision(6));

// Стани, переходи між якими — сигнали (логіка «перехід, а не перебування», як у 26).
function states(R, d, i) {
  const c = d.c[i];
  const pctl = (arr, i, win) => { const w = arr.slice(i - win + 1, i + 1).filter(isFinite); return w.filter(x => x <= arr[i]).length / w.length * 100; };
  return {
    rsi_zone: R.rsi[i] < 30 ? "перепроданість" : R.rsi[i] > 70 ? "перекупленість" : "норма",
    macd_hist: R.macdHist[i] >= 0 ? "+" : "−",
    price_vs_sma200: c >= R.sma200[i] ? "вище" : "нижче",
    sma50_vs_sma200: R.sma50[i] >= R.sma200[i] ? "золотий хрест" : "хрест смерті",
    mayer_zone: R.mayer[i] < 0.8 ? "< 0,8" : R.mayer[i] > 2.4 ? "> 2,4" : "0,8–2,4",
    supertrend: R.stDir[i] > 0 ? "лонг" : "шорт",
    adx_regime: R.adx[i] > 25 ? "тренд" : R.adx[i] < 20 ? "флет" : "перехідний",
    donchian: c >= R.donHi[i - 1] ? "пробій вгору" : c <= R.donLo[i - 1] ? "пробій вниз" : "в каналі",
    bb_squeeze: pctl(R.bbWidth, i, 90) <= 10 ? "стиснення" : "ні",
    ttm_squeeze: R.squeeze[i] ? "так" : "ні",
    cmf: R.cmf[i] > 0.05 ? "приплив" : R.cmf[i] < -0.05 ? "відплив" : "нейтрально",
    tsmom: R.tsmom[i] === 3 ? "+3" : R.tsmom[i] === -3 ? "−3" : "змішаний",
    composite: R.compState[i],
    ichimoku: c > Math.max(R.spanA[i], R.spanB[i]) ? "над хмарою" : c < Math.min(R.spanA[i], R.spanB[i]) ? "під хмарою" : "у хмарі",
  };
}

function values(R, d, i) {
  return {
    close: px(d.c[i]), sma7: px(R.sma7[i]), sma30: px(R.sma30[i]), sma50: px(R.sma50[i]), sma200: px(R.sma200[i]), ema21: px(R.ema21[i]), ema50: px(R.ema50[i]),
    mayer: r(R.mayer[i], 3), macd: px(R.macd[i]), macd_signal: px(R.macdSig[i]), macd_hist: px(R.macdHist[i]),
    rsi14: r(R.rsi[i], 1), rsi7: r(R.rsi7[i], 1), stoch_rsi: r(R.stochRsiK[i], 1), stoch_k: r(R.stochK[i], 1), stoch_d: r(R.stochD[i], 1), williams_r: r(R.willR[i], 1), cci: r(R.cci[i], 0), roc14: r(R.roc[i], 2),
    bb_low: px(R.bbLo[i]), bb_up: px(R.bbUp[i]), bb_pctb: r(R.bbPctB[i], 2), bb_width: r(R.bbWidth[i], 2), kc_low: px(R.kcLo[i]), kc_up: px(R.kcUp[i]),
    atr14: px(R.atr[i]), atr_pct: r(R.atrPct[i], 2), rvol30: r(R.rvol[i], 1),
    adx: r(R.adx[i], 1), di_plus: r(R.diP[i], 1), di_minus: r(R.diN[i], 1), psar: px(R.psar[i]), supertrend: px(R.supertrend[i]), donchian_low: px(R.donLo[i]), donchian_high: px(R.donHi[i]),
    tenkan: px(R.tenkan[i]), kijun: px(R.kijun[i]), span_a: px(R.spanA[i]), span_b: px(R.spanB[i]),
    composite_score: R.comp[i], tsmom: R.tsmom[i], z20: r(R.z20[i], 2), hurst128: r(R.hurst[i], 3),
    obv_change_20d: r(R.obv[i] - R.obv[i - 20], 0), cmf20: r(R.cmf[i], 3), mfi14: r(R.mfi[i], 1), vwap20: px(R.vwap20[i]), vol_ratio20: r(R.volRatio[i], 2),
  };
}

const ICHI_RULE = 25; // версія правила хмари Ішимоку в state.json (_ichi); див. engine.js

(async () => {
  const statePath = path.join(DATA, "state.json");
  const prev = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
  const out = { generated_utc: new Date().toISOString(), note: "Остання (поточна) денна свічка ще формується; сигнали рахуються по закритих свічках.", assets: {}, signals: [], errors: [], warnings: [] };
  const hourlyAll = {};
  const next = {};
  // Рівні ТА попереднього запуску — для сигналу «пробій найближчого рівня» (26: «Технічний аналіз монет»)
  const lvPath = path.join(DATA, "levels.json");
  const prevLv = fs.existsSync(lvPath) ? JSON.parse(fs.readFileSync(lvPath, "utf8")) : {};
  const nextLv = {};
  // Надійність сигналів із бектесту (якщо workflow підклав data/bt.json)
  let BT = null;
  try {
    const rep = JSON.parse(fs.readFileSync(path.join(DATA, "bt.json"), "utf8"));
    BT = Object.fromEntries(rep.verdicts.map(v => [v.key, `${v.verdict}${v.last365_same_side === "ні" ? ", за останній рік не підтвердилось" : v.last365_same_side === "так" ? ", останній рік — так само" : ""}`]));
  } catch { BT = null; }
  const journal = [];
  const closes = {}; // для табло ефективності: закриті свічки кожної монети
  for (const a of CFG.assets.map(x => (typeof x === "string" ? pairs(x) : x))) {
    try {
      const d = await candles(a);
      const R = IND.all(d);
      const N = d.c.length - 1, iClosed = N - 1; // N — поточна свічка, iClosed — остання закрита
      const cdate = new Date(d.t[iClosed]).toISOString().slice(0, 10);
      const srcName = d.src.split(" ")[0];
      // ЯКІСТЬ ДАНИХ (до сигналів): свіжість, пропуски, нулі, стрибки + звірка закриття з другою біржею
      const q = Q.checkDaily(d, Date.parse(out.generated_utc));
      const cc = await crossCheckAll(a, srcName, d.c[iClosed], cdate);
      const was = prev[a.symbol];
      const srcChanged = !!(was && was._src && was._src !== srcName);
      const problems = [...q.errors, ...(cc.status === "розбіжність" ? [`закриття ${cdate} відрізняється від ${cc.source} на ${cc.diff_pct} % (межа ${cc.limit_pct} %)`] : [])];
      const quality = { ok: !problems.length, errors: problems, warnings: [...q.warnings, ...(cc.status === "недоступно" ? [`звірка: ${cc.note}`] : [])], cross_check: cc, source_changed: srcChanged ? `${was._src} → ${srcName}` : null };
      for (const w of quality.warnings) out.warnings.push(`${a.symbol}: ${w}`);
      const st = states(R, d, iClosed);
      closes[a.symbol] = { t: d.t.slice(0, N), c: d.c.slice(0, N) };
      const emit = quality.ok && !srcChanged; // сигнали лише на перевірених даних і без зміни біржі
      if (!quality.ok) {
        out.errors.push(`${a.symbol}: дані не пройшли перевірку — ${problems.join("; ")} (сигнали не рахувались, стан не змінено)`);
        next[a.symbol] = was || { ...st, _src: srcName };
      } else next[a.symbol] = { ...st, _src: srcName, _ichi: ICHI_RULE };
      if (srcChanged && quality.ok) {
        // Інша біржа = інші ціна й обсяг: переходи станів у цьому запуску можуть бути наслідком зміни джерела
        out.warnings.push(`${a.symbol}: джерело змінилось ${was._src} → ${srcName} — переходи станів у цьому запуску не записано, базу оновлено`);
        journal.push([out.generated_utc, a.symbol, "source", was._src, srcName, px(d.c[iClosed]), cdate, srcName].join(";"));
      }
      // Зміна правила хмари (зсув 26 → 25, 30.11.2026): стан ichimoku, збережений за старим правилом, не порівнюється —
      // інакше в журнал потрапив би «перехід», спричинений не ринком, а зміною формули. Базу оновлено, далі — як звичайно.
      const ichiOld = !!(was && was._ichi !== ICHI_RULE);
      if (emit && was && ichiOld && was.ichimoku !== undefined && was.ichimoku !== st.ichimoku)
        out.warnings.push(`${a.symbol}: ichimoku ${was.ichimoku} → ${st.ichimoku} — через зміну правила хмари (зсув 25), не сигнал; базу оновлено`);
      if (emit && was) for (const k of Object.keys(st)) if (was[k] !== undefined && was[k] !== st[k] && !(k === "ichimoku" && ichiOld)) {
        const s = { asset: a.symbol, type: k, from: was[k], to: st[k], close: px(d.c[iClosed]), candle_utc: cdate, source: srcName };
        out.signals.push(s);
        journal.push([out.generated_utc, a.symbol, k, was[k], st[k], s.close, s.candle_utc, srcName].join(";"));
      }
      let intra = null;
      try { const h = await hourly(a); intra = Q.intraday(h); if (intra) intra.source = h.src; hourlyAll[a.symbol] = h; }
      catch (e) { out.warnings.push(`${a.symbol}: годинні свічки недоступні — ${e.message}`); }
      out.assets[a.symbol] = {
        source: d.src, quality, intraday: intra, candles: d.c.length, last_closed_utc: cdate,
        live: values(R, d, N), closed: values(R, d, iClosed), states: st, ta: analyze(a.symbol, R, d, N, BT),
        levels: { fib90: Object.fromEntries(Object.entries(R.fib).map(([k, v]) => [k, px(v)])), pivot: Object.fromEntries(Object.entries(R.pivot).map(([k, v]) => [k, px(v)])), poc90: px(R.vp.poc), rsi_divergence: R.div },
      };
      // ПРОБІЙ РІВНЯ ТА: щойно закрилась нова денна свічка — порівнюємо її закриття з найближчими
      // підтримкою/опором, збереженими попереднім запуском (до закриття). Один рядок у journal.csv.
      {
        const T = out.assets[a.symbol].ta, cd = out.assets[a.symbol].last_closed_utc, c = d.c[iClosed];
        const pl = prevLv[a.symbol];
        if (!quality.ok) { if (pl) nextLv[a.symbol] = pl; } // рівні — лише з перевірених даних; інакше лишаємо попередні
        else {
        // Пропущені дні: між попередньою обробленою свічкою і цією > 1 дня → переходи станів і пробої проміжних
        // свічок злипаються з цією (рахуються лише проти стану до пропуску). Не мовчати — попередження.
        if (pl && pl.closed_utc && (Date.parse(cd) - Date.parse(pl.closed_utc)) / 864e5 > 1)
          out.warnings.push(`${a.symbol}: пропущено свічки між ${pl.closed_utc} і ${cd} — сигнали проміжних днів не перевірено окремо (порівняння з ${pl.closed_utc})`);
        if (emit && pl && pl.closed_utc < cd) {
          let br = null;
          if (pl.res != null && c > pl.res) br = { from: `опір ${pl.res}`, to: "пробито опір", next: T.resistances?.[0]?.price ?? null };
          else if (pl.sup != null && c < pl.sup) br = { from: `підтримка ${pl.sup}`, to: "пробито підтримку", next: T.supports?.[0]?.price ?? null };
          if (br) {
            const s = { asset: a.symbol, type: "ta_level", from: br.from, to: br.to, close: px(c), candle_utc: cd, next_level: br.next };
            out.signals.push(s);
            journal.push([out.generated_utc, a.symbol, "ta_level", br.from, br.to, s.close, cd, srcName].join(";"));
          }
        }
        // База для порівняння з наступною закритою свічкою фіксується ОДИН раз — на першому перевіреному запуску
        // після закриття дня cd — і рахується від закритої свічки (iClosed), а не від живої. Запуски всередині дня
        // її не перезаписують: інакше до закриття рівні «з'їжджають» слідом за ціною (обвал 03.12.2026: база,
        // збережена о 19:57 після падіння, дала 3 пробої замість 16 за знімком до обвалу — ERR-20261204).
        if (pl && pl.closed_utc === cd && pl.base === "closed" && pl.source === srcName) nextLv[a.symbol] = pl;
        else {
          // Жива свічка → пласка заглушка (o=h=l=c = закриття cd, обсяг 0): Фібоначчі 90 д і POC теж беруть
          // вікно до кінця даних, тож без заглушки рух поточного дня потрапив би в базу.
          const cC = d.c[iClosed], d0 = { ...d, o: [...d.o.slice(0, N), cC], h: [...d.h.slice(0, N), cC], l: [...d.l.slice(0, N), cC], c: [...d.c.slice(0, N), cC], v: [...d.v.slice(0, N), 0] };
          const TC = analyze(a.symbol, IND.all(d0), d0, iClosed, BT);
          nextLv[a.symbol] = { closed_utc: cd, sup: TC.supports?.[0]?.price ?? null, res: TC.resistances?.[0]?.price ?? null, saved_utc: out.generated_utc, source: srcName, base: "closed" };
        }
        }
      }
      const S = 150, s0 = d.c.length - S, sl = x => x.slice(s0).map(v => (isFinite(v) ? +(+v).toPrecision(8) : null));
      fs.writeFileSync(path.join(DATA, `series_${a.symbol}.json`), JSON.stringify({
        symbol: a.symbol, source: d.src, t: d.t.slice(s0), o: sl(d.o), h: sl(d.h), l: sl(d.l), c: sl(d.c), v: sl(d.v),
        sma50: sl(R.sma50), sma200: sl(R.sma200), bbUp: sl(R.bbUp), bbLo: sl(R.bbLo), bbMid: sl(R.bbMid), supertrend: sl(R.supertrend), stDir: R.stDir.slice(s0),
        rsi: sl(R.rsi), stochRsi: sl(R.stochRsiK), macd: sl(R.macd), macdSig: sl(R.macdSig), macdHist: sl(R.macdHist), adx: sl(R.adx), diP: sl(R.diP), diN: sl(R.diN), cmf: sl(R.cmf), mfi: sl(R.mfi),
      }));
    } catch (e) {
      out.errors.push(`${a.symbol}: ${e.message}`);
      if (prev[a.symbol]) next[a.symbol] = prev[a.symbol];
      if (prevLv[a.symbol]) nextLv[a.symbol] = prevLv[a.symbol];
    }
    await new Promise(r => setTimeout(r, 1200)); // ввічлива пауза між запитами (ліміти публічних API)
  }
  // Деривативи по монетах (funding, OI) — один зріз на запуск; помилка не зупиняє бота
  try { out.derivatives = await derivatives(Object.keys(out.assets), path.join(DATA, "deriv_history.json"), out.generated_utc); }
  catch (e) { out.derivatives = { error: e.message }; }
  if (out.derivatives?.error) out.warnings.push(`деривативи: ${out.derivatives.error}`);
  fs.writeFileSync(path.join(DATA, "hourly.json"), JSON.stringify(hourlyAll));
  fs.writeFileSync(path.join(DATA, "latest.json"), JSON.stringify(out, null, 1));
  fs.writeFileSync(statePath, JSON.stringify(next, null, 1));
  fs.writeFileSync(lvPath, JSON.stringify(nextLv, null, 1));
  const jp = path.join(DATA, "journal.csv");
  const HEAD = "run_utc;asset;type;from;to;close;candle_utc;source";
  if (!fs.existsSync(jp)) fs.writeFileSync(jp, HEAD + "\n");
  else { const lines = fs.readFileSync(jp, "utf8").split("\n"); if (lines[0] !== HEAD) { lines[0] = HEAD; fs.writeFileSync(jp, lines.join("\n")); } }
  if (journal.length) fs.appendFileSync(jp, journal.join("\n") + "\n");

  // ТАБЛО ЕФЕКТИВНОСТІ: що реально сталося через 1 і 7 днів після кожного ЖИВОГО сигналу з журналу,
  // порівняно зі звичайною зміною тієї ж монети за останні 365 днів. Очікуваний бік — за результатами бектесту (30 §5а).
  const DIR = {
    composite: { "бичачий": 1, "ведмежий": -1 }, rsi_zone: { "перекупленість": 1, "перепроданість": 1 },
    price_vs_sma200: { "вище": 1, "нижче": -1 }, sma50_vs_sma200: { "золотий хрест": 1, "хрест смерті": -1 },
    supertrend: { "лонг": 1, "шорт": -1 }, donchian: { "пробій вгору": 1, "пробій вниз": -1 }, tsmom: { "+3": 1, "−3": -1 },
    ta_level: { "пробито опір": 1, "пробито підтримку": -1 },
    cmf: { "приплив": 1, "відплив": -1 }, ichimoku: { "над хмарою": 1, "під хмарою": -1 }, macd_hist: { "+": 1, "−": -1 },
  };
  const base = {};
  for (const [s, x] of Object.entries(closes)) for (const hz of [1, 7]) {
    const n = x.c.length, rs = []; for (let i = Math.max(0, n - 365 - hz); i + hz < n; i++) rs.push(x.c[i + hz] / x.c[i] - 1);
    (base[s] ??= {})[hz] = { mean: rs.reduce((a, b) => a + b, 0) / rs.length, up: rs.filter(v => v > 0).length / rs.length };
  }
  const rowsJ = fs.readFileSync(jp, "utf8").trim().split("\n").slice(1).map(l => l.split(";")).filter(r => r.length >= 7 && r[6]);
  const card = {}; let pending = 0;
  for (const [, asset, type, , to, , cd] of rowsJ) {
    const dir = DIR[type]?.[to]; if (!dir || !closes[asset]) continue;
    const x = closes[asset], i = x.t.findIndex(tt => new Date(tt).toISOString().slice(0, 10) === cd); if (i < 0) continue;
    const key = `${type}: ${to}`;
    for (const hz of [1, 7]) {
      if (i + hz >= x.c.length) { if (hz === 7) pending++; continue; }
      const f = x.c[i + hz] / x.c[i] - 1, b = base[asset][hz];
      // ta_level — окремий рядок табло, у зведені «УСІ …» не входить (щоб не змінювати їх порівнянність з бектестом)
      for (const k of type === "ta_level" ? [key] : [key, dir > 0 ? "УСІ БИЧАЧІ" : "УСІ ВЕДМЕЖІ"]) {
        const c_ = ((card[k] ??= {})[hz] ??= { n: 0, hit: 0, baseHit: 0, excess: 0 });
        c_.n++; c_.hit += Math.sign(f) === dir; c_.baseHit += dir > 0 ? b.up : 1 - b.up; c_.excess += dir * (f - b.mean);
      }
    }
  }
  const sc = { generated_utc: out.generated_utc, pending_7d: pending, note: "Живі сигнали бота. Влучання — частка випадків, коли ціна пішла в очікуваний бік; поруч — те саме для звичайного дня цієї монети (365 д). Перевага — п.п. Висновок — від 30 випадків.", rows: [] };
  for (const [k, v] of Object.entries(card)) {
    const row = { signal: k };
    for (const hz of [1, 7]) if (v[hz]) row[`d${hz}`] = { n: v[hz].n, hit: +(v[hz].hit / v[hz].n * 100).toFixed(1), base_hit: +(v[hz].baseHit / v[hz].n * 100).toFixed(1), edge: +(v[hz].excess / v[hz].n * 100).toFixed(2), enough: v[hz].n >= 30 };
    sc.rows.push(row);
  }
  sc.rows.sort((a, b) => (b.d7?.n || 0) - (a.d7?.n || 0));
  fs.writeFileSync(path.join(DATA, "scorecard.json"), JSON.stringify(sc, null, 1));
  // Звіт технічного аналізу всіх монет (Markdown)
  const kyiv = new Date(out.generated_utc).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" });
  let md = `# Технічний аналіз монет\n\nЗгенеровано ${kyiv} (Київ). Денні свічки Binance; поточна свічка ще формується. Сценарії умовні, це не прогноз і не порада.\n\n`;
  const order = Object.entries(out.assets).sort((x, y) => (y[1].ta?.composite ?? 0) - (x[1].ta?.composite ?? 0));
  md += `| Монета | Ціна | Стан | Оцінка | Найближча підтримка | Найближчий опір |\n|---|---|---|---|---|---|\n`;
  for (const [s, a] of order) { const T = a.ta; md += `| ${s} | ${a.live.close} | ${T.state} | ${T.composite > 0 ? "+" : ""}${T.composite} | ${T.supports[0]?.price ?? "—"} | ${T.resistances[0]?.price ?? "—"} |\n`; }
  for (const [s, a] of order) {
    const T = a.ta;
    md += `\n## ${s}\n**${T.summary}**\n\n- **Тренд:** ${T.trend}\n- **Імпульс:** ${T.momentum}\n- **Обсяг:** ${T.volume}\n- **Волатильність:** ${T.volatility}\n- **Підтримка:** ${T.levels_text.support}\n- **Опір:** ${T.levels_text.resistance}\n- ${T.scenarios.bullish}\n- ${T.scenarios.bearish}\n- ${T.scenarios.trend_flip}\n- ${T.scenarios.risk}\n- Графік: charts/${s}.png\n`;
  }
  fs.writeFileSync(path.join(DATA, "ta_report.md"), md);
  out.scorecard = { pending_7d: pending, summary: sc.rows.filter(r => r.signal.startsWith("УСІ")) };
  fs.writeFileSync(path.join(DATA, "latest.json"), JSON.stringify(out, null, 1));
  require("./runlog.js").appendRun(DATA, "indicators", { runUtc: out.generated_utc, coinsOk: Object.keys(out.assets).length, coinsErr: out.errors.length, events: out.signals.length });
  console.log(`assets ok: ${Object.keys(out.assets).join(",")}; signals: ${out.signals.length}; errors: ${out.errors.length}`);
  if (out.errors.length) console.log(out.errors.join("\n"));
  if (!Object.keys(out.assets).length) process.exit(1);
})();
