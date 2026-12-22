// Автотести бота без мережі: node tests/run.js
// Кожен сценарій — окрема тимчасова копія репозиторію, свічки — синтетичні (tests/stub.js).
// Перевіряє: якість даних, звірку з другою біржею, зміну біржі, пробій рівнів, точність цін,
// годинний рух, деривативи, резерв бірж у сетапах, захист журналів (guard.sh).
const fs = require("fs"), path = require("path"), os = require("os");
const { execFileSync, spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..");
const Q = require("../src/quality.js");
const { oiChange } = require("../src/derivs.js");
const { TEST_NOW } = require("./clock.js");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${extra}`); } };

function sandbox(coins = ["BTC", "ETH", "RSR"]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-"));
  for (const d of ["src", "docs"]) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ assets: coins }));
  fs.mkdirSync(path.join(dir, "data"));
  return dir;
}
function run(dir, script, scenario = {}) {
  const sc = path.join(dir, "scenario.json"); fs.writeFileSync(sc, JSON.stringify(scenario));
  const r = spawnSync(process.execPath, ["-r", path.join(__dirname, "stub.js"), path.join(dir, "src", script)], { cwd: dir, env: { ...process.env, STUB_SCENARIO: sc }, encoding: "utf8" });
  if (r.status !== 0) console.log(r.stdout, r.stderr);
  return r.status;
}
const J = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, "data", f), "utf8"));
const lines = (dir, f) => fs.readFileSync(path.join(dir, "data", f), "utf8").trim().split("\n");

console.log("1. Чисті функції якості");
{
  const DAY = 864e5, now = Date.UTC(2026, 10, 30, 12), t0 = Date.UTC(2026, 10, 30) - 399 * DAY;
  const mk = n => ({ t: Array.from({ length: n }, (_, i) => t0 + i * DAY), o: Array(n).fill(1), h: Array(n).fill(1.1), l: Array(n).fill(0.9), c: Array(n).fill(1), v: Array(n).fill(5) });
  ok(Q.checkDaily(mk(400), now).errors.length === 0, "чисті свічки — без помилок");
  const g = mk(400); for (const k in g) g[k].splice(390, 1); g.t = g.t.map((t, i) => (i >= 390 ? t + 0 : t));
  ok(Q.checkDaily(g, now).errors.some(e => e.includes("пропуски")), "пропуск дня → помилка");
  const s = mk(400); s.t = s.t.map(t => t - 3 * DAY);
  ok(Q.checkDaily(s, now).errors.some(e => e.includes("застаріли")), "застарілі дані → помилка");
  const z = mk(400); z.v[397] = 0;
  ok(Q.checkDaily(z, now).errors.some(e => e.includes("нульовий обсяг")), "нульовий обсяг → помилка");
  const j = mk(400); j.c[398] = 2;
  ok(Q.checkDaily(j, now).warnings.some(w => w.includes("аномальна")), "стрибок > 50 % → попередження");
  ok(Q.crossCheck(103, "2026-11-29", { t: [Date.UTC(2026, 10, 29)], c: [100] }, "Coinbase").status === "розбіжність", "розбіжність 3 % → помилка звірки");
  ok(Q.crossCheck(100.5, "2026-11-29", { t: [Date.UTC(2026, 10, 29)], c: [100] }, "Coinbase").status === "ок", "розбіжність 0,5 % → ок");
  const now2 = Date.parse("2026-11-30T12:00:00Z");
  ok(oiChange([{ ts: "2026-11-29T12:00:00Z", source: "X", oi: { BTC: 100 } }], now2, "X", "BTC", 110).oi_chg_pct === 10, "зміна OI за 24 год");
  ok(oiChange([{ ts: "2026-11-29T12:00:00Z", source: "Y", oi: { BTC: 100 } }], now2, "X", "BTC", 110) === null, "OI з іншого джерела не порівнюється");
}

console.log("2. Бот індикаторів: два дні поспіль, точність, годинний рух, деривативи");
{
  const d = sandbox();
  ok(run(d, "compute.js", { nowOffsetDays: -1 }) === 0, "запуск 1 (учора)");
  ok(run(d, "compute.js", {}) === 0, "запуск 2 (сьогодні)");
  const L = J(d, "latest.json");
  ok(lines(d, "journal.csv")[0] === "run_utc;asset;type;from;to;close;candle_utc;source", "заголовок журналу з колонкою source");
  ok(Object.values(L.assets).every(a => a.quality.ok), "якість ок для всіх монет", JSON.stringify(L.errors));
  ok(Object.values(L.assets).every(a => a.quality.cross_check.status === "ок"), "звірка з другою біржею ок");
  const rsr = L.assets.RSR.closed;
  ok(["close", "sma50", "sma200", "ema21", "bb_low", "atr14", "supertrend", "vwap20"].every(k => rsr[k] > 0 && rsr[k] < 1), "дешева монета: цінові поля не 0 і не округлені", JSON.stringify(rsr));
  ok(L.assets.BTC.intraday && L.assets.BTC.intraday.high >= L.assets.BTC.intraday.low, "годинний рух за 24 год");
  ok(L.derivatives.source.startsWith("Hyperliquid") && L.derivatives.missing.includes("RSR"), "деривативи: резерв Hyperliquid, RSR — у missing", JSON.stringify(L.derivatives).slice(0, 200));
  ok(L.derivatives.coins.BTC.oi_chg_pct != null, "деривативи: зміна OI проти вчорашнього зрізу");
  ok(J(d, "state.json").BTC._src === "Binance", "біржа записана у стан");

  console.log("3. Пробій рівня ТА");
  const lv = J(d, "levels.json"); const c = L.assets.BTC.closed.close;
  lv.BTC.res = +(c * 0.5).toPrecision(6); lv.BTC.closed_utc = "2000-01-01";
  fs.writeFileSync(path.join(d, "data", "levels.json"), JSON.stringify(lv));
  // Свічки синтетичні й залежать від реальної дати: у запусках 1–2 ціна могла сама пробити рівень.
  // Перевіряємо лише рядки, які додав запуск 3 (де пробій опору підставлено штучно).
  const before = lines(d, "journal.csv").length;
  run(d, "compute.js", { nowOffsetDays: 1 });
  const rows = lines(d, "journal.csv").slice(before).filter(r => r.includes(";BTC;ta_level;") && r.includes("пробито опір"));
  ok(rows.length === 1, "ta_level записано один раз", rows.join(" | "));
  const nAll = lines(d, "journal.csv").filter(r => r.includes(";ta_level;")).length;
  run(d, "compute.js", { nowOffsetDays: 1 });
  ok(lines(d, "journal.csv").filter(r => r.includes(";ta_level;")).length === nAll, "повтор на тій самій свічці не дублюється");
  const sc = J(d, "scorecard.json");
  ok(!sc.rows.some(r => r.signal === "УСІ БИЧАЧІ" && JSON.stringify(r).includes("ta_level")), "ta_level не входить у зведені «УСІ …»");
}

console.log("3а. Пробій рівня після обвалу: база — рівні до обвалу, а не перераховані протягом дня");
{
  const d = sandbox();
  const X = Math.floor(TEST_NOW / 864e5) * 864e5, crash = { fromUtc: X, pct: -20 }; // свічка дня X — обвал −20 %
  run(d, "compute.js", { nowOffsetDays: -1, crash });           // день X−1: база для X−2
  run(d, "compute.js", { crash });                              // перший запуск дня X: перевірка X−1, база для X−1
  const base = J(d, "levels.json");
  run(d, "compute.js", { crash });                              // повторний запуск того ж дня (обвал уже в живій свічці)
  const lv = J(d, "levels.json");
  ok(["BTC", "ETH", "RSR"].every(s => lv[s].sup === base[s].sup && lv[s].res === base[s].res && lv[s].base === "closed"), "база не перезаписується протягом дня", JSON.stringify({ base, lv }));
  const d2 = sandbox(); run(d2, "compute.js", { nowOffsetDays: -1 }); run(d2, "compute.js", {}); // те саме, але без обвалу в живій свічці
  const calm = J(d2, "levels.json");
  ok(["BTC", "ETH", "RSR"].every(s => calm[s].sup === base[s].sup && calm[s].res === base[s].res), "база не залежить від руху живої свічки (Фібоначчі, POC)", JSON.stringify({ calm, base }));
  run(d, "compute.js", { nowOffsetDays: 1, crash });            // наступний день: закрилась свічка обвалу X
  const L = J(d, "latest.json"), cd = new Date(X).toISOString().slice(0, 10);
  const br = L.signals.filter(s => s.type === "ta_level" && s.candle_utc === cd && s.to === "пробито підтримку").map(s => s.asset);
  ok(br.length === 3, "закриття обвалу нижче підтримки до обвалу — 3 з 3 монет", JSON.stringify(L.signals.filter(s => s.type === "ta_level")));
  ok(br.length > 0 && br.every(s => L.signals.find(x => x.asset === s && x.type === "ta_level").from === `підтримка ${base[s].sup}`), "пробій рахується від рівня, збереженого до обвалу");
}

console.log("3б. Пропущені дні → попередження");
{
  const d = sandbox(["BTC"]);
  run(d, "compute.js", { nowOffsetDays: -3 });
  run(d, "compute.js", {});
  ok(J(d, "latest.json").warnings.some(w => w.includes("пропущено свічки")), "між запусками 3 дні → попередження про пропущені свічки", JSON.stringify(J(d, "latest.json").warnings));
  run(d, "compute.js", { nowOffsetDays: 1 });
  ok(!J(d, "latest.json").warnings.some(w => w.includes("пропущено свічки")), "наступний день без пропуску → попередження немає");
}

console.log("4. Погані дані → сигнали не рахуються, стан не змінюється");
{
  const d = sandbox();
  run(d, "compute.js", { nowOffsetDays: -1 });
  const before = J(d, "state.json");
  const jl = lines(d, "journal.csv").length;
  run(d, "compute.js", { gap: { ETH: 10 }, coinbaseShiftPct: { BTC: 5 }, stale: { RSR: 3 } });
  const L = J(d, "latest.json");
  ok(!L.assets.ETH.quality.ok && L.assets.ETH.quality.errors.some(e => e.includes("пропуски")), "пропуск свічки ETH → якість не ок");
  ok(!L.assets.BTC.quality.ok && L.assets.BTC.quality.cross_check.status === "розбіжність", "розбіжність з Coinbase 5 % → якість не ок");
  ok(!L.assets.RSR.quality.ok && L.assets.RSR.quality.errors.some(e => e.includes("застаріли")), "застарілі свічки RSR → якість не ок");
  ok(L.signals.length === 0, "жодного сигналу з поганих даних", JSON.stringify(L.signals).slice(0, 200));
  ok(JSON.stringify(J(d, "state.json")) === JSON.stringify(before), "стан монет не змінено");
  ok(lines(d, "journal.csv").length === jl, "журнал не змінено");
  ok(L.errors.length === 3, "три записи в errors[]", JSON.stringify(L.errors));
}

console.log("4а. Coinbase відстає → звірка з Kraken");
{
  const d = sandbox(["BTC"]);
  run(d, "compute.js", { coinbaseLag: ["BTC"] });
  const cc = J(d, "latest.json").assets.BTC.quality.cross_check;
  ok(cc.status === "ок" && cc.source === "Kraken", "звірка перейшла на Kraken", JSON.stringify(cc));
}

console.log("5. Зміна біржі (Binance недоступний → Kraken)");
{
  const d = sandbox();
  run(d, "compute.js", { nowOffsetDays: -1 });
  run(d, "compute.js", { binanceFail: ["BTC"] });
  const L = J(d, "latest.json");
  ok(L.assets.BTC.source.startsWith("Kraken"), "BTC з Kraken");
  ok(L.warnings.some(w => w.includes("джерело змінилось")), "попередження про зміну джерела");
  const jr = lines(d, "journal.csv").filter(r => r.split(";")[1] === "BTC");
  ok(jr.length === 1 && jr[0].split(";")[2] === "source", "у журналі лише рядок source для BTC", jr.join(" | "));
  ok(J(d, "state.json").BTC._src === "Kraken", "база стану оновлена на Kraken");
}

console.log("6. Бот сетапів: резерв Kraken");
{
  const d = sandbox(["BTC", "ETH"]);
  ok(run(d, "setups.js", {}) === 0, "запуск 1");
  ok(run(d, "setups.js", { binanceFail: ["BTC"] }) === 0, "запуск 2 без Binance для BTC");
  const S = J(d, "setups.json");
  ok(S.coins.BTC["1d"].source === "Kraken" && S.coins.ETH["1d"].source === "Binance", "BTC — Kraken, ETH — Binance");
  ok(S.warnings.some(w => w.includes("біржа змінилась")), "попередження про зміну біржі");
  ok(!S.events.some(e => e.asset === "BTC"), "події BTC у цьому запуску не записані");
  ok(Object.keys(S.coins.ETH).join() === "4h,1d" && !S.open.some(o => o.tf === "1h") && !Object.keys(J(d, "setups_state.json")).some(k => k.endsWith("|1h")), "сетапи 1h вимкнено", Object.keys(S.coins.ETH).join());
}

console.log("7. Захист журналів (guard.sh)");
{
  const g = path.join(ROOT, "src", "guard.sh");
  const t = fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
  const sh = (args, cwd = t) => spawnSync("bash", [g, ...args], { cwd, encoding: "utf8" }).status;
  fs.writeFileSync(path.join(t, "old"), "a\nb\nc\n"); fs.writeFileSync(path.join(t, "new"), "a\nb\n");
  ok(sh(["check", "old", "new"]) === 1, "журнал зменшився → зупинка");
  fs.writeFileSync(path.join(t, "new"), "a\nb\nc\nd\n");
  ok(sh(["check", "old", "new"]) === 0, "журнал виріс → ок");
  ok(sh(["check", "missing", "new"]) === 0, "перший запуск (відновленого немає) → ок");
  // Локальний «origin» з гілкою results
  const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const bare = path.join(t, "origin.git"); git(["init", "-q", "--bare", bare], t);
  const wk = path.join(t, "wk"); fs.mkdirSync(wk); git(["init", "-q"], wk); git(["remote", "add", "origin", bare], wk);
  ok(sh(["restore", "results", "data/journal.csv:data/journal.csv"], wk) === 0, "гілки ще немає → перший запуск, ок");
  const pub = path.join(t, "pub"); fs.mkdirSync(path.join(pub, "data"), { recursive: true });
  fs.writeFileSync(path.join(pub, "data", "journal.csv"), "h\nr1\n");
  git(["init", "-q", "-b", "results"], pub); git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], pub);
  git(["add", "-A"], pub); git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "r"], pub); git(["push", "-q", bare, "results"], pub);
  ok(sh(["restore", "results", "data/journal.csv:data/journal.csv"], wk) === 0 && fs.existsSync(path.join(wk, "data", "journal.csv.restored")), "гілка є → журнал відновлено");
  ok(sh(["restore", "results", "data/state.json:data/state.json"], wk) === 1, "гілка є, обов'язкового файлу немає → зупинка");
  ok(sh(["restore", "results", "?data/levels.json:data/levels.json"], wk) === 0, "необов'язкового файлу немає → ок");
  git(["remote", "set-url", "origin", path.join(t, "nope.git")], wk);
  ok(sh(["restore", "results", "data/journal.csv:data/journal.csv"], wk) === 1, "origin недоступний → зупинка, не перший запуск");
}

console.log("11. Перевірка умов у коді (alerts.js)");
{
  const A = require("../src/alerts.js");
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "alerts.json"), "utf8"));
  const DAY = 864e5, HOUR = 36e5, day0 = Date.UTC(2026, 10, 30), now = day0 + 40 * 60e3;
  const ser = (n, f = () => ({})) => { const s = { t: [], h: [], l: [], c: [], v: [] }; for (let i = 0; i < n; i++) { const t = day0 - (n - 1 - i) * DAY, x = { h: 101, l: 99, c: 100, v: 1000, ...f(i, n) }; s.t.push(t); for (const k of ["h", "l", "c", "v"]) s[k].push(x[k]); } return s; };
  const hr = (pct) => { const h = { src: "Binance", t: [], h: [], l: [], c: [] }; for (let i = 0; i < 72; i++) { const t = day0 - (71 - i) * HOUR, c = i === 71 ? 100 * (1 + pct / 100) : 100; h.t.push(t); h.h.push(c); h.l.push(c); h.c.push(c); } return h; };
  const base = (o = {}) => ({
    latest: { generated_utc: new Date(day0 + 10 * 60e3).toISOString(), errors: [], warnings: [], assets: { BTC: { intraday: { max_up_24h_pct: 1, max_down_24h_pct: -1 } }, SOL: { intraday: { max_up_24h_pct: 12, max_up_utc: "x", max_down_24h_pct: -1 } }, RSR: { intraday: { max_up_24h_pct: 1, max_down_24h_pct: -1 } } } },
    journal: A.parseCsv("run_utc;asset;type;from;to;close;candle_utc;source\n2026-11-30T00:10:00Z;BTC;composite;нейтральний;ведмежий;100;2026-11-29;b\n2026-11-30T00:10:00Z;BTC;macd_hist;+;−;100;2026-11-29;b\n2026-11-29T00:10:00Z;RSR;composite;нейтральний;бичачий;1;2026-11-28;b\n2026-11-30T00:10:00Z;RSR;source;Binance;Kraken;1;2026-11-29;k"),
    hourly: { BTC: hr(6), SOL: hr(3), RSR: hr(-14) },
    series: { BTC: ser(40, (i, n) => (i === n - 2 ? { v: 2500, h: 120 } : {})), SOL: ser(40), RSR: ser(40) },
    setups: A.parseCsv("run_utc;asset;tf;event;side;entry;stop;t1;t2;r;candle_utc\n2026-11-29T23:07:00Z;SOL;1d;вхід;лонг;100;95;105;110;;2026-11-29\n2026-11-29T23:07:00Z;SOL;1h;вхід;лонг;100;95;105;110;;x\n2026-11-29T23:07:00Z;SOL;4h;вхід;лонг;100;95;105;110;;x\n2026-11-28T10:07:00Z;BTC;1d;вхід;лонг;100;95;105;110;;2026-11-27"),
    ...o,
  });
  const cfgSig = { ...cfg, journal_signals: cfg.observe_signals, observe_signals: {} }; // механіка сповіщень для підтвердженого сигналу
  const o = A.build(base(), cfgSig, now), k = (kind, asset) => o.alerts.filter(a => a.kind === kind && a.asset === asset);
  ok(o.closed_candle_utc === "2026-11-29", "закрита свічка = вчора");
  ok(k("сигнал", "BTC").length === 1 && k("сигнал", "BTC")[0].to === "ведмежий", "composite за закриту свічку — сигнал; macd_hist — ні");
  ok(k("сигнал", "RSR").length === 0, "сигнал позавчорашньої свічки не повторюється; тип source — не сигнал");
  ok(k("ціна 24 год", "BTC").length === 1 && k("ціна 24 год", "RSR").length === 0, "поріг групи: BTC 6 % ≥ 5 %; RSR −14 % < 15 %");
  ok(k("внутрішньодобовий рух", "SOL").length === 1, "SOL: сплеск +12 % при поточних +3 % → внутрішньодобовий рух");
  ok(k("обсяг", "BTC").length === 1 && k("обсяг", "RSR").length === 0, "обсяг ×2,5 у BTC; RSR (розширений) обсяг не перевіряється");
  ok(k("30 днів", "BTC").some(a => a.direction === "новий максимум"), "BTC: новий 30-денний максимум");
  ok(k("сетап", "SOL").length === 1 && k("сетап", "BTC").length === 0, "сетап 1d у вікні — так; 1h, 4h і старий — ні");
  const oS = A.build(base({ journal: A.parseCsv("run_utc;asset;type;from;to;close;candle_utc;source\n2026-11-30T00:10:00Z;BTC;composite;нейтральний;ведмежий;100;2026-11-29;b\n2026-11-30T00:10:00Z;SOL;ta_level;опір 99;пробито опір;100;2026-11-29;b") }), cfg, now);
  ok(!oS.alerts.some(a => a.kind === "сигнал") && oS.observed.length === 1 && oS.observed[0].asset === "BTC", "непідтверджені сигнали: composite — лише observed, ta_level — ніде", JSON.stringify(oS.observed));
  ok(A.toMd(oS).includes("Спостереження"), "observed видно в alerts.md");
  const o2 = A.build(base({ setups: null, hourly: {} }), cfg, now);
  ok(o2.not_checked.some(x => x.startsWith("сетапи")) && o2.not_checked.some(x => x.startsWith("BTC: ціна 24 год")), "немає даних → «не перевірено», а не тиша");
  const o3 = A.build(base({ latest: { ...base().latest, warnings: ["ZIL: звірка: розбіжність"] } }), cfg, now);
  ok(o3.alerts.some(a => a.kind === "дані" && a.asset === "ZIL"), "попередження даних потрапляє в сповіщення");
  // 05.12.2026: дата закритої свічки — найновіша серед монет, а не лише BTC (перша в списку)
  const stale = ser(40); stale.t = stale.t.map(t => t - DAY); // BTC відстає на день
  const o4 = A.build(base({ series: { BTC: stale, SOL: ser(40), RSR: ser(40) },
    journal: A.parseCsv("run_utc;asset;type;from;to;close;candle_utc;source\n2026-11-30T00:10:00Z;SOL;composite;нейтральний;бичачий;100;2026-11-29;b") }), cfgSig, now);
  ok(o4.closed_candle_utc === "2026-11-29" && o4.alerts.some(a => a.kind === "сигнал" && a.asset === "SOL"), "BTC відстає на день → дата за іншими монетами, сигнал SOL не губиться", JSON.stringify(o4.closed_candle_utc));
  ok(o4.not_checked.some(x => x.includes("BTC (2026-11-28)")), "монета, що відстає, — у not_checked");
  const o5 = A.build(base({ journal: A.parseCsv("run_utc;asset;type;from;to;close;candle_utc;source\n2026-11-30T22:00:00Z;SOL;ta_level;підтримка 99;пробито підтримку;98;2026-11-29;Binance (дописано вручну 30.11)\n2026-11-30T22:00:00Z;SOL;composite;нейтральний;ведмежий;98;2026-11-29;Binance (дописано вручну 30.11)") }), cfgSig, now);
  ok(!o5.alerts.some(a => a.kind === "сигнал") && !o5.observed.length, "рядок журналу, дописаний вручну заднім числом, не стає новим сповіщенням");
}

console.log("11а. Події сетапів між запусками (setup_events.js)");
{
  const { setupEvents } = require("../src/setup_events.js");
  const H = 36e5, L = 100 * H;
  const tr = (tIn, tOut, side = 1) => ({ side, tIn, tOut, pIn: 10, stop0: 9, t1: 11, t2: 13, pOut: 11, why: "ціль 1", r: 0.5 });
  const e1 = setupEvents({ src: "Binance", last: L }, { trades: [tr(L + H, L + 2 * H)], open: null });
  ok(e1.length === 2 && e1[0].kind === "вхід" && e1[1].kind === "вихід", "угода відкрилась і закрилась між запусками → вхід і вихід записано", JSON.stringify(e1));
  const e2 = setupEvents({ src: "Binance", last: L, side: 1, tIn: L - 5 * H }, { trades: [tr(L - 5 * H, L + H)], open: null });
  ok(e2.length === 1 && e2[0].kind === "вихід" && e2[0].r === 0.5, "відкрита раніше позиція закрилась → лише вихід з результатом");
  const e3 = setupEvents({ src: "Binance", last: L }, { trades: [tr(L - 9 * H, L + H)], open: null });
  ok(e3.length === 0, "вихід угоди, якої не було в минулому запуску (зсув історії), — не пишеться");
  const e4 = setupEvents({ src: "Binance", last: L, side: -1, tIn: L - 3 * H }, { trades: [], open: null });
  ok(e4.length === 1 && e4[0].why.startsWith("невідомо"), "позиція зникла без угоди → вихід «невідомо»");
  const e5 = setupEvents({ src: "Binance", last: L, side: 1, tIn: L - 3 * H }, { trades: [tr(L - 20 * H, L - 10 * H)], open: { side: 1, tIn: L - 3 * H, pIn: 10, stop0: 9, t1: 11, t2: 13 } });
  ok(e5.length === 0, "без змін → подій немає (повтори не дублюються)");
  const e6 = setupEvents({ src: "Binance", last: L }, { trades: [tr(L + H, L + 2 * H)], open: { side: -1, tIn: L + 3 * H, pIn: 10, stop0: 11, t1: 9, t2: 7 } });
  ok(e6.map(e => e.kind).join(",") === "вхід,вихід,вхід", "закрита угода і нова відкрита між запусками — у хронологічному порядку");
  const e7 = setupEvents({ src: "Binance" }, { trades: [tr(L + H, L + 2 * H)], open: null });
  ok(e7.length === 0, "старий стан без last — поведінка як раніше (без подій для вже закритої угоди)");
}

console.log("12. Еталонні значення індикаторів (незалежний розрахунок tests/make_reference.py)");
{
  // Рушій має давати ті самі числа, що класичні формули (Python/pandas), на 400 фіксованих свічках.
  // Розбіжність = зміна формули або регресія; еталон перегенеровувати лише свідомо.
  const IND = require("../src/engine.js");
  const F = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "reference.json"), "utf8"));
  const R = IND.all(F.candles);
  const close = (a, e) => (e === null ? !Number.isFinite(a) : Math.abs(a - e) <= 1e-6 * Math.max(1, Math.abs(e)));
  for (const [k, vals] of Object.entries(F.series)) {
    const badIdx = F.idx.filter((i, j) => !close(R[k] && R[k][i], vals[j]));
    ok(badIdx.length === 0, `${k}`, badIdx.map(i => `[${i}] очікувано ${vals[F.idx.indexOf(i)]}, отримано ${R[k] && R[k][i]}`).join("; "));
  }
  for (const g of ["pivot", "fib"]) {
    const bad = Object.entries(F.scalars[g]).filter(([k, e]) => !close(R[g][k], e));
    ok(bad.length === 0, `${g}`, JSON.stringify(bad));
  }
}

console.log("13. Зміна правила хмари Ішимоку (26 → 25): разовий «перехід» не потрапляє в журнал");
{
  const d = sandbox(["BTC"]);
  run(d, "compute.js", { nowOffsetDays: -1 });
  const sp = path.join(d, "data", "state.json");
  const ichiRows = () => lines(d, "journal.csv").filter(r => r.split(";")[2] === "ichimoku").length;
  const fake = (withRule) => { const s = J(d, "state.json"); const cur = s.BTC.ichimoku; s.BTC.ichimoku = cur === "над хмарою" ? "під хмарою" : "над хмарою"; if (withRule) s.BTC._ichi = 25; else delete s.BTC._ichi; fs.writeFileSync(sp, JSON.stringify(s)); };
  ok(J(d, "state.json").BTC._ichi === 25, "стан позначено правилом _ichi: 25");
  const before = ichiRows(); fake(false); run(d, "compute.js", {});
  ok(ichiRows() === before, "старий стан (без _ichi) → переходу ichimoku в журналі немає");
  ok(J(d, "latest.json").warnings.some(w => w.includes("зміну правила хмари")), "попередження про зміну правила");
  ok(J(d, "state.json").BTC._ichi === 25, "базу оновлено під нове правило");
  fake(true); run(d, "compute.js", {});
  ok(ichiRows() === before + 1, "стан за новим правилом → звичайний перехід записується");
}

console.log("14. Журнал запусків і історія індексу страху (без GitHub API і alternative.me для Claude)");
{
  const d = sandbox(["BTC"]);
  run(d, "setups.js", { nowOffsetDays: -1 }); run(d, "setups.js", {}); run(d, "compute.js", {});
  const R = lines(d, "runs.csv");
  ok(R[0] === "run_utc;workflow;event;run_id;coins_ok;coins_err;events", "заголовок runs.csv");
  ok(R.filter(x => x.split(";")[1] === "setups").length === 2 && R.filter(x => x.split(";")[1] === "indicators").length === 1, "кожен запуск — рядок (2 setups, 1 indicators)", R.join(" | "));
  ok(R.slice(1).every(x => x.split(";")[4] === "1"), "coins_ok = 1");
  const F = lines(d, "fng_history.csv");
  const dates = F.slice(1).map(x => x.split(";")[0]);
  ok(F[0] === "date;value;label" && new Set(dates).size === dates.length && dates.length >= 8, "історія індексу без дублів дат", F.length);
  ok(dates.join() === [...dates].sort().join(), "дати за зростанням");
}

console.log(`\nРезультат: ${pass} пройшло, ${fail} не пройшло`);
process.exit(fail ? 1 : 0);
