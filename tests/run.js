// Автотести бота без мережі: node tests/run.js
// Кожен сценарій — окрема тимчасова копія репозиторію, свічки — синтетичні (tests/stub.js).
// Перевіряє: якість даних, звірку з другою біржею, зміну біржі, пробій рівнів, точність цін,
// годинний рух, деривативи, резерв бірж у сетапах, захист журналів (guard.sh).
const fs = require("fs"), path = require("path"), os = require("os");
const { execFileSync, spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..");
const Q = require("../src/quality.js");
const { oiChange } = require("../src/derivs.js");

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
  run(d, "compute.js", { nowOffsetDays: 1 });
  const rows = lines(d, "journal.csv").filter(r => r.includes(";ta_level;"));
  ok(rows.length === 1 && rows[0].includes("пробито опір"), "ta_level записано один раз", rows.join(" | "));
  run(d, "compute.js", { nowOffsetDays: 1 });
  ok(lines(d, "journal.csv").filter(r => r.includes(";ta_level;")).length === 1, "повтор на тій самій свічці не дублюється");
  const sc = J(d, "scorecard.json");
  ok(!sc.rows.some(r => r.signal === "УСІ БИЧАЧІ" && JSON.stringify(r).includes("ta_level")), "ta_level не входить у зведені «УСІ …»");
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

console.log(`\nРезультат: ${pass} пройшло, ${fail} не пройшло`);
process.exit(fail ? 1 : 0);
