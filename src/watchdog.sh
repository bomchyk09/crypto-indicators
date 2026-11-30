#!/usr/bin/env bash
# Сторож бота (workflow watchdog). Потребує gh з GH_TOKEN/GH_REPO, OWNER — логін власника.
#   watchdog.sh open  "<заголовок>" "<текст>"  — відкрити issue або дописати коментар у вже відкритий
#   watchdog.sh close "<заголовок>" "<текст>"  — закрити відкритий issue з таким заголовком (якщо є)
#   watchdog.sh freshness                       — перевірити вік даних у гілках results і setups
# Пороги свіжості (год): indicators запускається 4 рази на добу (найбільша пауза ~8 год),
# setups — щогодини; GitHub може затримувати розклад, тому запас.
set -uo pipefail
LABEL="збій бота"
MAX_RESULTS_H=${MAX_RESULTS_H:-12}
MAX_SETUPS_H=${MAX_SETUPS_H:-4}

# REST-список, не пошук: пошуковий індекс GitHub бачить новий issue із затримкою (дублі й незакриті issue).
find_issue() { T="$1" gh api -X GET "repos/$GH_REPO/issues" -f state=open -f labels="$LABEL" -f per_page=100 --jq '.[] | select(.title == env.T) | .number' | head -1; }

open_issue() {
  local title=$1 body=$2 n
  gh label create "$LABEL" --color B60205 --description "Автоматично: збій або застарілі дані бота" 2>/dev/null || true
  n=$(find_issue "$title")
  if [ -n "$n" ]; then
    gh issue comment "$n" --body "Повторно $(date -u +%Y-%m-%dT%H:%MZ): $body"
  else
    gh issue create --title "$title" --label "$LABEL" --body "@${OWNER} $body"
  fi
}

close_issue() {
  local n; n=$(find_issue "$1")
  [ -n "$n" ] && gh issue close "$n" --comment "$2" || true
}

age_h() { # вік ISO-часу в годинах
  python3 -c "import sys,datetime as d;t=d.datetime.fromisoformat(sys.argv[1].replace('Z','+00:00'));print(int((d.datetime.now(d.timezone.utc)-t).total_seconds()//3600))" "$1"
}

check() { # check <гілка> <файл> <jq-шлях до часу> <поріг год> <назва>
  local branch=$1 file=$2 key=$3 max=$4 name=$5 ts age title="Застарілі дані: $5"
  if ! git fetch -q --depth=1 origin "+$branch:refs/remotes/origin/$branch" 2>/dev/null; then
    open_issue "$title" "Не вдалося прочитати гілку \`$branch\`."; return
  fi
  ts=$(git show "origin/$branch:$file" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);print(d$key)" 2>/dev/null)
  if [ -z "$ts" ]; then open_issue "$title" "У \`$branch:$file\` немає часу оновлення."; return; fi
  age=$(age_h "$ts")
  echo "$name: оновлено $ts, вік ${age} год (поріг $max)"
  if [ "$age" -gt "$max" ]; then
    open_issue "$title" "Дані **$name** не оновлювались ${age} год (останнє оновлення $ts UTC, поріг $max год). Бот, ймовірно, не запускається: перевірте Actions → $name (розклад міг бути вимкнений GitHub або запуски падають)."
  else
    close_issue "$title" "Відновлено: дані оновлено $ts UTC."
  fi
}

case "${1:-}" in
  open) open_issue "$2" "$3" ;;
  close) close_issue "$2" "$3" ;;
  freshness)
    check results data/latest.json "['generated_utc']" "$MAX_RESULTS_H" indicators
    check setups data/setups.json "['generated_utc']" "$MAX_SETUPS_H" setups ;;
  *) echo "usage: watchdog.sh open|close|freshness" >&2; exit 2 ;;
esac
