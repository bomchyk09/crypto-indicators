// Журнал запусків бота: data/runs.csv (накопичується, відновлюється guard.sh).
// Потрібен, щоб перевірки й оцінки Claude рахували запуски без GitHub REST API (з хмари Claude — 403).
// Колонки: run_utc;workflow;event;run_id;coins_ok;coins_err;events
//   event — як запущено (schedule / push / workflow_dispatch / local), run_id — номер запуску GitHub Actions.
// Запуск, що впав до запису, сюди не потрапляє: пропуски в розкладі видно як дірки між рядками.
const fs = require("fs");
const path = require("path");
const HEAD = "run_utc;workflow;event;run_id;coins_ok;coins_err;events";

function appendRun(dataDir, workflow, { runUtc, coinsOk = 0, coinsErr = 0, events = 0 } = {}) {
  const p = path.join(dataDir, "runs.csv");
  if (!fs.existsSync(p)) fs.writeFileSync(p, HEAD + "\n");
  const row = [runUtc || new Date().toISOString(), workflow, process.env.GITHUB_EVENT_NAME || "local", process.env.GITHUB_RUN_ID || "", coinsOk, coinsErr, events].join(";");
  fs.appendFileSync(p, row + "\n");
}

// Історія індексу страху та жадібності по днях: data/fng_history.csv (date;value;label), без дублів дат.
// Нові значення з alternative.me перекривають старі для тієї самої дати.
function mergeFng(dataDir, days) {
  const p = path.join(dataDir, "fng_history.csv");
  const m = new Map();
  if (fs.existsSync(p)) for (const l of fs.readFileSync(p, "utf8").trim().split("\n").slice(1)) { const [d, v, lb] = l.split(";"); if (d) m.set(d, [d, v, lb]); }
  for (const x of days || []) if (x && x.date && Number.isFinite(x.value)) m.set(x.date, [x.date, x.value, x.label || ""]);
  const rows = [...m.values()].sort((a, b) => a[0].localeCompare(b[0]));
  fs.writeFileSync(p, "date;value;label\n" + rows.map(r => r.join(";")).join("\n") + (rows.length ? "\n" : ""));
  return rows.length;
}

module.exports = { appendRun, mergeFng, HEAD };
