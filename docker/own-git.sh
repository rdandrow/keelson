#!/bin/sh
# The start of save-work.sh and restore-work.sh, which src/saved-work.ts puts it in front
# of. Both read and write an agent's files with Git, and Git runs programs that a
# repository's own config, hooks and attributes name. So they work through a repository of
# their own, which has none of those and only borrows the other's objects.
#
# Run by the image's static shell. Nothing here may depend on what the agent changed.
# shellcheck disable=SC3040 # busybox has it
set -euo pipefail
b=/opt/keelson/busybox
own=$($b mktemp -d)
trap '$b rm -rf "$own"' EXIT
export HOME="$own" XDG_CONFIG_HOME="$own" GIT_CONFIG_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME=keelson GIT_AUTHOR_EMAIL=keelson@localhost GIT_COMMITTER_NAME=keelson GIT_COMMITTER_EMAIL=keelson@localhost
say() {
	echo "keelson: $*" >&2
	exit 1
}
# Makes a repository at $1 that finds objects in $2 too. Its attributes outrank any in the
# files, so what goes in and comes out is each file's own bytes, through no filter.
fresh() {
	(
		unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
		git init --quiet --template= "$1"
		$b mkdir -p "$1/.git/info" "$1/.git/objects/info"
		echo '* -text -eol -filter -ident -working-tree-encoding' > "$1/.git/info/attributes"
		echo "$2" > "$1/.git/objects/info/alternates"
	)
}
