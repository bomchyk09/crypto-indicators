// Перевірка умов сповіщень у коді (раніше Claude звіряв пороги з тексту prompt).
// Вхід: data/latest.json, data/journal.csv, data/hourly.json, data/series_<T>.json,
//       необов'язково — журнал сетапів (env SETUPS_JOURNAL), пороги — config/alerts.json.
// Вихід: data/alerts.json і data/alerts.md. Стан не зберігає: сигнали індикаторів беруться
// за датою останньої закритої денної свічки, сетапи — за вікном run_utc. Повтори відсіює Claude
// за розділом «Останні сповіщення» (26c).
const fs = require("fs"), path = require("path");
const HOUR = 36e5, DAY = 864e5;
const r2 = x => (x == null || !isFinite(x) ? null : Math.round(x * 100) / 100);
const iso = ms => new Date(ms).toISOString().slice(0, 16) + "Z";

function parseCsv(text) {
  const [head, ...rows] = text.trim().split("\n");
  const keys = head.split(";");
  return rows.filter(Boolean).map(r => { const v = r.split(";"); return Object.fromEntries(keys.map((k, i) => [k, v[i]])); });
}

function groupOf(sym, cfg) {
  for (const [id, g] of Object.entries(cfg.groups)) if (g.coins && g.coins.includes(sym)) return id;
  return "extended";
}

