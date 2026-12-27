/**
 * Build this plugin's Host and Client halves from TypeScript sources.
 *
 *   src/host/index.ts          → index.js         ESM for the Host process
 *   src/client/index.tsx       → client.js        minified classic script for the Web module loader
 *   src/client/panel-chunk.tsx → client.panel.js  the workbench, loaded when a Session first shows it
 *   src/lib/resonance.ts       → lib/resonance.js  bundled @miorin/resonance core + node singleton
 *   @miorin/resonance/node/pdf-worker → lib/pdf-worker.js  standalone PDF worker thread
 *   src/lib/**\/*.ts           → lib/**\/*.js     private Host modules
 *
 * DSH loads one classic script per plugin at startup; its module loader runs the
 * wrapper factory lazily and provides `react` and the seeded platform modules
 * from the shell's frozen table. Everything else is inlined, so the Client
 * artifacts are self-contained apart from those externals. Heavy PDF decoding
 * assets stay on the Host and are fetched on demand over RPC.
 *
 * Every page parses the whole of every plugin's `client.js`, so that file is
 * minified and leaves the workbench to `client.panel.js` (`client-panel.mts`).
 * Each file has a source map beside it, which DSH serves only when DevTools asks.
 *
 * Usage:
 *   node scripts/build.mjs           write all runtime artifacts
 *   node scripts/build.mjs --check   fail when an artifact is missing or stale
 */

import type { BuildOptions, Plugin } from 'esbuild'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildClient } from './client-panel.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(resolve(ROOT, 'package.json'))
const { build } = require('esbuild') as typeof import('esbuild')

const CHECK = process.argv.includes('--check')
const pkg = JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')) as { name: string }

/** Packages the Web shell seeds into its module table; every other import is bundled. */
const CLIENT_EXTERNAL = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  'zod',
  '@deepseek-ai/*',
]

const HOST_EXTERNAL = [
  'node:*',
  'pdfjs-dist',
  'pdfjs-dist/*',
  'unpdf',
  'zod',
  '@napi-rs/canvas',
]

/** `src/host` imports `../lib/<path>.js`; the built `index.js` imports `./lib/<path>.js`. */
const HOST_MODULE_IMPORT = /^\.\.\/lib\/(.+\.js)$/

/** Keep the Host entry's private-module imports pointing at the built `lib/` modules. */
const hostModules: Plugin = {
  name: 'host-modules',
  setup(context) {
    context.onResolve({ filter: HOST_MODULE_IMPORT }, (args) => ({
      path: args.path.replace(HOST_MODULE_IMPORT, './lib/$1'),
      external: true,
    }))
  },
}

/** The first existing entry among `candidates`, resolved from the package root. */
function entryOf(candidates: string[]) {
  return candidates.map((name) => resolve(ROOT, name)).find((path) => existsSync(path))
}

/** Every file matching `predicate` under `dir`, as `/`-joined relative paths, sorted. */
async function walkFiles(dir: string, predicate: (name: string) => boolean): Promise<string[]> {
  if (!existsSync(dir)) return []
  const found: string[] = []
  async function walk(prefix: string) {
    const entries = await readdir(resolve(dir, prefix), { withFileTypes: true })
    for (const entry of entries) {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(path)
      } else if (predicate(entry.name)) {
        found.push(path)
      }
    }
  }
  await walk('')
  return found.sort()
}

/** Remove empty subdirectories left behind after pruning stale build outputs. */
async function pruneEmptyDirs(dir: string): Promise<void> {
  if (!existsSync(dir)) return
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await pruneEmptyDirs(resolve(dir, entry.name))
  }
  const remaining = await readdir(dir)
  if (remaining.length === 0) await rmdir(dir)
}

/**
 * Compile one module on its own, leaving every import specifier untouched.
 * Private modules keep their relative imports because the emitted tree
 * mirrors the source tree and the artifacts run from `lib/`.
 */
async function compileModule(entry: string, options: BuildOptions, banner: string) {
  const result = await build({
    entryPoints: [entry],
    bundle: false,
    write: false,
    banner: { js: banner },
    legalComments: 'none',
    logLevel: 'warning',
    ...options,
  })
  const file = result.outputFiles?.[0]
  if (!file) throw new Error(`No JavaScript output for ${entry}`)
  return file.text
}

/** Bundle `entry` into `file`. */
async function bundle(entry: string, file: string, options: BuildOptions) {
  const { outputFiles } = await build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    legalComments: 'none',
    logLevel: 'warning',
    ...options,
    write: false,
  })
  return { file, content: outputFiles[0].text }
}

const targets: { file: string; content: string }[] = []

