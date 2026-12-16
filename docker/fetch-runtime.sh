#!/bin/sh
# Downloads Claude Code for the build's own platform and the image's, and checks
# each binary before anything runs it (plan step 1.2). Run by docker/project.Dockerfile
# in its tools stage, with these variables set from its build arguments:
#   RUNTIME_VERSION       the exact version, such as 2.1.332
#   RUNTIME_SHA256_AMD64  the checksums keelson.lock records for that version
#   RUNTIME_SHA256_ARM64
#   SIGNER_FINGERPRINT           the fingerprint of the publisher's release signing key
#   BUILDARCH, TARGETARCH amd64 or arm64
#
# Two checks, and both must hold: the release's checksum list is signed by the key
# with that fingerprint, not revoked or expired, and it lists the checksums the lock file records. So a
# changed binary, a changed list and a lock file edited to match a changed binary
# each stop the build.
set -eu

releases="https://downloads.claude.ai/claude-code-releases/${RUNTIME_VERSION}"

curl -fsSL https://downloads.claude.ai/keys/claude-code.asc -o key.asc
gpg --batch --quiet --import key.asc
imported=$(gpg --batch --with-colons --fingerprint | awk -F: '$1 == "fpr" { print $10; exit }')
if [ "$imported" != "$SIGNER_FINGERPRINT" ]; then
	echo "keelson: the signing key that was downloaded is $imported, not $SIGNER_FINGERPRINT" >&2
	exit 1
fi

curl -fsSL "$releases/manifest.json" -o manifest.json
curl -fsSL "$releases/manifest.json.sig" -o manifest.json.sig
# gpg prints VALIDSIG, and exits 0, for a revoked or expired key's signature too. What
# tells them apart is the line before it: GOODSIG, or REVKEYSIG, EXPKEYSIG or EXPSIG.
# Both lines must hold for the same signature, since a file can carry several.
if ! gpg --batch --status-fd 1 --verify manifest.json.sig manifest.json 2>/dev/null |
	awk -v signer="$SIGNER_FINGERPRINT" '
		$1 != "[GNUPG:]" { next }
		$2 == "NEWSIG" || $2 ~ /^(BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG)$/ { good = 0 }
		$2 == "GOODSIG" { good = 1 }
		$2 == "VALIDSIG" && $3 == signer && good { found = 1 }
		END { exit !found }
	'; then
	echo "keelson: the checksum list for Claude Code ${RUNTIME_VERSION} isn't signed by ${SIGNER_FINGERPRINT}, or that key was revoked or has expired" >&2
	exit 1
fi

for arch in "$BUILDARCH" "$TARGETARCH"; do
	case "$arch" in
		amd64) platform=linux-x64 sum="$RUNTIME_SHA256_AMD64" ;;
		arm64) platform=linux-arm64 sum="$RUNTIME_SHA256_ARM64" ;;
		*)
			echo "keelson: no Claude Code build for $arch" >&2
			exit 1
			;;
	esac
	# The signed list must name this checksum for this platform. The list is JSON
	# with one platform to an object; flattening it puts each object on one line.
	if ! tr -d ' \n' < manifest.json | grep -q "\"$platform\":{[^{}]*\"checksum\":\"$sum\""; then
		echo "keelson: the signed checksum list doesn't give $sum for $platform" >&2
		exit 1
	fi
	if [ ! -f "claude-$arch" ]; then
		curl -fsSL "$releases/$platform/claude" -o "claude-$arch"
	fi
	echo "$sum  claude-$arch" | sha256sum -c - >&2
	chmod 0755 "claude-$arch"
done

cp "claude-$TARGETARCH" /claude-target
cp "claude-$BUILDARCH" /usr/local/bin/claude
