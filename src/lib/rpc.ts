import type { InvocationDescriptor, RemoteResult, RemoteStreamHandle, TypertCodec } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry'
import { z } from 'zod'
import { PACKAGE, type Mutation, type PdfAssetKind, type WorkbenchSnapshot } from './core/contract.js'
import { id, mutation, pdfAssetKind, pdfAssetName, selection, sessionId, snapshot } from './core/schema.js'

export const NAMESPACE = 'resonanceWorkbench'
const codec = <T>(name: string, schema: z.ZodType<T>): Extract<TypertCodec<T>, { mode: 'strict' }> => ({
  mode: 'strict',
  typeSymbol: `${PACKAGE}#${name}`,
  create: () => schema,
})
const unit = codec('Void', z.undefined())
const binary = z.strictObject({ bytes: z.instanceof(Uint8Array) })
const original: TypertCodec<z.output<typeof binary>> = {
  ...codec('Original', binary),
  encode: (value, writeBytes) => ({ bytes: writeBytes(binary.parse(value).bytes, ['bytes']) }),
  decode: (value) => binary.parse(value),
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
  endpoint('watch', codec('Snapshot', snapshot), {}, true),
  endpoint('mutate', unit, { operation: codec('Mutation', mutation) }),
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
  watch(sessionId: string, signal: AbortSignal): RemoteStreamHandle<WorkbenchSnapshot, never>
  mutate(sessionId: string, operation: Mutation, signal?: AbortSignal): Promise<RemoteResult<void>>
  readMaterial(sessionId: string, materialId: string, signal: AbortSignal): Promise<RemoteResult<{ bytes: Uint8Array<ArrayBuffer> }>>
  readPdfAsset(sessionId: string, kind: PdfAssetKind, name: string, signal: AbortSignal): Promise<RemoteResult<{ bytes: Uint8Array<ArrayBuffer> }>>
  summon(sessionId: string, selection: readonly string[], signal?: AbortSignal): Promise<RemoteResult<void>>
  stop(sessionId: string, signal?: AbortSignal): Promise<RemoteResult<void>>
}
