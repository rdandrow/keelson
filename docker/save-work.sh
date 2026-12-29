#!/bin/sh
# Prints an instance's work: one line for each thing kept, and a Git bundle of it
# (plan step 1.8). src/saved-work.ts puts own-git.sh in front, runs it in a container made
# for it, with no network, on a copy of the agent's /workspace, and reads what it prints.
#   $1 the commit the instance started from  $2 the most bytes to print  $3 the copy
# shellcheck disable=SC2154,SC2016 # own and b are set in own-git.sh; $1 is for awk
base=$1 most=$2 work=$3
repo=$work/.git
[ -d "$repo" ] && [ ! -L "$repo" ] || say "there is no Git repository in its checkout"
# Reads their refs, with their config. No command given to it runs a program.
theirs() { git --git-dir="$repo" "$@"; }
fresh "$own/r" "$repo/objects"
export GIT_DIR="$own/r/.git" GIT_WORK_TREE="$work"
[ ! -f "$repo/shallow" ] || $b cat "$repo/shallow" > "$GIT_DIR/shallow"
[ ! -f "$repo/info/exclude" ] || $b cat "$repo/info/exclude" > "$GIT_DIR/info/exclude"
cd "$work" || exit
git cat-file -e "$base^{commit}" 2>/dev/null || say "the commit it started from is no longer in its repository"
theirs for-each-ref --format='%(objectname) %(refname)' refs/heads refs/tags > "$own/refs"
$b awk '{ print "create " $2 " " $1 }' "$own/refs" | git update-ref --stdin
at=$(theirs rev-parse --quiet --verify 'HEAD^{commit}' || true)
[ -z "$at" ] || git update-ref refs/keelson/head "$at"
head=$(theirs symbolic-ref --quiet HEAD || echo "$at")
commits=$(git rev-list --count --all "^$base")

# Every stash but the newest is only in the log of the stash's ref, oldest first.
if [ -f "$repo/logs/refs/stash" ]; then $b awk '{ print $2 }' "$repo/logs/refs/stash"; else theirs for-each-ref --format='%(objectname)' refs/stash; fi > "$own/stash"
while read -r c; do git update-ref "refs/keelson/stash/$c" "$c"; done < "$own/stash"

# Commits nothing leads to: after a reset, an amend, a branch or a stash that was deleted.
# All that are there are looked at, and not the reflogs, which the agent can clear. One the
# image came with, in its own /workspace, isn't the agent's: a moved base leaves the old one.
commits_in() { git --git-dir="$1" cat-file --batch-all-objects --batch-check='%(objecttype) %(objectname)' | $b awk '$1 == "commit" { print $2 }'; }
commits_in "$GIT_DIR" > "$own/all"
{ git rev-list --all; git rev-list "$base"; commits_in /workspace/.git; } > "$own/reached"
$b awk 'NR == FNR { seen[$1]; next } !($1 in seen)' "$own/reached" "$own/all" > "$own/unreached"
: > "$own/lost"
if [ -s "$own/unreached" ]; then
	git rev-list --no-walk --parents --stdin < "$own/unreached" | $b awk '{ all[$1]; for (i = 2; i <= NF; i++) parent[$i] } END { for (c in all) if (!(c in parent)) print c }' | $b sort > "$own/tips"
	while read -r c; do
		# Git clears away old ones a part at a time, and what is left of one is no use.
		if git rev-list --objects "$c" "^$base" > /dev/null 2>&1; then git update-ref "refs/keelson/lost/$c" "$c"; echo "$c" >> "$own/lost"; fi
	done < "$own/tips"
fi

# What is staged. During a merge there may be no one version of it to keep.
index=
if [ -f "$repo/index" ]; then
	$b cat "$repo/index" > "$own/index"
	index=$(GIT_INDEX_FILE="$own/index" git write-tree 2>/dev/null) || index=
fi

# The files: all that Git tracks or would add. From what is staged, so that a tracked file
# stays one when a pattern ignores it.
export GIT_INDEX_FILE="$own/files"
git read-tree "${index:-${at:-$base}}"
git -c advice.addEmbeddedRepo=false add --all .
files=$(git write-tree)
tree=$(git rev-parse "${at:-$base}^{tree}")

# A repository inside this one is only a commit's name in it. One that is as the base
# commit has it, a submodule, comes back with the base commit. Another can't be saved.
same() { (
	d=$1/.git
	if [ -f "$d" ]; then
		d=$($b sed -n 's/^gitdir: //p' "$d")
		case $d in /*) ;; *) d=$1/$d ;; esac
	fi
	$b rm -rf "$own/n"
	fresh "$own/n" "$($b realpath "$d")/objects"
	export GIT_DIR="$own/n/.git" GIT_WORK_TREE="$work/$1" GIT_INDEX_FILE="$own/n/index"
	cd "$1" && git read-tree "$2" && git add --all . && [ "$(git write-tree)" = "$(git rev-parse "$2^{tree}")" ]
) 2>/dev/null; }
git ls-files --stage | $b sed -n 's/^160000 //p' > "$own/nested"
while IFS= read -r line; do
	c=${line%% *}; p=${line#*	}
	case $p in '"'*) say "$p is a repository of its own, which can't be saved" ;; esac
	[ -e "$p/.git" ] || continue
	if [ "$(git rev-parse --quiet --verify "$base:$p" || true)" != "$c" ] || ! same "$p" "$c"; then
		say "$p is a repository of its own with work in it, which can't be saved"
	fi
done < "$own/nested"

keep() { c=$(git commit-tree -p "$base" -m "keelson: $1" "$2"); git update-ref "refs/keelson/$1" "$c"; echo "$1 $c"; }
keep files "$files" > "$own/out"
[ -z "$index" ] || keep index "$index" >> "$own/out"
git bundle create "$own/bundle" --all "^$base" 2> "$own/err" || { $b tail -n 1 "$own/err" >&2; exit 1; }
[ "$($b stat -c %s "$own/bundle")" -le "$most" ] || exit 77
$b cat "$own/out"
echo "head $head"
$b sed 's/^/ref /' "$own/refs"
$b sed 's/^/stash /' "$own/stash"
$b sed 's/^/lost /' "$own/lost"
echo "commits $commits"
if [ "$files" != "$tree" ] || [ "${index:-$tree}" != "$tree" ]; then echo changed; fi
if [ -z "$index" ]; then echo unfinished; fi
for f in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG rebase-merge rebase-apply; do
	if [ -e "$repo/$f" ]; then echo unfinished; fi
done
# As few names as can be: a directory with nothing else in it is one.
git ls-files --others --ignored --exclude-standard --directory > "$own/ignored"
echo "ignored $($b wc -l < "$own/ignored")"
$b head -n 100 "$own/ignored" | $b sed 's/^/left /'
printf 'bundle '
$b base64 -w 0 "$own/bundle"
echo
