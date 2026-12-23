# Lock file (`keelson.lock`): spec v0

`keelson build` writes `keelson.lock` next to the manifest, and the project commits
it. It records what the manifest resolved to when the image was built, so that `up`
runs exactly that: two people at the same commit get the same instance (plan steps
1.2 and 7.4). The manifest says what a project wants (`node:24-bookworm`, a plugin
marketplace); the lock file says what that was on the day of the build (a digest, a
commit).

The fields are defined by [`schemas/lock.v0.schema.json`](../schemas/lock.v0.schema.json),
and this page describes them. The file is JSON. Nobody edits it by hand: a change to
it is a rebuild.

```json
{
  "version": 0,
  "keelson": "0.1.0",
  "source": {
    "repo": "https://github.com/<owner>/<repo>",
    "commit": "21c770daebd533c21b7f30b3dbe57e3e97073e08"
  },
  "base": {
    "image": "node:24-bookworm",
    "digest": "sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624"
  },
  "runtime": {
    "name": "claude-code",
    "version": "2.1.332",
    "sha256": {
      "linux/amd64": "a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026",
      "linux/arm64": "50c305fcb8912851ce774429131d94ed6f84edbe3d8d0ed7a59dade5d893acc0"
    }
  },
  "marketplaces": [
    {
      "github": "rdandrow/agent-skills-kit",
      "commit": "311aec19a5a88b830fe52efb2cae4b15abb39909"
    }
  ],
  "image": {
    "linux/amd64": "sha256:00228ea90bb0ae319f63a9a87dfc743c558f8f66fdcb6d84e850aaacec262e1a",
    "linux/arm64": "sha256:35b650628c3d3daf58915fbdbfa7815f64572e5d146336dcf0b18697cd97313f"
  },
  "keeper": {
    "linux/amd64": "sha256:9f0c1d2e3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d",
    "linux/arm64": "sha256:1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b"
  }
}
```

## Fields

Every field is required, and an unknown field is an error. "Read by" names the plan
steps (`docs/plans/keelson-v1.md`) that use the field.

| Field | Read by | Notes |
|---|---|---|
| `version` | all | The lock file schema version: `0`. Keelson refuses versions it doesn't know |
| `keelson` | 7.4 | The Keelson version that built the image |
| `source.repo` | 1.3 | The manifest's `project.repo` at the build. `up` refuses a lock file for another one |
| `source.commit` | 1.3 | The commit of the app's code in the image. When the base branch has moved past it, `up` compares the manifest's `image.setup_inputs` at the two commits to decide whether setup runs again (`docs/architecture.md`, **The image an instance starts from**). With `--source` it is the commit that was checked out (the build stops if that changed between two platforms), which `project.repo` may not have yet |
| `base.image` | 1.2, 1.3 | The manifest's `image.base` at the build. A later build keeps `base.digest` while this still matches the manifest, and `up` refuses a lock file for another one |
| `base.digest` | 1.2 | What `base.image` resolved to: the digest of the image, or of its list of images when it has one for each platform |
| `runtime.name` | 1.2 | The manifest's `runtime` |
| `runtime.version` | 1.2, 7.4 | The exact Claude Code version in the image. Keelson names it, not the project (see **What a build resolves**) |
| `runtime.sha256.linux/amd64`, `runtime.sha256.linux/arm64` | 1.2 | The checksum of that version's binary for each platform, from its publisher's signed list. The build stops if the binary it downloads doesn't match |
| `marketplaces[].github` | 1.2, 1.3 | A plugin marketplace from the manifest's `agent.plugins.marketplaces` |
| `marketplaces[].commit` | 1.2, 7.4 | The commit that marketplace was installed at. A plugin kept in its marketplace's repository is at this commit too |
| `image.linux/amd64`, `image.linux/arm64` | 1.3 | The built image's digest for each platform that was built, at least one. `up` runs the one for its machine by digest, never by tag |
| `keeper.linux/amd64`, `keeper.linux/arm64` | 1.3 | The same for the keeper's image (`docs/architecture.md`) |

A digest is `sha256:` and 64 lowercase hex digits. A commit is 40 lowercase hex
digits. A checksum is 64.

## Checking a lock file

Every command that reads a lock file checks it first and refuses an invalid one:

1. The file reads one way, by the rules the manifest is read by
   (`docs/manifest.md`): no key appears twice, no tag is unknown, and no
   alias is without its anchor.
2. `version` is a lock file version this Keelson reads. If it isn't, nothing else is
   checked.
3. Every field matches the schema.

## What a build resolves

- **The base image** to a digest, once. A later build uses the lock file's digest
  while the manifest still names the same `image.base`, so a rebuild doesn't pick up
  a new base by accident. `keelson build --update` resolves it again.
- **Each marketplace** to the commit at the head of its default branch, once, and
  then the same way: kept until `--update`.
- **The app's code** to the head of the manifest's `project.base_branch`, at every
  build.
- **Claude Code** to the version this Keelson was checked against
  (`docs/runtime-claude-code.md`). A project can't choose another: the guardrails are
  tested against one version. A new version arrives with a Keelson release.

## Versions

`version` is the shape of the file, as the manifest's is (`docs/manifest.md`,
**Versions**). Until Keelson's first release (plan step 9.2), version 0 may change in
place, and the answer to a lock file that no longer validates is a rebuild.

## What isn't in the lock file

- Secrets, and anything about who built the image or where.
- The image's name. It comes from the manifest: `image.registry`, or a local name
  made from `project.name` when there is no registry.
- The cloud host image, until Phase 8 adds it.
