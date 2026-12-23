#!/bin/sh
# Moves /workspace from the commit in the project's image to the one in /keelson-next,
# and runs setup again if it has to. Run as root by refresh.Dockerfile, before any
# agent has touched the image.
set -eu
cd /workspace
old=$(git rev-parse HEAD)
git fetch --quiet --depth 1 file:///keelson-next HEAD
new=$(git rev-parse FETCH_HEAD)

# A submodule's files aren't fetched above: the instance would get an empty directory,
# or the old commit's files, and nothing would say so.
submodules=$(git ls-tree -r "$new" | sed -n 's/^160000 [^	]*	//p' | tr '\n' ' ')
if [ -n "$submodules" ] && [ "$old" != "$new" ]; then
	echo "keelson: the base branch moved and has submodules (${submodules% }), which up can't bring in. Run keelson build again" >&2
	exit 1
fi

rerun=
while IFS= read -r input; do
	# The file's (or directory's) contents, as Git names them, at each commit. One lookup
	# answers both questions: is it there, and did it change.
	was=$(git rev-parse --verify --quiet "$old:$input" || true)
	is=$(git rev-parse --verify --quiet "$new:$input" || true)
	if [ -z "$was$is" ]; then
		echo "keelson: image.setup_inputs names $input, which isn't in the repository" >&2
		exit 1
	fi
	[ "$was" = "$is" ] || rerun=1
done < /keelson-refresh/setup-inputs
# What setup changed in a tracked file is undone by the checkout below, so setup has to
# make the change again.
git diff --quiet HEAD -- || rerun=1

git reset --quiet --hard "$new"
# What else pointed at the old commit would make it look like work of the agent's:
# `down` counts commits that the new one doesn't lead to, and a shallow one leads to none.
git for-each-ref --format='%(refname)' refs/remotes | while IFS= read -r ref; do git update-ref "$ref" "$new"; done
git tag --list | while IFS= read -r tag; do
	[ "$(git rev-parse "refs/tags/$tag^{commit}")" = "$new" ] || git tag --delete "$tag" > /dev/null
done
if [ -n "$rerun" ]; then
	echo "keelson: running setup again"
	/opt/keelson/setup.sh
fi
