/**
 * Zero-dependency `.env` file parser and loader.
 *
 * Supports:
 *   - `KEY=VALUE` and `export KEY=VALUE`
 *   - Single-quoted (`'...'`), double-quoted (`"..."` with \n, \r, \t, \", \\ escapes),
 *     and backtick-quoted (`` `...` ``) values
 *   - Full-line `#` comments and inline `#` comments preceded by whitespace
 *   - LF and CRLF line endings and UTF-8 BOM
 *   - Non-destructive loading by default: never overwrites keys already present in `process.env`
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PACKAGE_ROOT_ENV = fileURLToPath(new URL("../.env", import.meta.url));

/**
 * Parses `.env` text into a plain key-value object.
 *
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnvContent(content) {
  const result = {};
  if (typeof content !== "string" || content.length === 0) return result;

  const raw = content.replace(/^\uFEFF/, "");
  const len = raw.length;
  let i = 0;

  while (i < len) {
    // Skip leading spaces, tabs, and blank lines
    while (i < len && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n")) {
      i += 1;
    }
    if (i >= len) break;

    // Full-line comment
    if (raw[i] === "#") {
      while (i < len && raw[i] !== "\n") i += 1;
      continue;
    }

    // Read key up to `=` or end of line
    const keyStart = i;
    while (i < len && raw[i] !== "=" && raw[i] !== "\n" && raw[i] !== "\r") {
      i += 1;
    }
    if (i >= len || raw[i] !== "=") {
      while (i < len && raw[i] !== "\n") i += 1;
      continue;
    }

    let key = raw.slice(keyStart, i).trim();
    if (/^export\s+/.test(key)) {
      key = key.replace(/^export\s+/, "").trim();
    }

    // Consume `=`
    i += 1;

    // Peek past horizontal whitespace to detect quoted values while preserving whether whitespace preceded `#`
    const valRawStart = i;
    while (i < len && (raw[i] === " " || raw[i] === "\t")) {
      i += 1;
    }

    let value = "";
    if (i < len && (raw[i] === '"' || raw[i] === "'" || raw[i] === "`")) {
      const quote = raw[i];
      i += 1;
      if (quote === '"') {
        while (i < len) {
          const ch = raw[i];
          if (ch === "\\" && i + 1 < len) {
            const next = raw[i + 1];
            if (next === "n") value += "\n";
            else if (next === "r") value += "\r";
            else if (next === "t") value += "\t";
            else if (next === '"') value += '"';
            else if (next === "\\") value += "\\";
            else value += `\\${next}`;
            i += 2;
            continue;
          }
          if (ch === '"') {
            i += 1;
            break;
          }
          if (ch === "\r" && raw[i + 1] === "\n") {
            value += "\n";
            i += 2;
            continue;
          }
          value += ch;
          i += 1;
        }
      } else {
        while (i < len) {
          const ch = raw[i];
          if (ch === quote) {
            i += 1;
            break;
          }
          if (ch === "\r" && raw[i + 1] === "\n") {
            value += "\n";
            i += 2;
            continue;
          }
          value += ch;
          i += 1;
        }
      }
      // Consume rest of line (whitespace / trailing comment)
      while (i < len && raw[i] !== "\n") i += 1;
    } else {
      // Unquoted value: scan from right after `=` to end of line so `KEY= # comment` strips comment
      // while `COLOR=#ffffff` preserves `#ffffff`.
      i = valRawStart;
      const lineStart = i;
      while (i < len && raw[i] !== "\n" && raw[i] !== "\r") {
        i += 1;
      }
      const lineValue = raw.slice(lineStart, i);
      let endIdx = lineValue.length;
      for (let j = 0; j < lineValue.length; j += 1) {
        if (lineValue[j] === "#" && j > 0 && (lineValue[j - 1] === " " || lineValue[j - 1] === "\t")) {
          endIdx = j;
          break;
        }
      }
      value = lineValue.slice(0, endIdx).trim();
    }

    // Consume trailing newline
    if (i < len && raw[i] === "\r") i += 1;
    if (i < len && raw[i] === "\n") i += 1;

    if (ENV_KEY_RE.test(key) && !FORBIDDEN_KEYS.has(key)) {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Loads environment variables from a `.env` file into `env` (default `process.env`)
 * without overwriting keys that are already set unless `override: true`.
 *
 * @param {string | {
 *   path?: string;
 *   cwd?: string;
 *   env?: Record<string, string | undefined>;
 *   override?: boolean;
 * }} [options]
 */
export function loadEnvFile(options = {}) {
  const opts = typeof options === "string" ? { path: options } : options ?? {};
  const targetEnv = opts.env ?? process.env;
  const override = Boolean(opts.override);

  let resolvedPath = null;
  if (typeof opts.path === "string" && opts.path.trim()) {
    resolvedPath = resolve(opts.cwd ?? process.cwd(), opts.path);
  } else {
    const cwdCandidate = resolve(opts.cwd ?? process.cwd(), ".env");
    if (existsSync(cwdCandidate)) {
      resolvedPath = cwdCandidate;
    } else if (opts.cwd === undefined && existsSync(PACKAGE_ROOT_ENV)) {
      resolvedPath = PACKAGE_ROOT_ENV;
    }
  }

  if (!resolvedPath) {
    return { loaded: false, path: null, parsed: {}, applied: {} };
  }

  let content;
  try {
    content = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { loaded: false, path: resolvedPath, parsed: {}, applied: {} };
    }
    throw err;
  }

  const parsed = parseEnvContent(content);
  const applied = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (override || targetEnv[key] === undefined) {
      targetEnv[key] = value;
      applied[key] = value;
    }
  }

  return { loaded: true, path: resolvedPath, parsed, applied };
}
