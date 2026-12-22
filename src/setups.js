// Живі сетапи за правилами docs/js/strategy.js (ті самі, що на сайті) по всіх монетах і ТФ 4h / 1d.
// 1h вимкнено 22.12.2026: на повній історії правила збиткові щороку (−0,070R, 94 814 угод). Повернути — додати "1h" у LIVE_TF.
// Порівнює з попереднім запуском: нові входи, виходи (з результатом у R), відкриті позиції.
// Біржа: Binance, резерв — Kraken (усі ТФ монети з однієї біржі; зміна біржі → події цього запуску не пишуться).
// Пише data/setups.json, data/setups_state.json, дописує data/setups_journal.csv. Лише публічні дані, без торгівлі.
const fs = require("fs");
const path = require("path");
const IND = require("./engine.js");
const S = require("../docs/js/strategy.js");
const { setupEvents } = require("./setup_events.js");
const { appendRun, mergeFng } = require("./runlog.js");
const ROOT = path.join(__dirname, "..");
const DATA = path.join(ROOT, "data"); fs.mkdirSync(DATA, { recursive: true });
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const TF = { "1h": 3600e3, "4h": 4 * 3600e3, "1d": 864e5 }, HTF = { "1h": "4h", "4h": "1d", "1d": null };
const LIVE_TF = ["4h", "1d"]; // 4h — лише журнал, без сповіщень (config/alerts.json)
const r = (x, n = 6) => (x == null || !isFinite(x) ? null : +(+x).toPrecision(n));
const iso = t => new Date(t).toISOString().slice(0, 16).replace("T", " ");

