import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProbablyText } from "./fs.mjs";

// Never link the checkout, index or Git configuration into the reviewer.
// Only this process populates the private directory, with regular files.
export function reviewTree(directory, preview) {
  const hash = createHash("sha256");
  const files = [];
  let contextBytes = 0;
  let excluded = 0;
  const write = (relative, bytes) => {
    if (relative.split("/").some(part => !part || part === "." || part === ".." ||
        /^\.git$/i.test(part) || (process.platform === "win32" && /[\\:]/.test(part)))) {
      throw new Error("Unsafe review path.");
    }
    hash.update(JSON.stringify([relative, bytes.length])).update(bytes);
    if (preview) return;
    const dest = path.join(directory,relative);
    fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});
    // Avoid the Windows read-only file attribute during recursive cleanup.
    fs.writeFileSync(dest,bytes,{flag:"wx",mode:process.platform === "win32" ? 0o600 : 0o400});
  };
  return {
    add(file, bytes) {
      if (!isProbablyText(bytes)) { excluded++; return; }
      write("repo/" + file,bytes);
      files.push(file);
      contextBytes += bytes.length;
    },
    skip() { excluded++; },
    finish(input = undefined) {
      const index = files.sort().map(file => JSON.stringify(file)).join("\n");
      write("files.txt",Buffer.from(index));
      if (input !== undefined) write("changes.txt",Buffer.from(input));
      return { treeDigest:hash.digest("hex"), contextFiles:files.length, contextBytes, excluded };
    }
  };
}

// Read Git objects by pinned ID without checkout filters, archive attributes
// or worktree changes leaking into a committed branch comparison.
export function copyBlobs(entries, tree, batch) {
  if (!entries.length) return;
  const spool = path.join(os.tmpdir(),"blobs-" + randomUUID());
  const fd = fs.openSync(spool,"wx+",0o600);
  try {
    batch(entries.map(entry => entry.id + "\n").join(""),fd);
    let offset = 0;
    // SHA-1 or SHA-256, type, decimal length and newline.
    const header = Buffer.alloc(128);
    for (const {id,file} of entries) {
      const read = fs.readSync(fd,header,0,header.length,offset);
      const end = header.subarray(0,read).indexOf(10);
      const fields = header.toString("ascii",0,end).split(" ");
      if (end < 0 || fields.length !== 3 || fields[0] !== id || fields[1] !== "blob" || !/^\d+$/.test(fields[2])) {
        throw new Error("Incomplete snapshot. Git could not supply a required object.");
      }
      offset += end + 1;
      const size = Number(fields[2]);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid Git object size.");
      // A checkout may contain large binary assets. Inspect a small prefix
      // before allocating the entire blob. Validate all text before publication.
      if (size >= header.length && fs.readSync(fd,header,0,header.length,offset) === header.length && header.includes(0)) {
        tree.skip();
        offset += size + 1;
        continue;
      }
      const bytes = Buffer.allocUnsafe(size);
      let total = 0;
      while (total < size) {
        const n = fs.readSync(fd,bytes,total,size-total,offset+total);
        if (!n) throw new Error("Incomplete snapshot. Truncated Git object.");
        total += n;
      }
      tree.add(file,bytes);
      offset += size + 1;
    }
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(spool);
  }
}
