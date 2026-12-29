#!/bin/sh
# Prints an instance's work: one line for each thing kept, and a Git bundle of it
# (plan step 1.8). src/saved-work.ts puts own-git.sh in front, runs it in a container made
# for it, with no network, on a copy of the agent's /workspace, and reads what it prints.
#   $1 the commit the instance started from  $2 the most bytes to print  $3 the copy
# shellcheck disable=SC2154,SC2016,SC2030,SC2031 # own and b are set in own-git.sh; $1 is for
# awk; `clean` sets GIT_DIR for itself only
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
$b awk 'NR == FNR { seen[$1]; next } !($1 in seen)' "$own/reached" "$own/all" > "$own/unread"
: > "$own/unreached"
# Nor are the two that `keep` makes below, which a restore brings into the next instance.
if [ -s "$own/unread" ]; then
	git log --no-walk --stdin --format='%H %ae %s' < "$own/unread" | $b awk '!($2 == "keelson@localhost" && $3 == "keelson:" && ($4 == "files" || $4 == "index") && NF == 4) { print $1 }' > "$own/unreached"
fi
: > "$own/lost"
if [ -s "$own/unreached" ]; then
	git rev-list --no-walk --parents --stdin < "$own/unreached" | $b awk '{ all[$1]; for (i = 2; i <= NF; i++) parent[$i] } END { for (c in all) if (!(c in parent)) print c }' | $b sort > "$own/tips"
	while read -r c; do
		# Git clears away old ones a part at a time, and what is left of one is no use.
		if git rev-list --objects "$c" "^$base" > /dev/null 2>&1; then git update-ref "refs/keelson/lost/$c" "$c"; echo "$c" >> "$own/lost"; fi
	done < "$own/tips"
fi

# What is staged. During a merge there may be no one version of it to keep. An index can be
# in two files, the second named in the first.
index='' unmerged=''
if [ -f "$repo/index" ]; then
	$b cat "$repo/index" > "$own/index"
	for shared in "$repo"/sharedindex.*; do
		[ ! -f "$shared" ] || $b cat "$shared" > "$GIT_DIR/${shared##*/}"
	done
	unmerged=$(GIT_INDEX_FILE="$own/index" git ls-files --unmerged)
	[ -n "$unmerged" ] || index=$(GIT_INDEX_FILE="$own/index" git write-tree) || say "what is staged in it can't be read"
fi

