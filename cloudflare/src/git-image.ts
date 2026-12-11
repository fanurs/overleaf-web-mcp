import { McpError } from '../../src/core/errors.js'
import { normalizeProjectPath } from '../../src/overleaf/tree.js'

// Leaves room for the JSON-RPC envelope in the existing 256 KiB request limit.
export const MAX_PNG_BYTES = 192000

function invalid(): never {
  throw new McpError('INVALID_ARGUMENT', 'A valid, bounded PNG image is required.')
}

export function gitImagePath(input: string): string {
  // Only a new raster asset in an existing project folder. No hidden paths, platform drives or traversal.
  if (
    !input ||
    /[\\:\p{Cc}]/u.test(input) ||
    input.split('/').some(part => !part || part.startsWith('.')) ||
    !/\.png$/iu.test(input) ||
    normalizeProjectPath(input) !== input
  )
    throw new McpError('INVALID_ARGUMENT', 'A relative PNG image path is required.')
  return input
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i
  for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  return c >>> 0
})

/** Validate the container without decompressing project data in the Worker. */
export function decodeGitPng(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0) return invalid()
  if (value.length > 4 * Math.ceil(MAX_PNG_BYTES / 3))
    throw new McpError('DOC_TOO_LARGE', 'PNG exceeds the upload limit.')
  let raw: string
  try {
    raw = atob(value)
  } catch {
    return invalid()
  }
  if (raw.length > MAX_PNG_BYTES || btoa(raw) !== value) return invalid()
  const buf = Uint8Array.from(raw, c => c.charCodeAt(0))
  const view = new DataView(buf.buffer)
  if (buf.length < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return invalid()
  let palette = false,
    data = false,
    endData = false,
    color = -1,
    depth = 0,
    compressedBytes = 0
  for (let pos = 8; pos <= buf.length - 12;) {
    const len = view.getUint32(pos),
      start = pos + 8,
      next = start + len + 4
    if (next > buf.length) return invalid()
    const tag = String.fromCharCode(...buf.subarray(pos + 4, start))
    if (!/^[A-Za-z]{4}$/u.test(tag) || !/[A-Z]/u.test(tag[2]!) || (pos === 8 && tag !== 'IHDR')) return invalid()
    let crc = 0xffffffff
    for (let i = pos + 4; i < start + len; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]!) & 255]!
    if ((crc ^ 0xffffffff) >>> 0 !== view.getUint32(start + len)) return invalid()
    if (data && tag !== 'IDAT') endData = true
    if (tag === 'IHDR') {
      if (pos !== 8 || len !== 13) return invalid()
      const width = view.getUint32(start),
        height = view.getUint32(start + 4)
      depth = buf[start + 8]!
      color = buf[start + 9]!
      const allowed: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      }
      if (
        !width ||
        !height ||
        width > 8192 ||
        height > 8192 ||
        width * height > 16000000 ||
        !allowed[color]?.includes(depth) ||
        buf[start + 10] !== 0 ||
        buf[start + 11] !== 0 ||
        buf[start + 12]! > 1
      )
        return invalid()
    } else if (tag === 'PLTE') {
      if (
        palette ||
        data ||
        color === 0 ||
        color === 4 ||
        !len ||
        len % 3 !== 0 ||
        len > 768 ||
        (color === 3 && len / 3 > 2 ** depth)
      )
        return invalid()
      palette = true
    } else if (tag === 'IDAT') {
      if (endData || (color === 3 && !palette)) return invalid()
      data = true
      compressedBytes += len
    } else if (tag === 'IEND') {
      if (len !== 0 || !data || !compressedBytes || next !== buf.length) return invalid()
      return buf
    } else if (/[A-Z]/u.test(tag[0]!) || ['acTL', 'fcTL', 'fdAT'].includes(tag)) return invalid()
    pos = next
  }
  return invalid()
}
