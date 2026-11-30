// Деривативи по кожній монеті: funding і відкритий інтерес (публічні API, без ключів).
// Джерело 1 — Binance USDⓈ-M futures (сервери GitHub у США можуть отримати 451 — тоді резерв).
// Джерело 2 — Hyperliquid (DEX, одна біржа; funding щогодинний → переводимо в 8-годинний еквівалент).
// Зміна OI за 24 год — з власної історії зрізів (data/deriv_history.json, ~3 зрізи на добу, 14 днів).
const fs = require("fs");

async function j(url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { "User-Agent": "crypto-indicators-bot", "Content-Type": "application/json", ...(opt.headers || {}) } });
  if (!r.ok) throw new Error(`${url.split("?")[0]} → HTTP ${r.status}`);
  return r.json();
}

async function fromBinance(symbols) {
  const pi = await j("https://fapi.binance.com/fapi/v1/premiumIndex");
  const by = Object.fromEntries(pi.map(x => [x.symbol, x]));
  const coins = {};
  for (const s of symbols) {
    const x = by[`${s}USDT`]; if (!x) continue;
    let oi = null;
    try { oi = +(await j(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${s}USDT`)).openInterest; } catch { oi = null; }
    const mark = +x.markPrice;
    coins[s] = { funding_8h_pct: +(+x.lastFundingRate * 100).toFixed(4), mark: +mark.toPrecision(6), oi_usd: oi != null ? Math.round(oi * mark) : null };
  }
  return { source: "Binance USDⓈ-M futures", coins };
}

async function fromHyperliquid(symbols) {
  const [meta, ctxs] = await j("https://api.hyperliquid.xyz/info", { method: "POST", body: JSON.stringify({ type: "metaAndAssetCtxs" }) });
  const idx = Object.fromEntries(meta.universe.map((u, i) => [u.name, i]));
  const coins = {};
  for (const s of symbols) {
    const i = idx[s]; if (i == null) continue; // назви з префіксом k (kPEPE) мають множник 1000 — не беремо
    const c = ctxs[i], mark = +c.markPx;
    coins[s] = { funding_8h_pct: +(+c.funding * 8 * 100).toFixed(4), mark: +mark.toPrecision(6), oi_usd: Math.round(+c.openInterest * mark) };
  }
  return { source: "Hyperliquid (perp DEX)", coins };
}

// history: [{ts, source, oi: {SYM: usd}}]; повертає зміну OI проти зрізу ~24 год тому (вікно 18–30 год, те саме джерело)
function oiChange(history, nowMs, source, sym, oiNow) {
  let best = null;
  for (const h of history) {
    const age = (nowMs - Date.parse(h.ts)) / 3600e3;
    if (age < 18 || age > 30 || h.source !== source || !h.oi?.[sym]) continue;
    if (!best || Math.abs(age - 24) < Math.abs(best.age - 24)) best = { age, v: h.oi[sym] };
  }
  return best ? { oi_chg_pct: +((oiNow / best.v - 1) * 100).toFixed(2), vs_hours_ago: +best.age.toFixed(1) } : null;
}

async function derivatives(symbols, histPath, nowIso = new Date().toISOString()) {
  const tried = [];
  let res = null;
  for (const f of [fromBinance, fromHyperliquid]) {
    try { res = await f(symbols); if (Object.keys(res.coins).length) break; tried.push(`${f.name}: немає монет`); res = null; }
    catch (e) { tried.push(`${f.name}: ${e.message}`); }
  }
  if (!res) return { error: tried.join(" | ") };
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(histPath, "utf8")); } catch { hist = []; }
  const now = Date.parse(nowIso);
  for (const [s, c] of Object.entries(res.coins)) if (c.oi_usd) Object.assign(c, oiChange(hist, now, res.source, s, c.oi_usd) || { oi_chg_pct: null });
  hist.push({ ts: nowIso, source: res.source, oi: Object.fromEntries(Object.entries(res.coins).map(([s, c]) => [s, c.oi_usd])) });
  hist = hist.filter(h => now - Date.parse(h.ts) <= 14 * 864e5);
  fs.writeFileSync(histPath, JSON.stringify(hist));
  return {
    source: res.source, fallback_log: tried, generated_utc: nowIso, coins: res.coins,
    missing: symbols.filter(s => !res.coins[s]),
    note: "funding — у % за 8 год (Hyperliquid: щогодинний × 8); OI — у $; зміна OI — проти зрізу ~24 год тому з того самого джерела. Одна біржа — не весь ринок.",
  };
}

module.exports = { derivatives, oiChange };