const hostEntry = entryOf(['src/host/index.ts', 'src/host/index.tsx'])
if (hostEntry !== undefined) {
  const banner = `/** ${pkg.name} host half. Generated by scripts/build.mjs from src/host/; do not edit by hand. */`
  targets.push(await bundle(hostEntry, 'index.js', {
    format: 'esm',
    platform: 'node',
    external: HOST_EXTERNAL,
    plugins: [hostModules],
    banner: { js: banner },
  }))
}

const clientEntry = entryOf(['src/client/index.tsx', 'src/client/index.ts'])
if (clientEntry !== undefined) {
  const files = await buildClient(build, {
    id: pkg.name,
    entry: clientEntry,
    panel: resolve(ROOT, 'src/client/panel-chunk.tsx'),
    outfile: resolve(ROOT, 'client.js'),
  }, { absWorkingDir: ROOT, target: 'es2020', external: CLIENT_EXTERNAL, legalComments: 'none' })
  targets.push(...files.map(({ path, text }) => ({ file: basename(path), content: text })))
}

// Bundle @miorin/resonance core+node once as a shared Host singleton, plus the PDF worker thread.
const resonanceBridge = resolve(ROOT, 'src/lib/resonance.ts')
if (existsSync(resonanceBridge)) {
  const banner = `/** ${pkg.name} bundled @miorin/resonance host runtime. Generated by scripts/build.mjs; do not edit by hand. */`
  targets.push(await bundle(resonanceBridge, 'lib/resonance.js', {
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    external: HOST_EXTERNAL,
    banner: { js: banner },
  }))
}

const pdfWorkerEntry = require.resolve('@miorin/resonance/node/pdf-worker')
{
  const banner = `/** ${pkg.name} PDF worker thread. Generated by scripts/build.mjs from @miorin/resonance/node/pdf-worker; do not edit by hand. */`
  targets.push(await bundle(pdfWorkerEntry, 'lib/pdf-worker.js', {
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    external: HOST_EXTERNAL,
    banner: { js: banner },
  }))
}

/** Route Host `rpc.ts` core imports onto the bundled `./resonance.js` singleton while keeping relative/zod imports external. */
const rpcHostModules: Plugin = {
  name: 'rpc-host-modules',
  setup(context) {
    context.onResolve({ filter: /^@miorin\/resonance\/core$/ }, () => ({
      path: './resonance.js',
      external: true,
    }))
    context.onResolve({ filter: /^\.\/constants\.js$/ }, (args) => ({
      path: args.path,
      external: true,
    }))
  },
}

// Private Host modules stay separate artifacts: tests and the published package
// import `lib/<path>.js` directly, so the Host bundle must not inline them away.
const moduleDir = resolve(ROOT, 'src/lib')
const libSources = (await walkFiles(moduleDir, (name) => name.endsWith('.ts') && !name.endsWith('.d.ts')))
  .filter((path) => path !== 'resonance.ts')
for (const path of libSources) {
  const banner = `/** ${pkg.name} host runtime module. Generated by scripts/build.mjs from src/lib/; do not edit by hand. */`
  const file = `lib/${path.replace(/\.ts$/, '.js')}`
  const options: BuildOptions = { format: 'esm', platform: 'node', target: 'es2022' }
  if (path === 'rpc.ts') {
    targets.push(await bundle(resolve(moduleDir, path), file, { ...options, external: HOST_EXTERNAL, plugins: [rpcHostModules], banner: { js: banner } }))
  } else {
    targets.push({ file, content: await compileModule(resolve(moduleDir, path), options, banner) })
  }
}

if (targets.length === 0) {
  console.error('no Host or Client entry under src/; nothing to build')
  process.exitCode = 1
}

const expectedLibFiles = new Set(targets.filter((t) => t.file.startsWith('lib/')).map((t) => t.file))
const existingLibFiles = await walkFiles(resolve(ROOT, 'lib'), (name) => name.endsWith('.js'))
const staleLibFiles = existingLibFiles.map((path) => `lib/${path}`).filter((file) => !expectedLibFiles.has(file))

let stale = false
for (const file of staleLibFiles) {
  if (CHECK) {
    console.error(`${file} is stale; run \`node scripts/build.mjs\`.`)
    stale = true
  } else {
    await rm(resolve(ROOT, file), { force: true })
    console.log(`removed stale ${file}`)
  }
}

for (const { file, content } of targets) {
  const output = resolve(ROOT, file)
  if (CHECK) {
    const current = existsSync(output) ? await readFile(output, 'utf8') : ''
    if (current !== content) {
      console.error(`${file} is stale; run \`node scripts/build.mjs\`.`)
      stale = true
    } else {
      console.log(`${file} is up to date.`)
    }
  } else {
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, content)
    console.log(`wrote ${file} (${(Buffer.byteLength(content) / 1024).toFixed(1)} KiB)`)
  }
}

if (!CHECK) await pruneEmptyDirs(resolve(ROOT, 'lib'))
if (stale) process.exitCode = 1
