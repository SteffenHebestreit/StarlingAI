// @ts-check
/**
 * What was done on this computer, in a file here: whoever sits at it can read it without asking the
 * gateway. Typed text and output are left out, they can hold a password; a command is in it as it ran, the
 * beginning of a very long one.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL = 4_000;

/** @typedef {{ at: string, what: string, detail?: string }} Entry */

export class ActivityLog {
  /** @param {string} file */
  constructor(file) {
    this.file = file;
  }

  /** @param {string} what @param {string} [detail] */
  add(what, detail) {
    const shown = detail && detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL)} [… ${detail.length - MAX_DETAIL} more characters]` : detail;
    const entry = { at: new Date().toISOString(), what, ...(shown ? { detail: shown } : {}) };
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      try {
        if (statSync(this.file).size > MAX_BYTES) renameSync(this.file, `${this.file}.1`);
      } catch {
        // No file yet.
      }
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (error) {
      // A full disk must not stop the stop key.
      console.error("The log could not be written:", error);
    }
  }

  /** The newest entries, newest first. @param {number} count @returns {Entry[]} */
  last(count) {
    /** @param {string} file */
    const lines = (file) => {
      try {
        return readFileSync(file, "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
    const own = lines(this.file);
    const all = own.length < count ? [...lines(`${this.file}.1`), ...own] : own;
    return all.slice(-count).reverse().flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  }
}
