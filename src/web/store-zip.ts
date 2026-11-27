const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[i] = value >>> 0;
  }
  return table;
})();

const UTF8_ENCODER = new TextEncoder();
const ZIP32_MAX_U32 = 0xffffffff;
const ZIP32_MAX_U16 = 0xffff;

export interface Crc32Hasher {
  update(chunk: Uint8Array): void;
  digest(): number;
}

export function createCrc32(): Crc32Hasher {
  let crc = 0xffffffff;
  return {
    update(chunk: Uint8Array): void {
      for (let i = 0; i < chunk.length; i += 1) {
        crc = CRC32_TABLE[(crc ^ chunk[i]!) & 0xff]! ^ (crc >>> 8);
      }
    },
    digest(): number {
      return (crc ^ 0xffffffff) >>> 0;
    },
  };
}

export interface ZipEntryInput {
  readonly name: string;
  readonly blob: Blob;
  readonly crc32: number;
  readonly lastModified?: number;
  readonly sizeOverride?: number;
}

interface PreparedEntry {
  readonly nameBytes: Uint8Array<ArrayBuffer>;
  readonly blob: Blob;
  readonly size: number;
  readonly crc32: number;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly localOffset: number;
  readonly needsZip64Size: boolean;
  readonly needsZip64Offset: boolean;
}

function toDosDateTime(timestamp: number): { dosTime: number; dosDate: number } {
  const date = Number.isFinite(timestamp) ? new Date(timestamp) : new Date();
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function writeUint64LE(view: DataView, offset: number, value: number): void {
  view.setBigUint64(offset, BigInt(value), true);
}

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  const encoded = UTF8_ENCODER.encode(value);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function buildLocalHeader(entry: PreparedEntry): Uint8Array<ArrayBuffer> {
  const extraLength = entry.needsZip64Size ? 20 : 0;
  const buffer = new ArrayBuffer(30 + entry.nameBytes.byteLength + extraLength);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  view.setUint32(0, 0x04034b50, true); // Local file header signature
  view.setUint16(4, entry.needsZip64Size ? 45 : 20, true); // Version needed
  view.setUint16(6, 0x0800, true); // UTF-8 filename flag (EFS)
  view.setUint16(8, 0, true); // Compression method: 0 = STORE
  view.setUint16(10, entry.dosTime, true);
  view.setUint16(12, entry.dosDate, true);
  view.setUint32(14, entry.crc32 >>> 0, true);
  view.setUint32(18, entry.needsZip64Size ? ZIP32_MAX_U32 : entry.size, true);
  view.setUint32(22, entry.needsZip64Size ? ZIP32_MAX_U32 : entry.size, true);
  view.setUint16(26, entry.nameBytes.byteLength, true);
  view.setUint16(28, extraLength, true);
  bytes.set(entry.nameBytes, 30);

  if (entry.needsZip64Size) {
    const extraOffset = 30 + entry.nameBytes.byteLength;
    view.setUint16(extraOffset, 0x0001, true); // ZIP64 extended information tag
    view.setUint16(extraOffset + 2, 16, true); // Data size
    writeUint64LE(view, extraOffset + 4, entry.size);
    writeUint64LE(view, extraOffset + 12, entry.size);
  }

  return bytes;
}

function buildCentralHeader(entry: PreparedEntry): Uint8Array<ArrayBuffer> {
  const extraDataSize = (entry.needsZip64Size ? 16 : 0) + (entry.needsZip64Offset ? 8 : 0);
  const extraLength = extraDataSize > 0 ? 4 + extraDataSize : 0;
  const buffer = new ArrayBuffer(46 + entry.nameBytes.byteLength + extraLength);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  const versionNeeded = extraLength > 0 ? 45 : 20;
  view.setUint32(0, 0x02014b50, true); // Central directory header signature
  view.setUint16(4, versionNeeded, true); // Version made by
  view.setUint16(6, versionNeeded, true); // Version needed
  view.setUint16(8, 0x0800, true); // UTF-8 filename flag (EFS)
  view.setUint16(10, 0, true); // Compression method: 0 = STORE
  view.setUint16(12, entry.dosTime, true);
  view.setUint16(14, entry.dosDate, true);
  view.setUint32(16, entry.crc32 >>> 0, true);
  view.setUint32(20, entry.needsZip64Size ? ZIP32_MAX_U32 : entry.size, true);
  view.setUint32(24, entry.needsZip64Size ? ZIP32_MAX_U32 : entry.size, true);
  view.setUint16(28, entry.nameBytes.byteLength, true);
  view.setUint16(30, extraLength, true);
  view.setUint16(32, 0, true); // File comment length
  view.setUint16(34, 0, true); // Disk number start
  view.setUint16(36, 0, true); // Internal file attributes
  view.setUint32(38, 0, true); // External file attributes
  view.setUint32(42, entry.needsZip64Offset ? ZIP32_MAX_U32 : entry.localOffset, true);
  bytes.set(entry.nameBytes, 46);

  if (extraLength > 0) {
    let cursor = 46 + entry.nameBytes.byteLength;
    view.setUint16(cursor, 0x0001, true);
    view.setUint16(cursor + 2, extraDataSize, true);
    cursor += 4;
    if (entry.needsZip64Size) {
      writeUint64LE(view, cursor, entry.size);
      writeUint64LE(view, cursor + 8, entry.size);
      cursor += 16;
    }
    if (entry.needsZip64Offset) {
      writeUint64LE(view, cursor, entry.localOffset);
    }
  }

  return bytes;
}

function buildZip64Eocd(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(56);
  const view = new DataView(buffer);
  view.setUint32(0, 0x06064b50, true); // ZIP64 EOCD signature
  writeUint64LE(view, 4, 44); // Remaining size of ZIP64 EOCD record
  view.setUint16(12, 45, true); // Version made by
  view.setUint16(14, 45, true); // Version needed
  view.setUint32(16, 0, true); // Disk number
  view.setUint32(20, 0, true); // Disk where central directory starts
  writeUint64LE(view, 24, entryCount);
  writeUint64LE(view, 32, entryCount);
  writeUint64LE(view, 40, centralSize);
  writeUint64LE(view, 48, centralOffset);
  return new Uint8Array(buffer);
}

function buildZip64Locator(zip64EocdOffset: number): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(20);
  const view = new DataView(buffer);
  view.setUint32(0, 0x07064b50, true); // ZIP64 EOCD locator signature
  view.setUint32(4, 0, true); // Disk with ZIP64 EOCD
  writeUint64LE(view, 8, zip64EocdOffset);
  view.setUint32(16, 1, true); // Total number of disks
  return new Uint8Array(buffer);
}

