import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { PdfAssetKind } from '../core/contract.js'

const require = createRequire(import.meta.url)
const FONT_OR_CMAP_NAME = /^[A-Za-z0-9._-]+\.(?:bcmap|pfb|ttf)$/
const cache = new Map<string, Uint8Array<ArrayBuffer>>()

function pdfRootDir(): string {
  return dirname(require.resolve('pdfjs-dist/package.json'))
}

/**
 * pdfjs-dist 6.3.289, build/pdf.mjs (src/pdf.js and src/shared/util.js).
 * Omit Window publications, Iterator prototype mutation, and Node branch probes
 * so the lazily loaded ESM module coexists cleanly with DSH's Web shell.
 */
function isolateDisplaySource(source: string): string {
  const contents = source
    .replace(/^  globalThis\._pdfjsTestingUtils = \{[^}]*\};\r?\n/m, '')
    .replace(/^globalThis\.pdfjsLib = \{[^}]*\};\r?\n/m, '')
    .replace(/^if \(typeof Iterator\.prototype\.join[^\n]*\n[^]*?^\}\r?\n/m, '')
    .replace(/^const isNodeJS = .*;$/m, 'const isNodeJS = false;')
    .replace('createRequire(import.meta.url)', 'createRequire(undefined)')
  if (/globalThis\.(?:pdfjsLib|_pdfjsTestingUtils)\s*=|Iterator\.prototype\.join\s*=/.test(contents)) {
    throw new Error('Review PDF.js global publications before serving.')
  }
  return contents
}

function assetPath(kind: PdfAssetKind, name: string): string {
  const root = pdfRootDir()
  switch (kind) {
    case 'display':
      if (name !== 'pdf.mjs') throw new Error('Unsupported PDF display asset.')
      return resolve(root, 'build/pdf.mjs')
    case 'worker':
      if (name !== 'pdf.worker.min.mjs') throw new Error('Unsupported PDF worker asset.')
      return resolve(root, 'build/pdf.worker.min.mjs')
    case 'cmaps':
    case 'standard_fonts':
      if (!FONT_OR_CMAP_NAME.test(name)) throw new Error('Unsupported PDF support asset.')
      return resolve(root, kind, name)
  }
}

export async function readPdfAsset(
  kind: PdfAssetKind,
  name: string,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted()
  const key = `${kind}:${name}`
  const cached = cache.get(key)
  if (cached) return new Uint8Array(cached)

  const path = assetPath(kind, name)
  const raw = await readFile(path, { signal })
  const bytes = kind === 'display'
    ? new TextEncoder().encode(isolateDisplaySource(new TextDecoder().decode(raw)))
    : Uint8Array.from(raw)
  cache.set(key, bytes)
  return new Uint8Array(bytes)
}