// d: { latest, journal (рядки csv), hourly, series: {T: s}, setups (рядки csv | null) }
function build(d, cfg, nowMs) {
  const L = d.latest, alerts = [], checked = {}, notChecked = [];
  const coins = Object.keys(L.assets || {});
  const add = (a) => alerts.push(a);

  // 0. Справність даних
  const msg = x => (typeof x === "string" ? x : x.error || x.text || x.message || JSON.stringify(x));
  const who = x => (typeof x === "string" ? (x.match(/^([A-Z0-9]+):/) || [])[1] || "?" : x.asset || x.symbol || "?");
  for (const e of L.errors || []) add({ kind: "дані", level: "помилка", asset: who(e), text: msg(e) });
  for (const w of L.warnings || []) add({ kind: "дані", level: "попередження", asset: who(w), text: msg(w) });

  // Дата останньої закритої денної свічки — найновіша серед усіх монет (до 05.12.2026 бралась лише перша монета,
  // BTC: якби її дані відстали на день, сигнали нової свічки всіх монет мовчки пропали б). Монети з іншою датою — у not_checked.
  const cdOf = {};
  for (const [sym, s] of Object.entries(d.series)) if (s && s.t && s.t.length >= 2) cdOf[sym] = new Date(s.t[s.t.length - 2]).toISOString().slice(0, 10);
  const closedDate = Object.values(cdOf).sort().pop() || null;
  const lag = Object.entries(cdOf).filter(([, x]) => x !== closedDate).map(([sym, x]) => `${sym} (${x})`);
  if (lag.length) notChecked.push(`сигнали журналу за ${closedDate}: дані відстають — ${lag.join(", ")}`);

  // 1. Сигнали індикаторів із журналу бота за останню закриту свічку
  // journal_signals → alerts[] (окремі сповіщення); observe_signals → observed[] (лише рядок у щоденному огляді)
  const want = cfg.journal_signals || {}, watch = cfg.observe_signals || {}, observed = [];
  const jRows = closedDate ? d.journal.filter(r => r.candle_utc === closedDate) : [];
  for (const r of jRows) {
    const isAlert = !!want[r.type]?.includes(r.to), isWatch = !!watch[r.type]?.includes(r.to);
    if (!isAlert && !isWatch) continue;
    if ((r.source || "").includes("вручну")) continue; // дописані / виправлені вручну заднім числом — уже повідомлені (26c)
    (isAlert ? alerts : observed).push({ kind: "сигнал", asset: r.asset, type: r.type, from: r.from, to: r.to, close: +r.close, candle_utc: r.candle_utc, run_utc: r.run_utc, source: r.source || null });
  }
  if (!closedDate) notChecked.push("сигнали журналу: немає свічок для визначення закритої дати");

  // 2–4. Ціна 24 год, внутрішньодобовий рух, обсяг, 30-денний діапазон — по монетах бота
  const moves = { up: [], down: [] };
  for (const sym of coins) {
    const gid = groupOf(sym, cfg), g = cfg.groups[gid], c = { group: g.name, price_pct: g.price_pct };
    const h = d.hourly[sym];
    if (h && h.c && h.c.length >= 25) {
      const n = h.c.length - 1, tPrev = h.t[n] - 24 * HOUR, j = h.t.indexOf(tPrev);
      if (j >= 0) {
        const ch = (h.c[n] / h.c[j] - 1) * 100;
        c.change_24h_pct = r2(ch); c.change_24h_at = iso(h.t[n]);
        if (Math.abs(ch) >= g.price_pct) { add({ kind: "ціна 24 год", asset: sym, group: g.name, value_pct: r2(ch), threshold_pct: g.price_pct, at: iso(h.t[n]), source: h.src }); (ch > 0 ? moves.up : moves.down).push({ asset: sym, pct: r2(ch) }); }
      } else notChecked.push(`${sym}: ціна 24 год — у годинних свічках немає точки −24 год`);
    } else notChecked.push(`${sym}: ціна 24 год — немає годинних свічок`);

    const it = L.assets[sym].intraday;
    if (it && it.max_up_24h_pct != null) {
      c.intraday_up_pct = it.max_up_24h_pct; c.intraday_down_pct = it.max_down_24h_pct;
      const hit = [["вгору", it.max_up_24h_pct, it.max_up_utc], ["вниз", it.max_down_24h_pct, it.max_down_utc]].filter(([, v]) => v != null && Math.abs(v) >= g.price_pct);
      const nowHit = c.change_24h_pct != null && Math.abs(c.change_24h_pct) >= g.price_pct;
      for (const [dir, v, at] of hit) if (!nowHit) add({ kind: "внутрішньодобовий рух", asset: sym, group: g.name, direction: dir, value_pct: v, at, now_pct: c.change_24h_pct, threshold_pct: g.price_pct, window: it.window });
    } else notChecked.push(`${sym}: внутрішньодобовий рух — немає intraday`);

    const s = d.series[sym];
    if (g.volume_x) {
      if (s && s.v && s.v.length >= 3) {
        const iC = s.v.length - 2, x = s.v[iC - 1] > 0 ? s.v[iC] / s.v[iC - 1] : null;
        c.volume_x = r2(x);
        if (x != null && x >= g.volume_x) add({ kind: "обсяг", asset: sym, group: g.name, ratio: r2(x), threshold_x: g.volume_x, candle_utc: new Date(s.t[iC]).toISOString().slice(0, 10), note: "обсяг закритого дня проти попереднього дня" });
      } else notChecked.push(`${sym}: обсяг — немає денних свічок`);
    }
    if (g.range30) {
      if (s && s.h && s.h.length >= 33) {
        const iC = s.h.length - 2, hi = Math.max(...s.h.slice(iC - 30, iC)), lo = Math.min(...s.l.slice(iC - 30, iC));
        const liveHi = s.h[iC + 1], liveLo = s.l[iC + 1];
        c.range30 = { high: hi, low: lo };
        if (s.h[iC] > hi || liveHi > hi) add({ kind: "30 днів", asset: sym, direction: "новий максимум", prev_high: hi, value: Math.max(s.h[iC], liveHi), candle: liveHi > hi ? "поточна" : "закрита" });
        if (s.l[iC] < lo || liveLo < lo) add({ kind: "30 днів", asset: sym, direction: "новий мінімум", prev_low: lo, value: Math.min(s.l[iC], liveLo), candle: liveLo < lo ? "поточна" : "закрита" });
      } else notChecked.push(`${sym}: 30-денний діапазон — мало свічок`);
    }
    checked[sym] = c;
  }
  const broad = {};
  for (const [dir, arr] of Object.entries(moves)) {
    const alts = arr.filter(m => !cfg.groups.core.coins.includes(m.asset));
    if (alts.length >= cfg.broad_move_min) broad[dir] = alts.sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 5);
  }

  // 5. Сетапи за вікном run_utc
  if (d.setups) {
    const from = nowMs - cfg.setups.window_minutes * 60e3;
    for (const r of d.setups) {
      const t = Date.parse(r.run_utc); if (!(t > from && t <= nowMs)) continue;
      const isEntry = r.event === "вхід", isExit = r.event === "вихід";
      if ((isEntry && cfg.setups.entries_tf.includes(r.tf)) || (isExit && cfg.setups.exits_tf.includes(r.tf)))
        add({ kind: "сетап", asset: r.asset, tf: r.tf, event: r.event, side: r.side, entry: +r.entry, stop: +r.stop, t1: +r.t1, t2: +r.t2, r: r.r === "" ? null : +r.r, candle_utc: r.candle_utc, run_utc: r.run_utc });
    }
  } else notChecked.push("сетапи: журнал сетапів недоступний");

  const age_h = r2((nowMs - Date.parse(L.generated_utc)) / HOUR);
  return {
    generated_utc: new Date(nowMs).toISOString(), latest_generated_utc: L.generated_utc, latest_age_h: age_h,
    closed_candle_utc: closedDate, setups_window_from: d.setups ? iso(nowMs - cfg.setups.window_minutes * 60e3) : null,
    thresholds: cfg.groups, alerts, observed, broad_move: broad, checked, not_checked: notChecked,
    scope: "лише 24 монети бота; монети поза ботом, TOTAL і ринкові метрики перевіряє Claude",
  };
}