function buildEocd(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(22);
  const view = new DataView(buffer);
  view.setUint32(0, 0x06054b50, true); // End of central directory signature
  view.setUint16(4, 0, true); // Disk number
  view.setUint16(6, 0, true); // Disk with central directory
  view.setUint16(8, Math.min(entryCount, ZIP32_MAX_U16), true);
  view.setUint16(10, Math.min(entryCount, ZIP32_MAX_U16), true);
  view.setUint32(12, Math.min(centralSize, ZIP32_MAX_U32), true);
  view.setUint32(16, Math.min(centralOffset, ZIP32_MAX_U32), true);
  view.setUint16(20, 0, true); // Comment length
  return new Uint8Array(buffer);
}

export function buildStoreZipBlob(entries: readonly ZipEntryInput[]): Blob {
  const parts: BlobPart[] = [];
  const prepared: PreparedEntry[] = [];
  const fallbackNow = Date.now();
  let offset = 0;
  let needsZip64 = entries.length >= ZIP32_MAX_U16;

  for (const input of entries) {
    const nameBytes = encodeUtf8(input.name);
    const size = input.sizeOverride ?? input.blob.size;
    const needsZip64Size = size >= ZIP32_MAX_U32;
    const needsZip64Offset = offset >= ZIP32_MAX_U32;
    if (needsZip64Size || needsZip64Offset) {
      needsZip64 = true;
    }

    const { dosTime, dosDate } = toDosDateTime(input.lastModified ?? fallbackNow);
    const entry: PreparedEntry = {
      nameBytes,
      blob: input.blob,
      size,
      crc32: input.crc32 >>> 0,
      dosTime,
      dosDate,
      localOffset: offset,
      needsZip64Size,
      needsZip64Offset,
    };
    const localHeader = buildLocalHeader(entry);
    parts.push(localHeader, entry.blob);
    offset += localHeader.byteLength + size;
    prepared.push(entry);
  }

  const centralOffset = offset;
  let centralSize = 0;
  for (const entry of prepared) {
    const header = buildCentralHeader(entry);
    parts.push(header);
    centralSize += header.byteLength;
  }

  if (centralOffset >= ZIP32_MAX_U32 || centralSize >= ZIP32_MAX_U32) {
    needsZip64 = true;
  }

  if (needsZip64) {
    const zip64EocdOffset = centralOffset + centralSize;
    parts.push(
      buildZip64Eocd(prepared.length, centralSize, centralOffset),
      buildZip64Locator(zip64EocdOffset),
    );
  }

  parts.push(buildEocd(prepared.length, centralSize, centralOffset));
  return new Blob(parts, { type: "application/zip" });
}

export function formatZipArchiveName(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
  return `toss-${stamp}.zip`;
}
