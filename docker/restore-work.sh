#!/bin/sh
# Puts work that save-work.sh printed into a new instance (plan step 1.8). src/saved-work.ts
# puts own-git.sh in front and runs it in the agent's container before anything of the
# agent's has run there. On its input: the saved lines, an empty line, and the bundle.
#   $1 the commit both instances started from  $2 this instance's work branch
#   $3 the saved instance's work branch, whose place this one's takes
# shellcheck disable=SC2154 # own and b are set in own-git.sh
base=$1 branch=refs/heads/$2 was=refs/heads/$3
cd /workspace || exit
: > "$own/lines"
while IFS= read -r line; do
	[ -n "$line" ] || break
	echo "$line" >> "$own/lines"
done
$b base64 -d > "$own/bundle"
git bundle unbundle "$own/bundle" > /dev/null

# The saved branches and tags are all there were: one the agent deleted or renamed doesn't
# come back, nor stand in the way of another's name. One can be a link to another.
git update-ref --no-deref HEAD "$base"
git for-each-ref --format='delete %(refname)' refs/heads refs/tags | git update-ref --no-deref --stdin

files='' index='' head=''
while read -r kind value name; do
	case $kind in
	files) files=$value ;;
	index) index=$value ;;
	head) head=$value ;;
	ref)
		[ "$name" != "$was" ] || name=$branch
		git update-ref "$name" "$value"
		;;
	# The oldest is first, so the newest ends on top.
	stash) git stash store -m "$(git log -1 --format=%s "$value")" "$value" ;;
	lost) git update-ref "refs/keelson/lost/$value" "$value" ;;
	esac
done < "$own/lines"
case $head in
"$was") git symbolic-ref HEAD "$branch" ;;
refs/*) git symbolic-ref HEAD "$head" ;;
*) git update-ref --no-deref HEAD "$head" ;;
esac

# From the files as they are, so that one the agent deleted goes and one setup changed is
# as the agent had it. Files Git ignores stay as setup made them.
fresh "$own/r" /workspace/.git/objects
[ ! -f .git/shallow ] || $b cp .git/shallow "$own/r/.git/shallow"
[ ! -f .git/info/exclude ] || $b cp .git/info/exclude "$own/r/.git/info/exclude"
(
	export GIT_DIR="$own/r/.git" GIT_WORK_TREE=/workspace
	git read-tree "$base"
	git add --all .
	git read-tree --reset -u "$files^{tree}"
)
if [ -n "$index" ]; then
	git read-tree "$index^{tree}"
else
	git read-tree HEAD 2> /dev/null || git read-tree --empty
fi
