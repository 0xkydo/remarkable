#!/bin/sh
# Installs the canonical skill (skills/remarkable/) into an agent's discovery path.
# It links or copies the same folder; nothing is rewritten per agent, so all of
# them read one skill and one contract.
#
#   ./install.sh --target repo          # <repo>/.agents/skills/remarkable   (Capy, Codex, Antigravity workspace)
#   ./install.sh --target codex         # ~/.agents/skills/remarkable        (Codex personal, Antigravity cross-tool)
#   ./install.sh --target antigravity   # ~/.gemini/config/skills/remarkable (Antigravity personal)
#   ./install.sh --target all
#   ./install.sh --target codex --copy  # copy instead of symlink (no live updates)
#   ./install.sh --target codex --uninstall
#
# Discovery paths are configuration examples from each agent's public docs; they
# can change, so pass --prefix <dir> when an agent looks somewhere else. Nothing
# outside the paths you name is touched. Kydo's own installs are never modified
# unless you point --prefix at them.
set -eu

self=$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")
skill=$(cd "$(dirname "$self")" && pwd)
repo=$(cd "$skill/../.." && pwd)

target=repo
mode=link
prefix=""
uninstall=0

while [ $# -gt 0 ]; do
  case "$1" in
    --target) target=$2; shift 2 ;;
    --copy) mode=copy; shift ;;
    --prefix) prefix=$2; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    --help|-h) sed -n '2,20p' "$self" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 3 ;;
  esac
done

destinations() {
  case "$target" in
    repo) printf '%s\n' "${prefix:-$repo/.agents/skills}/remarkable" ;;
    codex) printf '%s\n' "${prefix:-$HOME/.agents/skills}/remarkable" ;;
    antigravity) printf '%s\n' "${prefix:-$HOME/.gemini/config/skills}/remarkable" ;;
    all)
      if [ -n "$prefix" ]; then
        # one --prefix and three targets: keep them apart instead of colliding
        printf '%s\n' "$prefix/repo/remarkable" "$prefix/codex/remarkable" "$prefix/antigravity/remarkable"
      else
        destinations_one repo
        destinations_one codex
        destinations_one antigravity
      fi
      ;;
    *) printf 'unknown target: %s\n' "$target" >&2; exit 3 ;;
  esac
}

destinations_one() {
  saved=$target
  target=$1
  destinations
  target=$saved
}

install_one() {
  path=$1
  if [ "$uninstall" = "1" ]; then
    if [ -e "$path" ] || [ -L "$path" ]; then
      rm -rf "$path"
      printf 'removed   %s\n' "$path"
    else
      printf 'absent    %s\n' "$path"
    fi
    return
  fi
  mkdir -p "$(dirname "$path")"
  rm -rf "$path"
  if [ "$mode" = "copy" ]; then
    cp -R "$skill" "$path"
    printf 'copied    %s\n' "$path"
  else
    ln -s "$skill" "$path"
    printf 'linked    %s -> %s\n' "$path" "$skill"
  fi
  printf 'check     %s version\n' "$path/scripts/remarkable"
}

if [ "$target" = "all" ]; then
  for path in $(destinations); do install_one "$path"; done
else
  install_one "$(destinations)"
fi

if [ "$uninstall" = "0" ]; then
  printf '\nThe skill runs %s/scripts/remarkable, which finds the CLI at:\n' "$skill"
  printf '  $REMARKABLE_CLI, then PATH, then %s/packages/cli/dist/main.js\n' "$repo"
  printf 'Build it once with: pnpm install && pnpm build\n'
fi
