// Події сетапів (входи й виходи) між двома запусками бота — чиста функція, покрита tests/run.js.
//
// Було (до 05.12.2026): подія = різниця між відкритою позицією «зараз» і «в минулому запуску». Угода, яка
// відкрилась і закрилась між двома запусками, не потрапляла в журнал узагалі. Запуски setups на GitHub
// розходяться на 1,5–3,4 год (68 із 162 проміжків за 24.11–04.12), а ~23 % записаних угод 1h тривали ≤ 2 год —
// частина коротких угод 1h губилась.
//
// Стало: у стані зберігається час останньої обробленої закритої свічки (`last`). Нові події — усі входи з
// tIn > last і всі виходи з tOut > last, у тому числі угоди, що повністю вмістилися між запусками.
// Вихід угоди, вхід якої був до `last`, пишеться лише якщо це та сама позиція, що була відкрита в минулому
// запуску (інакше це «фантом» від зсуву вікна історії — не пишемо).

// prev — стан ключа з минулого запуску: { side?, tIn?, src, last? } або null (перший запуск).
// res  — результат S.run: { trades: [...], open: {...} | null }.
// Повертає масив подій у хронологічному порядку:
//   { kind: "вхід", side, tIn, entry, stop, t1, t2 } | { kind: "вихід", side, tIn, tOut, exit, why, r }
function setupEvents(prev, res) {
  if (!prev) return [];
  const ev = [];
  const pOpen = prev.tIn != null ? prev : null;
  const entryOf = x => ({ kind: "вхід", side: x.side, tIn: x.tIn, entry: x.pIn, stop: x.stop0, t1: x.t1, t2: x.t2, at: x.tIn });
  const exitOf = t => ({ kind: "вихід", side: t.side, tIn: t.tIn, tOut: t.tOut, exit: t.pOut, why: t.why, r: t.r, at: t.tOut });

  if (prev.last == null) {
    // Старий стан без `last` (до оновлення): поведінка як раніше — порівняння відкритих позицій.
    const o = res.open;
    if (o && (!pOpen || pOpen.tIn !== o.tIn)) ev.push(entryOf(o));
    if (pOpen && (!o || pOpen.tIn !== o.tIn)) {
      const t = res.trades.find(z => z.tIn === pOpen.tIn);
      ev.push(t ? exitOf(t) : { kind: "вихід", side: pOpen.side, tIn: pOpen.tIn, tOut: null, exit: null, why: "невідомо (історія зсунулась)", r: null, at: Infinity });
    }
    return ev.sort((a, b) => a.at - b.at);
  }

  const L = prev.last;
  for (const t of res.trades) {
    if (t.tIn > L) ev.push(entryOf(t));
    if (t.tOut > L && (t.tIn > L || (pOpen && t.tIn === pOpen.tIn))) ev.push(exitOf(t));
  }
  if (res.open && res.open.tIn > L) ev.push(entryOf(res.open));
  // Позиція з минулого запуску зникла без угоди (зсув вікна історії змінив розрахунок) — вихід «невідомо».
  if (pOpen && !(res.open && res.open.tIn === pOpen.tIn) && !res.trades.some(t => t.tIn === pOpen.tIn))
    ev.push({ kind: "вихід", side: pOpen.side, tIn: pOpen.tIn, tOut: null, exit: null, why: "невідомо (історія зсунулась)", r: null, at: Infinity });
  return ev.sort((a, b) => a.at - b.at || (a.kind === "вхід" ? -1 : 1));
}

module.exports = { setupEvents };