function toMd(o) {
  const out = [`# Перевірка умов (бот) — ${o.generated_utc}`, `Закрита денна свічка: ${o.closed_candle_utc}. Сповіщень: ${o.alerts.length}.`, ""];
  for (const a of o.alerts) out.push(`- ${a.kind} | ${a.asset} | ${a.type ? `${a.type}: ${a.from} → ${a.to}` : a.value_pct != null ? `${a.value_pct} % (поріг ${a.threshold_pct} %)` : a.ratio != null ? `×${a.ratio}` : a.event ? `${a.tf} ${a.event} ${a.side}` : a.direction || a.text || ""}`);
  if (o.observed.length) out.push("", "Спостереження (лише для огляду): " + o.observed.map(a => `${a.asset} ${a.type}: ${a.to}`).join("; "));
  if (Object.keys(o.broad_move).length) out.push("", "Широкий рух: " + JSON.stringify(o.broad_move));
  if (o.not_checked.length) out.push("", "Не перевірено: " + o.not_checked.join("; "));
  return out.join("\n") + "\n";
}

function main() {
  const D = p => path.join("data", p);
  const latest = JSON.parse(fs.readFileSync(D("latest.json"), "utf8"));
  const cfg = JSON.parse(fs.readFileSync(path.join("config", "alerts.json"), "utf8"));
  const journal = fs.existsSync(D("journal.csv")) ? parseCsv(fs.readFileSync(D("journal.csv"), "utf8")) : [];
  const hourly = fs.existsSync(D("hourly.json")) ? JSON.parse(fs.readFileSync(D("hourly.json"), "utf8")) : {};
  const series = {};
  for (const sym of Object.keys(latest.assets || {})) { const f = D(`series_${sym}.json`); if (fs.existsSync(f)) series[sym] = JSON.parse(fs.readFileSync(f, "utf8")); }
  const sp = process.env.SETUPS_JOURNAL;
  const setups = sp && fs.existsSync(sp) ? parseCsv(fs.readFileSync(sp, "utf8")) : null;
  const o = build({ latest, journal, hourly, series, setups }, cfg, Date.now());
  fs.writeFileSync(D("alerts.json"), JSON.stringify(o, null, 1));
  fs.writeFileSync(D("alerts.md"), toMd(o));
  console.log(`alerts: ${o.alerts.length}, не перевірено: ${o.not_checked.length}`);
}

if (require.main === module) main();
module.exports = { build, parseCsv, groupOf, toMd };
