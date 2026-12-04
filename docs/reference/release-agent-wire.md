# Releasing `@qduc/agent-wire`

The wire contracts live in [`qduc/agent-runtime`, under `packages/wire`](https://github.com/qduc/agent-runtime/tree/main/packages/wire)
and are released from that repository's `publish-agent-packages.yml` workflow
through npm Trusted Publishing. Term2 consumes an exact npm version: a runtime
dependency of the root CLI (`src/host/server-wire-v2.ts`) and a development
dependency of `web-client/`, which bundles it.

Make contract changes in the owning repository and publish a new version there.
Then update the pin in both manifests, `pnpm-workspace.yaml`'s
`minimumReleaseAgeExclude` entry and `pnpm-lock.yaml` together, and repeat the
affected native, BFF and browser acceptance. Do not copy shared source into
Term2. Term2's publishing workflow publishes only `@qduc/term2`.

## Retired vendored tarballs

Before `0.2.3` reached npm, Term2 pinned packed tarballs under `vendor/` and the
build copied the installed package into `dist/node_modules` so the published
CLI stayed self-contained. Both went away when Term2 switched to the registry
release. The `0.2.3` tarball had been packed from agent-runtime commit
[`489272d`](https://github.com/qduc/agent-runtime/commit/489272dcef0aa3d41072248d09e7c203b92c04c0);
its `dist/` is byte-identical to the published `0.2.3`, which differs only in
README and docs wording.
