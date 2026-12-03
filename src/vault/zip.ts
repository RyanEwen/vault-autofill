import { inflateRawSync } from 'node:zlib'

/**
 * Reads one file out of a zip archive held in memory: just enough of the format (PKWARE APPNOTE)
 * for the Bitwarden CLI downloads, which hold a single program. Supports stored and deflated
 * entries; refuses encrypted entries, ZIP64 and anything that does not add up.
 */

const END_OF_CENTRAL_DIRECTORY = 0x06054b50
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50
const LOCAL_FILE_HEADER = 0x04034b50
const METHOD_STORED = 0
const METHOD_DEFLATED = 8
const FLAG_ENCRYPTED = 0x0001

/** Raised for an archive that cannot be read safely. */
export class ZipError extends Error {}

/**
 * Returns the contents of the entry whose name (ignoring folders) is one of `names`.
 *
 * @param maxSize The largest uncompressed size accepted, so a hostile archive cannot exhaust memory.
 * @throws ZipError when the archive is malformed or has no such entry.
 */
export function extractFile(
  archive: Buffer,
  names: readonly string[],
  maxSize: number,
): Buffer {
  const end = findEndOfCentralDirectory(archive)
  const entryCount = archive.readUInt16LE(end + 10)
  let offset = archive.readUInt32LE(end + 16)

  for (let index = 0; index < entryCount; index++) {
    if (archive.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
      throw new ZipError('Corrupt central directory')
    }
    const flags = archive.readUInt16LE(offset + 8)
    const method = archive.readUInt16LE(offset + 10)
    const compressedSize = archive.readUInt32LE(offset + 20)
    const size = archive.readUInt32LE(offset + 24)
    const nameLength = archive.readUInt16LE(offset + 28)
    const extraLength = archive.readUInt16LE(offset + 30)
    const commentLength = archive.readUInt16LE(offset + 32)
    const localHeader = archive.readUInt32LE(offset + 42)
    const name = archive.toString('utf8', offset + 46, offset + 46 + nameLength)
    offset += 46 + nameLength + extraLength + commentLength

    const baseName = name.split('/').pop() ?? ''
    if (!names.includes(baseName)) {
      continue
    }
    if (flags & FLAG_ENCRYPTED) {
      throw new ZipError('Encrypted entries are not supported')
    }
    if (size > maxSize || compressedSize === 0xffffffff) {
      throw new ZipError(`${name} is too large`)
    }
    return readEntry(archive, localHeader, method, compressedSize, size)
  }

  throw new ZipError(`None of ${names.join(', ')} is in the archive`)
}

function findEndOfCentralDirectory(archive: Buffer): number {
  // The record is at least 22 bytes, followed by a comment of up to 65535 bytes.
  const earliest = Math.max(0, archive.length - 22 - 0xffff)
  for (let offset = archive.length - 22; offset >= earliest; offset--) {
    if (archive.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
      return offset
    }
  }
  throw new ZipError('Not a zip archive')
}

function readEntry(
  archive: Buffer,
  localHeader: number,
  method: number,
  compressedSize: number,
  size: number,
): Buffer {
  if (archive.readUInt32LE(localHeader) !== LOCAL_FILE_HEADER) {
    throw new ZipError('Corrupt local header')
  }
  const nameLength = archive.readUInt16LE(localHeader + 26)
  const extraLength = archive.readUInt16LE(localHeader + 28)
  const start = localHeader + 30 + nameLength + extraLength
  const data = archive.subarray(start, start + compressedSize)
  if (data.length !== compressedSize) {
    throw new ZipError('Truncated entry')
  }

  let contents: Buffer
  if (method === METHOD_STORED) {
    contents = Buffer.from(data)
  } else if (method === METHOD_DEFLATED) {
    contents = inflateRawSync(data, { maxOutputLength: size })
  } else {
    throw new ZipError(`Unsupported compression method ${method}`)
  }
  if (contents.length !== size) {
    throw new ZipError('Entry size does not match')
  }
  return contents
}
