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
	git rev-list --no-walk --parents --stdin < "$own/unreached" > "$own/parents"
	$b awk '{ all[$1]; for (i = 2; i <= NF; i++) parent[$i] } END { for (c in all) if (!(c in parent)) print c }' "$own/parents" | $b sort > "$own/tips"
	: > "$own/cut"
	while [ -s "$own/tips" ]; do
		while read -r c; do
			# Git clears away old ones a part at a time, and what is left of one is no use. The
			# ones it was made on can still be whole.
			if ! git rev-list --objects "$c" "^$base" > /dev/null 2>&1; then
				echo "$c" >> "$own/cut"
			elif [ -n "$(git rev-list --max-count=1 "$c" "^$base" --not --all)" ]; then
				git update-ref "refs/keelson/lost/$c" "$c"
				echo "$c" >> "$own/lost"
			fi
		done < "$own/tips"
		$b awk 'FILENAME == ARGV[1] { cut[$1]; next } { all[$1]; if ($1 in cut) for (i = 2; i <= NF; i++) from[$i] } END { for (c in from) if (c in all) print c }' "$own/cut" "$own/parents" | $b sort > "$own/next"
		# Each is looked at once.
		$b touch "$own/tried"
		$b cat "$own/tips" >> "$own/tried"
		$b awk 'FILENAME == ARGV[1] { tried[$1]; next } !($1 in tried)' "$own/tried" "$own/next" > "$own/tips"
	done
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
# Names what Git ignores in this directory, as few names as can be: a directory with nothing
# else in it is one. Git can name what is in it as well. $1 goes in front of each, inside the
# quotes of one that Git quotes.
ignored() {
	git ls-files --others --ignored --exclude-standard --directory |
		in=$1 $b awk 'dir != "" && index($0, dir) == 1 { next } { dir = /\/$/ ? $0 : ""; if (/^"/) print "\"" ENVIRON["in"] substr($0, 2); else print ENVIRON["in"] $0 }'
}
# A file that a sparse checkout leaves out isn't there, and wasn't deleted. Puts those back
# into the index that add_all made, from $1, the repository's own. Not one whose place
# something else has now, a file where its directory was or the other way round: Git would
# drop that to make room. Names are compared without the quotes Git puts round some.
sparse() {
	GIT_INDEX_FILE=$1 git ls-files -t --stage | $b sed -n 's/^S //p' > "$own/sparse" || return 1
	git ls-files --stage > "$own/there" || return 1
	$b awk -F '\t' '
		{ name = $2; if (name ~ /^"/) name = substr(name, 2, length(name) - 2) }
		FILENAME == ARGV[1] { there[name]; while (sub(/\/[^\/]*$/, "", name)) above[name]; next }
		name in there || name in above { next }
		{ while (sub(/\/[^\/]*$/, "", name)) if (name in there) next; print }
	' "$own/there" "$own/sparse" | git update-index --index-info
}
: > "$own/inside"
# Whether the files in directory $1, and what is staged in its index $4, are those of commit
# $3, those Git ignores aside. $2 is where its repository is. Line endings and the like count as Git counts them, which runs
# nothing. A filter would, so a file that one changes counts as changed. What Git ignores
# there goes into the list of what is left out.
clean() { (
	r=$($b mktemp -d "$own/XXXXXX")
	fresh "$r" "$2/objects"
	[ ! -f "$2/info/exclude" ] || $b cat "$2/info/exclude" > "$r/.git/info/exclude"
	echo '* -filter' > "$r/.git/info/attributes"
	for f in "$4" "${4%/*}"/sharedindex.*; do
		[ ! -f "$f" ] || $b cat "$f" > "$r/.git/${f##*/}"
	done
	export GIT_DIR="$r/.git" GIT_WORK_TREE="$1" GIT_INDEX_FILE="$r/index"
	tree=$(git rev-parse "$3^{tree}") && [ "$(GIT_INDEX_FILE="$r/.git/index" git write-tree)" = "$tree" ] || exit 1
	cd "$1" && git read-tree "$3" && add_all && sparse "$r/.git/index" && [ "$(git write-tree)" = "$tree" ] || exit 1
	nested > "$r/nested"
	while IFS= read -r line; do
		p=${line#*	}
		[ ! -e "$p/.git" ] || same "$1/$p" "${line%% *}" || exit 1
	done < "$r/nested"
	ignored "${1#"$work"/}/" >> "$own/inside"
) 2> /dev/null; }
# The same for a repository inside another, which a stash is work in as well.
same() {
	d=$1/.git
	if [ -f "$d" ]; then
		d=$($b sed -n 's/^gitdir: //p' "$d")
		case $d in /*) ;; *) d=$1/$d ;; esac
	fi
	d=$($b realpath "$d" 2> /dev/null) && stash=$(git --git-dir="$d" for-each-ref refs/stash) && [ -z "$stash" ] && clean "$1" "$d" "$2" "$d/index"
}

# A second worktree in the checkout. Its commits are this repository's and are kept. One with
# nothing else in it is taken out of the copy and named. The longest path is first, so that
# one inside another is gone when that is looked at. One outside the checkout isn't in the
# copy, so what is in it can't be told. Its path can be from its place in the repository.
for meta in "$repo"/worktrees/*; do
	[ -f "$meta/gitdir" ] || continue
	p=$($b cat "$meta/gitdir"); p=${p%/.git}
	case $p in /*) ;; *) p=/workspace/.git/worktrees/${meta##*/}/$p ;; esac
	p=$(echo "$p" | $b awk -F / '{ n = 0; for (i = 2; i <= NF; i++) if ($i == "..") { if (n) n-- } else if ($i != "" && $i != ".") part[++n] = $i; for (i = 1; i <= n; i++) printf "/%s", part[i] }')
	real=
	case $p in /workspace/*)
		# One that was deleted holds nothing.
		real=$($b realpath "$work/${p#/workspace/}" 2> /dev/null) || continue
		;;
	esac
	case $real in "$work"/*) ;; *) say "$p is a second worktree outside /workspace, which can't be saved. Copy what you need out of it, then: git worktree remove --force <path>, or git worktree prune if it is gone" ;; esac
	p=$real
	[ ! -f "$p/.git" ] || echo "${#p} ${meta##*/} $p"
done | $b sort -rn > "$own/worktrees"
: > "$own/removed"
while read -r _ name p; do
	meta=$repo/worktrees/$name shown=${p#"$work"/}
	c=$(theirs --git-dir="$meta" rev-parse --quiet --verify 'HEAD^{commit}') || c=
	if [ -z "$c" ] || ! clean "$p" "$repo" "$c" "$meta/index"; then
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
[ ! -f "$own/index" ] || sparse "$own/index"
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
ignored '' > "$own/ignored"
$b cat "$own/inside" >> "$own/ignored"
$b cat "$own/removed"
echo "ignored $($b wc -l < "$own/ignored")"
$b head -n 100 "$own/ignored" | $b sed 's/^/left /'
printf 'bundle '
$b base64 -w 0 "$own/bundle"
echo
