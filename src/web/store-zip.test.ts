import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildStoreZipBlob,
  createCrc32,
  formatZipArchiveName,
} from "./store-zip.js";

function crcOf(bytes: Uint8Array): number {
  const hasher = createCrc32();
  hasher.update(bytes);
  return hasher.digest();
}

test("computes standard IEEE CRC32 across single and multiple chunks", () => {
  const vector = new TextEncoder().encode("123456789");
  assert.equal(crcOf(vector), 0xcbf43926);

  const incremental = createCrc32();
  incremental.update(vector.subarray(0, 4));
  incremental.update(vector.subarray(4));
  assert.equal(incremental.digest(), 0xcbf43926);
});

test("builds a spec-compliant Store ZIP with UTF-8 filenames and empty files", async () => {
  const photoBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
  const noteBytes = new TextEncoder().encode("你好 Toss 双向直传！");
  const emptyBytes = new Uint8Array(0);

  const zipBlob = buildStoreZipBlob([
    {
      name: "旅行照片_01.jpg",
      blob: new Blob([photoBytes]),
      crc32: crcOf(photoBytes),
      lastModified: Date.UTC(2026, 10, 27, 14, 20, 10),
    },
    {
      name: "说明.txt",
      blob: new Blob([noteBytes]),
      crc32: crcOf(noteBytes),
      lastModified: Date.UTC(2026, 10, 27, 14, 20, 12),
    },
    {
      name: "empty.bin",
      blob: new Blob([emptyBytes]),
      crc32: crcOf(emptyBytes),
      lastModified: Number.NaN,
    },
  ]);

  const bytes = new Uint8Array(await zipBlob.arrayBuffer());
  assert.equal(new DataView(bytes.buffer).getUint32(0, true), 0x04034b50);

  const dir = mkdtempSync(join(tmpdir(), "toss-zip-test-"));
  const zipPath = join(dir, "bundle.zip");
  const dittoOut = join(dir, "ditto-out");
  try {
    writeFileSync(zipPath, bytes);
    if (process.platform === "darwin") {
      execFileSync("/usr/bin/ditto", ["-x", "-k", zipPath, dittoOut]);
    }
    const stdout = execFileSync(
      "python3",
      [
        "-c",
        [
          "import json, sys, zipfile",
          "with zipfile.ZipFile(sys.argv[1], 'r') as zf:",
          "    assert zf.testzip() is None",
          "    out = {info.filename: list(zf.read(info.filename)) for info in zf.infolist()}",
          "    print(json.dumps(out, ensure_ascii=False))",
        ].join("\n"),
        zipPath,
      ],
      { encoding: "utf8" },
    );
    const extracted = JSON.parse(stdout) as Record<string, number[]>;
    assert.deepEqual(extracted["旅行照片_01.jpg"], [...photoBytes]);
    assert.deepEqual(extracted["说明.txt"], [...noteBytes]);
    assert.deepEqual(extracted["empty.bin"], []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("emits ZIP64 extended headers, EOCD, and locator when crossing 4 GiB boundary", async () => {
  const sample = new Uint8Array([1, 2, 3, 4]);
  const zipBlob = buildStoreZipBlob([
    {
      name: "huge.mov",
      blob: new Blob([sample]),
      crc32: crcOf(sample),
      sizeOverride: 5 * 1024 * 1024 * 1024,
    },
  ]);
  const bytes = new Uint8Array(await zipBlob.arrayBuffer());
  const view = new DataView(bytes.buffer);

  // Local header uses version 45 and 0xffffffff markers + 20-byte ZIP64 extra field.
  assert.equal(view.getUint16(4, true), 45);
  assert.equal(view.getUint32(18, true), 0xffffffff);
  assert.equal(view.getUint32(22, true), 0xffffffff);
  assert.equal(view.getUint16(28, true), 20);

  // Trailer contains ZIP64 EOCD (56B) + ZIP64 Locator (20B) + EOCD (22B) = 98 bytes.
  const eocdOffset = bytes.byteLength - 22;
  const locatorOffset = eocdOffset - 20;
  const zip64EocdOffset = locatorOffset - 56;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);
  assert.equal(view.getUint32(locatorOffset, true), 0x07064b50);
  assert.equal(view.getUint32(zip64EocdOffset, true), 0x06064b50);
});

test("formats deterministic timestamped archive names", () => {
  const name = formatZipArchiveName(new Date(2026, 10, 27, 9, 5, 3));
  assert.equal(name, "toss-20261127-090503.zip");
});
