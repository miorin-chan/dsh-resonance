import type {
  InvocationDescriptor, RemoteDecoded, RemoteResult, RemoteStreamHandle, TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry'
import { z } from 'zod'
import { PACKAGE } from './constants.js'
import {
  id, mutation, pdfAssetKind, pdfAssetName, selection, sessionId, watchEvent,
  type Mutation, type PdfAssetKind, type WatchEvent,
} from './resonance-core.js'

export const NAMESPACE = 'resonanceWorkbench'

/** What people change on the canvas, and what takes the input box or an upload of DSH. */
export type HostMutation =
  | Mutation
  | { readonly kind: 'retryInput' }
  | { readonly kind: 'replaceMaterial'; readonly materialId: string; readonly receiptId: string }

export const hostMutation: z.ZodType<HostMutation> = z.discriminatedUnion('kind', [
  ...mutation.options,
  z.strictObject({ kind: z.literal('retryInput') }),
  z.strictObject({ kind: z.literal('replaceMaterial'), materialId: id, receiptId: z.string().min(1).max(256) }),
])

const codec = <T>(name: string, schema: z.ZodType<T>): Extract<TypertCodec<T>, { mode: 'strict' }> => ({
  mode: 'strict',
  typeSymbol: `${PACKAGE}#${name}`,
  create: () => schema,
})
const unit = codec('Void', z.undefined())
const binary = z.strictObject({ bytes: z.instanceof(Uint8Array) })
/** What a page gets for it. DSH keeps bytes out of the JSON of an answer. */
export type Received = RemoteDecoded<z.output<typeof binary>>
const received: z.ZodType<Received> = z.strictObject({ bytes: z.instanceof(Blob) })
const original: TypertCodec<z.output<typeof binary>> = {
  ...codec('Original', binary),
  encode: (value, writeBytes) => ({ bytes: writeBytes(binary.parse(value).bytes, ['bytes']) }),
  decode: (value) => received.parse(value),
}
const session = codec('SessionId', sessionId)

function endpoint(method: string, result: TypertCodec, args: Record<string, TypertCodec> = {}, stream = false): InvocationDescriptor {
  return {
    id: `${PACKAGE}#${NAMESPACE}/${method}`,
    namespace: NAMESPACE,
    service: NAMESPACE,
    method,
    invocation: { kind: 'direct' },
    parameters: Object.entries({ sessionId: session, ...args }).map(([name, codec]) => ({ name, wire: name, source: 'json', codec })),
    cancellation: { parameter: 'signal' },
    result,
    ...(stream ? { mode: 'stream' } : {}),
  }
}

export const descriptors = [
  endpoint('watch', codec('WatchEvent', watchEvent), {}, true),
  endpoint('mutate', unit, { operation: codec('Mutation', hostMutation) }),
  endpoint('readMaterial', original, { materialId: codec('MaterialId', id) }),
  endpoint('readPdfAsset', original, { kind: codec('PdfAssetKind', pdfAssetKind), name: codec('PdfAssetName', pdfAssetName) }),
  endpoint('summon', unit, { selection: codec('Selection', selection) }),
  endpoint('stop', unit),
]

export const manifest: TypertContribution = {
  package: PACKAGE,
  face: 'host',
  model: { services: [], events: [], objects: [] },
  schemas: [],
  invocations: descriptors,
}

export interface WorkbenchRemote {
  watch(sessionId: string, signal: AbortSignal): RemoteStreamHandle<WatchEvent, never>
  mutate(sessionId: string, operation: HostMutation, signal?: AbortSignal): Promise<RemoteResult<void>>
  readMaterial(sessionId: string, materialId: string, signal: AbortSignal): Promise<RemoteResult<Received>>
  readPdfAsset(sessionId: string, kind: PdfAssetKind, name: string, signal: AbortSignal): Promise<RemoteResult<Received>>
  summon(sessionId: string, selection: readonly string[], signal?: AbortSignal): Promise<RemoteResult<void>>
  stop(sessionId: string, signal?: AbortSignal): Promise<RemoteResult<void>>
}
