#!/usr/bin/env bash
# Захист журналів від втрати (ERR: гілки results/setups перезаписуються force-push;
# якщо відновлення попередніх файлів мовчки не вдалося, бот публікував порожній журнал
# і стирав усю історію).
#
#   guard.sh restore <гілка> <файл-у-гілці>:<куди> [...]
#       Гілки ще немає (перший запуск) → нічого не робить.
#       Гілка є, але її не вдалося завантажити, або обов'язкового файлу в ній немає → помилка (exit 1),
#       запуск зупиняється і НІЧОГО не публікує.
#       Файли з префіксом «?» необов'язкові (їх може не бути в старих версіях гілки).
#   guard.sh check <старий-файл> <новий-файл>
#       Журнал може лише рости: якщо в новому файлі менше рядків, ніж у відновленому, — помилка.
set -uo pipefail

cmd="${1:-}"; shift || true

if [ "$cmd" = "restore" ]; then
  branch="$1"; shift
  git ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1
  rc=$?
  if [ $rc -eq 2 ]; then echo "guard: гілки $branch ще немає — перший запуск, відновлювати нічого"; exit 0; fi
  if [ $rc -ne 0 ]; then echo "::error::guard: не вдалося перевірити гілку $branch (код $rc) — зупиняю, щоб не стерти журнали"; exit 1; fi
  if ! git fetch --depth=1 origin "+$branch:refs/remotes/origin/$branch"; then
    echo "::error::guard: гілка $branch є, але завантажити її не вдалося — зупиняю, щоб не стерти журнали"; exit 1
  fi
  for spec in "$@"; do
    optional=0
    case "$spec" in \?*) optional=1; spec="${spec#\?}";; esac
    src="${spec%%:*}"; dst="${spec#*:}"
    mkdir -p "$(dirname "$dst")"
    if git show "origin/$branch:$src" > "$dst" 2>/dev/null && [ -s "$dst" ]; then
      cp "$dst" "$dst.restored"
      echo "guard: відновлено $src ($(wc -l < "$dst") рядків)"
    else
      rm -f "$dst" "$dst.restored"
      if [ $optional -eq 1 ]; then echo "guard: необов'язкового $src немає — пропускаю"
      else echo "::error::guard: у гілці $branch немає або порожній $src — зупиняю, щоб не стерти історію"; exit 1; fi
    fi
  done
  exit 0
fi

if [ "$cmd" = "check" ]; then
  old="$1"; new="$2"
  [ -f "$old" ] || { echo "guard: відновленого $old немає (перший запуск) — перевірку росту пропускаю"; exit 0; }
  [ -f "$new" ] || { echo "::error::guard: нового журналу $new немає — не публікую"; exit 1; }
  o=$(wc -l < "$old"); n=$(wc -l < "$new")
  if [ "$n" -lt "$o" ]; then echo "::error::guard: журнал $new зменшився ($o → $n рядків) — не публікую"; exit 1; fi
  echo "guard: $new — $o → $n рядків, ок"
  exit 0
fi

echo "usage: guard.sh restore <branch> <src>:<dst>... | check <old> <new>"; exit 2
