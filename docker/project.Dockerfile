# A project's image: what the agent's container runs (plan step 1.2).
# `keelson build` runs this with a build context it writes (managed-settings.json,
# seed-plugins.sh, setup.sh; see src/image.ts) and the build arguments below. It
# isn't meant to be run by hand.
#
# The digest pins the tools stage. Dependabot bumps it (.github/dependabot.yml).

# The project's base image, by digest. keelson build always names one.
ARG BASE=scratch
# Where the app's code comes from: "git" (cloned at SOURCE, a URL ending in
# #<commit>) or "directory" (the build context named "app").
ARG SOURCE_KIND=git

# Runs on the machine's own platform whatever platform is being built, so nothing
# here is emulated. Its output is the same files for every platform, apart from
# which Claude Code binary is handed on.
FROM --platform=$BUILDPLATFORM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS tools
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

FROM ${BASE} AS runtime
COPY --from=tools --chown=0:0 /claude-target /usr/local/bin/claude
COPY --from=tools --chown=0:0 /seed /opt/keelson/plugins
# The directory is made first, with its mode stated: a COPY that makes it gives it the
# file's mode, which no user but root can then look inside, and Claude Code carries on
# without managed settings it can't read (docs/runtime-claude-code.md, section 2).
RUN mkdir -p /etc/claude-code && chmod 0755 /etc/claude-code
COPY --chown=0:0 --chmod=0644 managed-settings.json /etc/claude-code/managed-settings.json
# Fails here, with the reason, on a base image Claude Code can't run on (it needs
# glibc) or one without Git.
RUN claude --version && git --version

FROM runtime AS source-git
ARG SOURCE
ADD --keep-git-dir=true ${SOURCE} /workspace

# keelson.lock is left out: it names this image's digest, so an image that held it
# would change with every build of an unchanged directory.
FROM runtime AS source-directory
COPY --from=app --exclude=**/keelson.lock / /workspace

FROM source-${SOURCE_KIND}
WORKDIR /workspace
# The manifest's image.setup commands. Kept in the image so `up` can run them again
# when one of image.setup_inputs changed (plan step 1.3).
COPY --chown=0:0 --chmod=0755 setup.sh /opt/keelson/setup.sh
RUN /opt/keelson/setup.sh
