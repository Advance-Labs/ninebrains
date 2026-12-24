#!/usr/bin/env bash
# Removes clean worktrees whose pushed branch was merged or deleted upstream.
# `git worktree remove` refuses dirty ones, and a worktree with a live tmux session is left alone.
set -uo pipefail
root=${1:-$HOME}
sessions=$(tmux -L ninebrains list-panes -a -F '#{session_name} #{pane_current_path}' 2>/dev/null || true)

find "$root" -maxdepth 4 -name node_modules -prune -o -name .git -type d -print 2>/dev/null |
  while IFS= read -r git_dir; do
    repo=${git_dir%/.git}
    git -C "$repo" fetch --prune --quiet origin 2>/dev/null || true
    default=$(git -C "$repo" symbolic-ref -q refs/remotes/origin/HEAD || true)
    path=''
    main=1
    git -C "$repo" worktree list --porcelain | while IFS= read -r line; do
      case "$line" in
        'worktree '*) path=${line#worktree } ;;
        'branch refs/heads/'*)
          branch=${line#branch refs/heads/}
          # Only a branch that was pushed under its own name; a new local branch is never "merged".
          [ "$(git -C "$repo" config "branch.$branch.merge")" = "refs/heads/$branch" ] || continue
          [ "$main" = 0 ] || continue
          if git -C "$repo" rev-parse -q --verify "$branch@{upstream}" >/dev/null 2>&1; then
            git -C "$repo" merge-base --is-ancestor "$branch" "${default:-none}" 2>/dev/null || continue
          fi
          case "$sessions" in *"${path##*/}"*) continue ;; esac
          git -C "$repo" worktree remove "$path" && echo "removed $path ($branch)"
          ;;
        '') main=0 ;;
      esac
    done
  done
