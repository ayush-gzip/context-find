import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PER_MINUTE, MAX_TOTAL, pruneUploads, saveUpload } from "../src/uploads.ts";

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(30, 2)]);

test("uploads have a disk budget and a per-minute limit", () => {
  const home = mkdtempSync(join(tmpdir(), "cfind-uploads-")),
    prior = process.env.CFIND_DATA_DIR;
  process.env.CFIND_DATA_DIR = home;
  try {
    // Kept images that already fill the budget: the next one is refused.
    const uploads = join(home, "uploads"), big = join(uploads, "a".repeat(32) + ".png");
    mkdirSync(uploads, { recursive: true });
    writeFileSync(big, "");
    truncateSync(big, MAX_TOTAL);
    assert.throws(() => saveUpload(png), /storage is full/);
    pruneUploads(true);

    for (let i = 0; i < MAX_PER_MINUTE; i++) assert.ok(saveUpload(png));
    assert.throws(() => saveUpload(png), /Too many images/);
    assert.equal(saveUpload(Buffer.from("not an image")), undefined);
  } finally {
    if (prior === undefined) delete process.env.CFIND_DATA_DIR;
    else process.env.CFIND_DATA_DIR = prior;
    rmSync(home, { recursive: true, force: true });
  }
});
