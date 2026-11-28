import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export class StateStore {
  constructor(dir) { this.dir = dir; this.file = join(dir, 'crawl-state.json'); }
  load() {
    if (!existsSync(this.file)) return null;
    try { return JSON.parse(readFileSync(this.file, 'utf8')); } catch { return null; }
  }
  save(state) {
    mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, this.file); // atomic: an interrupted write can never leave a half-written state file
  }
}
