# Vendored OpenMausBot open-source subset

- Upstream repository: https://github.com/milind-soni/OpenMausBot
- Upstream version: 0.1.223
- Pinned commit SHA: 1aa6f5fc2855e8fad4aafe66b96208a261b2a83d
- Upstream license: Apache License 2.0 (`LICENSE`), with third-party and
  trademark notices in `NOTICE` and the carve-out described in `LICENSING.md`.
- Enterprise exclusion: everything under `enterprise/` is licensed separately
  under the OpenMausBot Enterprise License and is NOT part of this vendored
  subset. The pinned local upstream snapshot provided for this task did not
  contain an `enterprise/` directory; no enterprise file was copied. The
  vendoring script copied only the explicit files listed in `UPSTREAM.json`.

## What is vendored

### Agent runtime scheduling backend

The upstream TypeScript runtime core is copied verbatim (preserving relative
paths) under:

- `server/runtime/` (`runtime.ts`, `store.ts`, `types.ts`, `tree.ts`,
  `envelope.ts`, `level.ts`, `questions.ts`)
- `server/` support modules required by the runtime (`host-fault.ts`,
  `same-request.ts`, `provenance-label.ts`, `peer-roster.ts`,
  `bot-visibility.ts`, `audience.ts`, `peer-provenance.ts`,
  `department-access.ts`, `perf/loop-stalls.ts`, `perf/loop-pause.ts`)
- `shared/` and `packages/phone-protocol/src/` type/protocol modules required
  by those files.

The runtime is ESM and runs on Node 24 native TypeScript type stripping. Its
only non-Node dependency is `zod` (pinned to `4.6.7` in the root
`package.json` to match upstream's `package.json`).

`runtime-entry.ts` (Evident wrapper, not upstream code) re-exports the runtime
core, and `dist/runtime.mjs` is the esbuild bundle generated from it:

```sh
esbuild vendor/openmaus/runtime-entry.ts --bundle --format=esm \
  --platform=node --target=node24 --external:zod \
  --outfile=vendor/openmaus/dist/runtime.mjs
```

Production code imports `dist/runtime.mjs` so it does not depend on
TypeScript type stripping inside Electron. The bundle still imports `zod`
from the root `node_modules`.

### Native chat frontend

- `frontend/embedded-chat.html` — verbatim copy of upstream
  `examples/embedded-chat/index.html` (the official embeddable chat page).
- `frontend/embedded-chat-README.md` — verbatim copy of upstream
  `examples/embedded-chat/README.md`.
- `frontend/embedded-chat.css` and `frontend/embedded-chat.mjs` — adaptation
  of that upstream chat page for Evident: same markup/state machine/visual
  styling, with transport changed from HTTP `fetch` + cookie sign-in to the
  Evident desktop IPC bridge (`openmausRoom`), Chinese labels, and an added
  cancel control wired to the runtime's `cancel()` path. Each adapted file
  carries an Apache-2.0 header noting the modification.

`UPSTREAM.json` records the SHA-256 of every vendored file and the upstream
source path it came from.

## Reproducing the copy

From a checkout of OpenMausBot at commit
`1aa6f5fc2855e8fad4aafe66b96208a261b2a83d`, copy the files listed in
`UPSTREAM.json` from the same relative paths (`frontend/embedded-chat.html`
corresponds to `examples/embedded-chat/index.html`). Do not copy
`enterprise/`. Keep `LICENSE`, `NOTICE` and `LICENSING.md` with the subset.
