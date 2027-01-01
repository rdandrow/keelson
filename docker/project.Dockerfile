# A project's image: what the agent's container runs (plan step 1.2).
# `keelson build` runs this with a build context it writes (managed-settings.json,
# seed-plugins.sh, setup.sh; see src/image.ts) and the build arguments below. It
# isn't meant to be run by hand.
#
# The digest pins the tools and toolbox stages. Dependabot bumps it (.github/dependabot.yml).

# The project's base image, by digest. keelson build always names one.
ARG BASE=scratch
# Where the app's code comes from: "git" (cloned at SOURCE, a URL ending in
# #<commit>) or "directory" (the commit checked out in a checkout on the builder's
# machine, whose .git directory is the build context named "app").
ARG SOURCE_KIND=git

# These run on the machine's own platform whatever platform is being built, so nothing
# in them is emulated.
FROM --platform=$BUILDPLATFORM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS builder

# The static tools that stay in the image, so they are the ones for the image's own
# platform and not the builder's. apt checks the package as it does any other.
FROM builder AS toolbox-package
ARG TARGETARCH
WORKDIR /package
RUN dpkg --add-architecture "$TARGETARCH" \
	&& apt-get update \
	&& apt-get download "busybox-static:$TARGETARCH" \
	&& dpkg-deb --extract busybox-static_*.deb /package/files
FROM scratch AS toolbox
COPY --from=toolbox-package /package/files/bin/busybox /busybox

# The relay that carries gh's socket to the keeper (relay.c). It is built for the image's
# own platform, on that platform, and static: a project's base image may hold any C
# library. musl's, because a static glibc can't look a name up.
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS relay
RUN apt-get update \
	&& apt-get install -y --no-install-recommends musl-tools \
	&& rm -rf /var/lib/apt/lists/*
COPY relay.c /keelson/relay.c
RUN musl-gcc -static -Os -Wall -Wextra -Werror -o /relay /keelson/relay.c

# Its output is the same files for every platform, apart from which Claude Code binary
# is handed on.
FROM builder AS tools
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl git gnupg \
	&& rm -rf /var/lib/apt/lists/*
ARG BUILDARCH
ARG TARGETARCH
ARG RUNTIME_VERSION
ARG RUNTIME_SHA256_AMD64
ARG RUNTIME_SHA256_ARM64
ARG SIGNER_FINGERPRINT
WORKDIR /download
COPY fetch-runtime.sh /keelson/fetch-runtime.sh
RUN sh /keelson/fetch-runtime.sh
# Installs the manifest's plugins into /seed, each marketplace at the commit the
# lock file records.
COPY seed-plugins.sh /keelson/seed-plugins.sh
RUN sh /keelson/seed-plugins.sh

# Fails here, with the reason, on a base image Claude Code can't run on (it needs
# glibc) or one without Git. The binary is only lent to this step: it goes into the
# image at the end.
FROM ${BASE} AS runtime
RUN --mount=type=bind,from=tools,source=/claude-target,target=/usr/local/bin/claude \
	claude --version && git --version

FROM runtime AS source-git
ARG SOURCE
ADD --keep-git-dir=true ${SOURCE} /workspace

# A clone of the checkout's own repository, so the image holds the commit that is
# checked out and nothing else from the directory: no untracked or ignored file, and
# no change that isn't committed. Git won't read a repository another user owns
# unless a global setting allows it, so one is given for this command only. The
# clone's origin is then the project's repository, as in the other stage.
FROM runtime AS source-directory
ARG ORIGIN
RUN --mount=type=bind,from=app,target=/keelson-source.git \
	printf '[safe]\n\tdirectory = *\n' > /tmp/keelson-gitconfig \
	&& GIT_CONFIG_GLOBAL=/tmp/keelson-gitconfig git clone --quiet --depth 1 file:///keelson-source.git /workspace \
	&& rm /tmp/keelson-gitconfig \
	&& git -C /workspace remote set-url origin "${ORIGIN}"
# A submodule's files aren't in the checkout's .git in a form a clone takes, so the
# image would hold an empty directory in its place and say nothing.
RUN submodules=$(git -C /workspace ls-files --stage | sed -n 's/^160000 [^\t]*\t//p' | tr '\n' ' '); \
	if [ -n "$submodules" ]; then \
		echo "keelson: the repository has submodules (${submodules% }), which --source can't build" >&2; \
		exit 1; \
	fi

FROM source-${SOURCE_KIND}
WORKDIR /workspace
COPY --chown=0:0 --chmod=0755 setup.sh /opt/keelson/setup.sh
RUN /opt/keelson/setup.sh

# The guardrails go in after setup, over a clean directory. Setup runs as root, and
# with it every install script of every dependency: put in earlier, the settings, the
# plugins and the binary could be changed by any of them. (Root can still change the
# rest of the image: docs/threat-model.md.)
#
# The directories are made first, with their mode stated: a COPY that makes one gives
# it the file's mode, which no user but root can then look inside, and Claude Code
# carries on without managed settings it can't read (docs/runtime-claude-code.md,
# section 2). The tools come from the toolbox stage, static and named by path: setup
# could have replaced the image's own rm, or its shell.
RUN --mount=type=bind,from=toolbox,source=/busybox,target=/busybox \
	["/busybox", "sh", "-euc", "b=/busybox; d='/etc/claude-code /opt/keelson /opt/keelson/gh /run/keelson'; $b rm -rf $d /usr/local/bin/claude; $b mkdir -p $d; $b chmod 0755 $d"]
COPY --from=tools --chown=0:0 /claude-target /usr/local/bin/claude
COPY --from=tools --chown=0:0 /seed /opt/keelson/plugins
COPY --chown=0:0 --chmod=0644 managed-settings.json /etc/claude-code/managed-settings.json
# The setup commands stay in the image so `up` can run them again when one of
# image.setup_inputs changed (plan step 1.3).
COPY --chown=0:0 --chmod=0755 setup.sh /opt/keelson/setup.sh
# So do tools setup can't have replaced, for putting all of this back after it
# (refresh.Dockerfile). Kept here so that `up` needs no other image.
COPY --from=toolbox --chown=0:0 --chmod=0755 /busybox /opt/keelson/busybox
# What takes `gh` to the broker: the relay, which is the container's first process and
# listens in /run/keelson, and gh's settings, which name its socket (plan step 1.5).
COPY --from=relay --chown=0:0 --chmod=0755 /relay /opt/keelson/relay
COPY --chown=0:0 --chmod=0644 gh-config.yml /opt/keelson/gh/config.yml
# A claude left earlier on the PATH would run in place of the one checked above.
RUN --mount=type=bind,from=toolbox,source=/busybox,target=/busybox \
	["/busybox", "sh", "-euc", "c=$(command -v claude); if [ \"$c\" != /usr/local/bin/claude ]; then echo \"keelson: claude on the image's PATH is $c, not the one the build checked\" >&2; exit 1; fi"]
