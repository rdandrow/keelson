#!/bin/sh
# Puts the guardrails back as the locked image (mounted at /keelson-built) has them.
# Run by the locked image's own busybox, never by the image's shell or tools: setup may have
# replaced those. Copies only when something differs, because Claude Code's binary is
# large and most refreshes don't run setup.
set -eu
b=/busybox
guardrails='etc/claude-code opt/keelson run/keelson usr/local/bin/claude'
# The archive holds each file's contents, owner, mode and time, and any file added.
# shellcheck disable=SC2086 # the list is meant to split into its paths
state() { $b tar -C "$1" -cf - $guardrails 2>/dev/null | $b sha256sum; }
if [ "$(state /)" != "$(state /keelson-built)" ]; then
	for path in $guardrails; do
		$b rm -rf "/$path"
		$b mkdir -p "/$($b dirname "$path")"
		$b cp -a "/keelson-built/$path" "/$path"
	done
fi
# A claude left earlier on the PATH would run in place of the one the build checked.
found=$(command -v claude || true)
if [ "$found" != /usr/local/bin/claude ]; then
	echo "keelson: claude on the image's PATH is ${found:-missing}, not the one the build checked" >&2
	exit 1
fi