# A repository inside this one is only a commit's name in it: "<commit> <stage>\t<path>".
nested() { git -c core.quotePath=false ls-files --stage | $b sed -n 's/^160000 //p'; }
# Adds all that is in this directory to the index. Git runs `git status` in a repository
# that is in the index already, with that one's own config, which names programs. So those
# leave it first: then Git only reads which commit each is at. One whose .git is gone is
# a directory like any other, and Git would pass over its files without a word.
add_all() {
	names=$($b mktemp "$own/XXXXXX")
	nested > "$names" || return 1
	while IFS= read -r line; do
		p=${line#*	}
		case $p in '"'*) say "$p is a repository of its own, which can't be saved" ;; esac
		# An empty directory is a submodule that was never checked out.
		[ -n "$($b ls -A "./$p" 2> /dev/null || true)" ] || continue
		git update-index --force-remove -- "$p" || return 1
	done < "$names"
	git -c advice.addEmbeddedRepo=false add --all . || return 1
	# One that a pattern ignores wasn't added again.
	while IFS= read -r line; do
		c=${line%% *}; p=${line#*	}
		[ -e "$p/.git" ] && [ -z "$(git --literal-pathspecs ls-files -- "$p")" ] || continue
		git update-index --add --cacheinfo "160000,$c,$p" || return 1
	done < "$names"
	# A repository Git can't read here, because its .git is broken or names a place that isn't
	# in the copy, has had its files added as this one's.
	$b find . -path ./.git -prune -o -name .git -prune -print > "$names" || return 1
	while IFS= read -r p; do
		p=${p#./}; p=${p%/.git}
		# All of the list is read: a reader that stops early makes Git fail, which looks like none.
		added=$(git --literal-pathspecs ls-files --stage -- "$p" | $b awk '!/^160000 / { n++ } END { print n + 0 }') || return 1
		[ "$added" = 0 ] || say "$p is a repository of its own that Git can't read, which can't be saved"
	done < "$names"
}
# Whether the files in directory $1 are those of commit $3, those Git ignores aside. $2 is
# where its repository is. Line endings and the like count as Git counts them, which runs
# nothing. A filter would, so a file that one changes counts as changed.
clean() { (
	r=$($b mktemp -d "$own/XXXXXX")
	fresh "$r" "$2/objects"
	[ ! -f "$2/info/exclude" ] || $b cat "$2/info/exclude" > "$r/.git/info/exclude"
	echo '* -filter' > "$r/.git/info/attributes"
	export GIT_DIR="$r/.git" GIT_WORK_TREE="$1" GIT_INDEX_FILE="$r/index"
	cd "$1" && git read-tree "$3" && add_all && [ "$(git write-tree)" = "$(git rev-parse "$3^{tree}")" ] || exit 1
	nested > "$r/nested"
	while IFS= read -r line; do
		p=${line#*	}
		[ ! -e "$p/.git" ] || same "$1/$p" "${line%% *}" || exit 1
	done < "$r/nested"
) 2> /dev/null; }
# The same for a repository inside another.
same() {
	d=$1/.git
	if [ -f "$d" ]; then
		d=$($b sed -n 's/^gitdir: //p' "$d")
		case $d in /*) ;; *) d=$1/$d ;; esac
	fi
	d=$($b realpath "$d" 2> /dev/null) && clean "$1" "$d" "$2"
}

# A second worktree in the checkout. Its commits are this repository's and are kept. One with
# nothing else in it is taken out of the copy and named. The longest path is first, so that
# one inside another is gone when that is looked at.
for meta in "$repo"/worktrees/*; do
	[ -f "$meta/gitdir" ] || continue
	p=$($b cat "$meta/gitdir"); p=${p%/.git}
	case $p in
	/workspace/*) p=$work/${p#/workspace/} ;;
	/*) continue ;;
	*) p=$meta/$p ;;
	esac
	p=$($b realpath "$p" 2> /dev/null) || continue
	case $p in "$work"/*) ;; *) continue ;; esac
	[ ! -f "$p/.git" ] || echo "${#p} ${meta##*/} $p"
done | $b sort -rn > "$own/worktrees"
: > "$own/removed"
while read -r _ name p; do
	meta=$repo/worktrees/$name shown=${p#"$work"/}
	c=$(theirs --git-dir="$meta" rev-parse --quiet --verify 'HEAD^{commit}') || c=
	staged=
	if [ -f "$meta/index" ]; then
		$b cat "$meta/index" > "$own/staged"
		for shared in "$meta"/sharedindex.*; do
			[ ! -f "$shared" ] || $b cat "$shared" > "$GIT_DIR/${shared##*/}"
		done
		staged=$(GIT_INDEX_FILE="$own/staged" git write-tree 2> /dev/null) || staged=
	fi
	if [ -z "$c" ] || [ "$staged" != "$(git rev-parse "$c^{tree}")" ] || ! clean "$p" "$repo" "$c"; then
		say "$shown is a second worktree with work in it that isn't committed, or files that a filter changes, which can't be saved"
	fi
	$b rm -rf "$p"
	echo "worktree $shown" >> "$own/removed"
done < "$own/worktrees"

# The files: all that Git tracks or would add. From what is staged, so that a tracked file
# stays one when a pattern ignores it.
export GIT_INDEX_FILE="$own/files"
git read-tree "${index:-${at:-$base}}"
add_all
files=$(git write-tree)
tree=$(git rev-parse "${at:-$base}^{tree}")

# One that is as the base commit has it, a submodule, comes back with the base commit.
# Another repository can't be saved.
nested > "$own/nested"
while IFS= read -r line; do
	c=${line%% *}; p=${line#*	}
	[ -e "$p/.git" ] || continue
	if [ "$(git rev-parse --quiet --verify "$base:$p" || true)" != "$c" ] || ! same "$work/$p" "$c"; then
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
if [ -n "$unmerged" ]; then echo unfinished; fi
for f in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG rebase-merge rebase-apply; do
	if [ -e "$repo/$f" ]; then echo unfinished; fi
done
# As few names as can be: a directory with nothing else in it is one. Git can name what is in
# it as well.
git ls-files --others --ignored --exclude-standard --directory | $b awk 'dir != "" && index($0, dir) == 1 { next } { dir = /\/$/ ? $0 : ""; print }' > "$own/ignored"
$b cat "$own/removed"
echo "ignored $($b wc -l < "$own/ignored")"
$b head -n 100 "$own/ignored" | $b sed 's/^/left /'
printf 'bundle '
$b base64 -w 0 "$own/bundle"
echo
