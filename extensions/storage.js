import { closeSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export function writeAtomically(file, write) {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true });
  const temporary = mkdtempSync(join(directory, ".pi-cd-"));
  try {
    const path = join(temporary, "data");
    const fd = openSync(path, "wx", 0o600);
    try {
      write(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(path, file);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
