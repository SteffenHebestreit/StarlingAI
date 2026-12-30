// @ts-check
/**
 * What was done on this computer, in a file here: whoever sits at it can read it without asking the
 * gateway. Typed text and output are left out, they can hold a password; a command is in it as it ran and where,
 * the beginning of a very long one.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL = 4_000;
/** @param {string} text */
const cut = (text) => (text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)} [… ${text.length - MAX_DETAIL} more characters]` : text);

/** @typedef {{ at: string, what: string, detail?: string, folder?: string }} Entry folder: where a command ran */

export class ActivityLog {
  /** @param {string} file */
  constructor(file) {
    this.file = file;
  }

  /** @param {string} what @param {string} [detail] @param {string} [folder] */
  add(what, detail, folder) {
    const entry = { at: new Date().toISOString(), what, ...(detail ? { detail: cut(detail) } : {}), ...(folder ? { folder: cut(folder) } : {}) };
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
