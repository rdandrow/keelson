# An instance's own image, when the base branch has moved since the project's image
# was built (plan step 1.3): the locked image, with the new commit checked out and,
# when a file in image.setup_inputs changed, setup run again. `keelson up` builds it
# and `keelson down` removes it. src/refresh.ts writes the build context: refresh.sh,
# restore.sh and setup-inputs.
#
# The digest pins the tools stage. Dependabot bumps it (.github/dependabot.yml).

# The project's image, by the lock file's digest.
ARG IMAGE=scratch
# As in project.Dockerfile: "git" or "directory".
ARG SOURCE_KIND=git

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS tools
RUN apt-get update \
	&& apt-get install -y --no-install-recommends busybox-static \
	&& rm -rf /var/lib/apt/lists/*

FROM ${IMAGE} AS built

FROM built AS source-git
ARG SOURCE
ADD --keep-git-dir=true ${SOURCE} /keelson-next

# A clone of the commit checked out in a checkout on the owner's machine, and nothing
# else from it: see project.Dockerfile.
FROM built AS source-directory
RUN --mount=type=bind,from=app,target=/keelson-source.git \
	printf '[safe]\n\tdirectory = *\n' > /tmp/keelson-gitconfig \
	&& GIT_CONFIG_GLOBAL=/tmp/keelson-gitconfig git clone --quiet --depth 1 file:///keelson-source.git /keelson-next

FROM source-${SOURCE_KIND} AS next

FROM built
WORKDIR /workspace
RUN --mount=type=bind,from=next,source=/keelson-next,target=/keelson-next \
	--mount=type=bind,source=.,target=/keelson-refresh \
	sh /keelson-refresh/refresh.sh
# Setup ran as root, so the guardrails are put back from the locked image, with a
# shell and tools setup can't have replaced.
RUN --mount=type=bind,from=built,target=/keelson-built \
	--mount=type=bind,from=tools,source=/bin/busybox,target=/busybox \
	--mount=type=bind,source=.,target=/keelson-refresh \
	["/busybox", "sh", "/keelson-refresh/restore.sh"]
