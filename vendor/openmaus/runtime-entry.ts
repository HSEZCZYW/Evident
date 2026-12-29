// Evident wrapper entry that re-exports the vendored OpenMausBot runtime core.
// Rebuilt into dist/runtime.mjs with:
//   esbuild vendor/openmaus/runtime-entry.ts --bundle --format=esm
//     --platform=node --target=node24 --external:zod --outfile=vendor/openmaus/dist/runtime.mjs
// The upstream files themselves are unmodified (see UPSTREAM.json).
export { Runtime } from './server/runtime/runtime.ts'
export { openRuntimeStore } from './server/runtime/store.ts'
export { TERMINAL } from './server/runtime/types.ts'