async function getJSON(u) {
  const res = await fetch(u, { headers: { "User-Agent": "crypto-indicators-bot" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
async function binance(sym, tf) {
  const k = await getJSON(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}USDT&interval=${tf}&limit=1000`);
  if (!Array.isArray(k) || !k.length) throw new Error("порожня відповідь");
  return { t: k.map(x => x[0]), o: k.map(x => +x[1]), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]), v: k.map(x => +x[7]) };
}
// Резерв: Kraken (до 720 свічок; BTC → XBT). Обсяг у $ = обсяг × VWAP.
async function kraken(sym, tf) {
  const iv = { "1h": 60, "4h": 240, "1d": 1440 }[tf];
  const j = await getJSON(`https://api.kraken.com/0/public/OHLC?pair=${sym === "BTC" ? "XBT" : sym}USD&interval=${iv}`);
  if (j.error && j.error.length) throw new Error("Kraken: " + j.error.join(","));
  const k = j.result[Object.keys(j.result).find(x => x !== "last")];
  return { t: k.map(x => x[0] * 1000), o: k.map(x => +x[1]), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]), v: k.map(x => +x[6] * +x[5]) };
}
// Усі ТФ монети — з ОДНІЄЇ біржі (інакше вони не узгоджені): Binance, а якщо хоч один ТФ недоступний — Kraken.
async function coinData(sym) {
  const errs = [];
  for (const [name, f] of [["Binance", binance], ["Kraken", kraken]]) {
    try {
      const d = {};
      for (const tf of [...LIVE_TF].reverse()) { d[tf] = await f(sym, tf); if (d[tf].c.length < 250) throw new Error(`${tf}: мало свічок (${d[tf].c.length})`); await new Promise(z => setTimeout(z, 150)); }
      return { src: name, d, errs };
    } catch (e) { errs.push(`${name}: ${e.message}`); }
  }
  throw new Error(errs.join(" | "));
}
async function fng() {
  try {
    // 60 днів — щоб історія в data/fng_history.csv заповнилась одразу й догнала пропущені дні
    const j = await (await fetch("https://api.alternative.me/fng/?limit=60")).json();
    const d = j.data.map(x => ({ value: +x.value, label: x.value_classification, date: new Date(+x.timestamp * 1000).toISOString().slice(0, 10) }));
    try { mergeFng(DATA, d); } catch {}
    return { now: d[0], week_ago: d[7] || null, source: "alternative.me" };
  } catch (e) { return { error: e.message }; }
}

(async () => {
  const statePath = path.join(DATA, "setups_state.json");
  const prev = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : null;
  let edge = {};
  try { edge = JSON.parse(fs.readFileSync(path.join(DATA, "strategy_bt.json"), "utf8")); } catch {}
  const out = {
    generated_utc: new Date().toISOString(),
    rules: "вхід: оцінка перетинає ±3 + старший ТФ згоден (4h→1d); стоп 2 ATR (1R); ціль 1 = 1R (половина, стоп у беззбиток); ціль 2 = 3R; вихід — розворот Supertrend або оцінка через 0",
    reliability: "Статус: 1d — спостереження (слідування тренду: на повній історії +0,08R на угоду, момент входу переваги не додає); 4h — лише журнал (≈ 0); 1h — вимкнено (збитково). Перевірка 22.12.2026, 56 монет.",
    fear_greed: await fng(),
    events: [], open: [], coins: {}, errors: [], warnings: [],
  };
  const state = {}, journal = [];
  for (const sym of CFG.assets.map(x => (typeof x === "string" ? x : x.symbol))) {
    try {
      const { src, d, errs } = await coinData(sym);
      if (errs.length) out.warnings.push(`${sym}: основна біржа недоступна (${errs.join(" | ")}) — дані з ${src}`);
      const R = {}; for (const tf in d) R[tf] = IND.all(d[tf]);
      out.coins[sym] = {};
      for (const tf of LIVE_TF) {
        const x = d[tf], N = x.c.length - 1, h = HTF[tf];
        const htf = h ? S.alignHTF(x.t, TF[tf], { t: d[h].t, comp: R[h].comp, ms: TF[h] }) : null;
        const res = S.run(x, R[tf], htf, N - 1);
        const cur = S.current(x, R[tf], htf, res, N - 1);
        const o = res.open;
        const key = `${sym}|${tf}`;
        // last — час останньої обробленої закритої свічки: події рахуються від нього (setup_events.js)
        state[key] = o ? { side: o.side, tIn: o.tIn, src, last: x.t[N - 1] } : { src, last: x.t[N - 1] };
        const bt = edge.coins?.[sym]?.[tf];
        const info = {
          source: src, state: cur.kind, title: cur.title, price: r(x.c[N]), composite: R[tf].comp[N - 1], htf_composite: htf ? htf[N - 1] : null,
          bt_coin: bt ? { n: bt.n, win: bt.win, avgR: bt.avgR } : null,
        };
        if (o) Object.assign(info, { side: o.side > 0 ? "лонг" : "шорт", entry: r(o.pIn), stop: r(o.stop), t1: r(o.t1), t2: r(o.t2), half_taken: !!o.half, r_now: o.rNow, entered_utc: iso(o.tIn) });
        out.coins[sym][tf] = info;
        if (o) out.open.push({ asset: sym, tf, ...info });
        const p0 = prev ? prev[key] : null;
        const srcChanged = !!(p0 && p0.src && p0.src !== src);
        if (srcChanged) out.warnings.push(`${sym} ${tf}: біржа змінилась ${p0.src} → ${src} — входи/виходи в цьому запуску не записано (позиції перераховано на новій біржі)`);
        if (prev && !srcChanged) for (const e of (p0 ? setupEvents(p0, res) : [])) { // нова монета / ТФ — лише базовий стан, без подій
          const side = e.side > 0 ? "лонг" : "шорт";
          if (e.kind === "вхід") {
            const ev = { kind: "вхід", asset: sym, tf, side, entry: r(e.entry), stop: r(e.stop), t1: r(e.t1), t2: r(e.t2), candle_utc: iso(e.tIn) };
            out.events.push(ev); journal.push([out.generated_utc, sym, tf, "вхід", side, ev.entry, ev.stop, ev.t1, ev.t2, "", ev.candle_utc].join(";"));
          } else {
            const ev = { kind: "вихід", asset: sym, tf, side, exit: e.exit != null ? r(e.exit) : null, why: e.why, r: e.r, candle_utc: e.tOut != null ? iso(e.tOut) : null };
            out.events.push(ev); journal.push([out.generated_utc, sym, tf, "вихід", side, "", "", "", "", ev.r ?? "", ev.candle_utc ?? ""].join(";"));
          }
        }
      }
    } catch (e) {
      out.errors.push(`${sym}: ${e.message}`);
      if (prev) for (const tf of LIVE_TF) state[`${sym}|${tf}`] = prev[`${sym}|${tf}`] ?? null;
    }
  }
  if (!prev) out.note = "Перший запуск: базовий стан записано, події з'являться з наступного запуску.";
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.writeFileSync(path.join(DATA, "setups.json"), JSON.stringify(out, null, 1));
  const jp = path.join(DATA, "setups_journal.csv");
  if (!fs.existsSync(jp)) fs.writeFileSync(jp, "run_utc;asset;tf;event;side;entry;stop;t1;t2;r;candle_utc\n");
  if (journal.length) fs.appendFileSync(jp, journal.join("\n") + "\n");
  // Короткий звіт для людини
  const f = x => (x == null ? "–" : String(x).replace(".", ","));
  let md = `# Сетапи за правилами — ${out.generated_utc.slice(0, 16).replace("T", " ")} UTC\n\n${out.reliability}\n\n`;
  if (out.fear_greed.now) md += `Індекс страху та жадібності: **${out.fear_greed.now.value}** (${out.fear_greed.now.label}), тиждень тому ${out.fear_greed.week_ago?.value ?? "–"}.\n\n`;
  md += `## Події з минулого запуску (${out.events.length})\n\n` + (out.events.length ? out.events.map(e => e.kind === "вхід" ? `- 🟦 **${e.asset} ${e.tf} — вхід ${e.side}** ${f(e.entry)}; стоп ${f(e.stop)}; ціль 1 ${f(e.t1)}; ціль 2 ${f(e.t2)} (свічка ${e.candle_utc} UTC)` : `- ⬜ **${e.asset} ${e.tf} — вихід ${e.side}**: ${e.why}, ${e.r != null ? (e.r > 0 ? "+" : "") + f(e.r) + "R" : "–"}`).join("\n") : "- немає") + "\n\n";
  md += `## Відкриті позиції за правилами (${out.open.length})\n\n| Монета | ТФ | Бік | Вхід | Стоп | Ціль 1 | Ціль 2 | Зараз, R | Ця монета/ТФ на історії: угод, сер. R |\n|---|---|---|---|---|---|---|---|---|\n`;
  for (const o of out.open.sort((a, b) => ["1d", "4h", "1h"].indexOf(a.tf) - ["1d", "4h", "1h"].indexOf(b.tf))) md += `| ${o.asset} | ${o.tf} | ${o.side} | ${f(o.entry)} | ${f(o.stop)}${o.half_taken ? " (б/з)" : ""} | ${f(o.t1)} | ${f(o.t2)} | ${f(o.r_now)} | ${o.bt_coin ? `${o.bt_coin.n}, ${f(o.bt_coin.avgR)}` : "–"} |\n`;
  md += `\nПомилки: ${out.errors.length ? out.errors.join("; ") : "немає"}.\n`;
  if (out.warnings.length) md += `\nПопередження: ${out.warnings.join("; ")}.\n`;
  fs.writeFileSync(path.join(DATA, "setups.md"), md);
  appendRun(DATA, "setups", { runUtc: out.generated_utc, coinsOk: Object.keys(out.coins).length, coinsErr: out.errors.length, events: out.events.length });
  console.log(`events ${out.events.length}, open ${out.open.length}, errors ${out.errors.length}`);
  if (!Object.keys(out.coins).length) process.exit(1);
})();
