import vm from "node:vm";

/**
 * Dependency-free extraction of a workflow script's `export const meta = { ... }` header.
 *
Packages are copied
 * to `~/.pi/agent/packages/<name>/` with no npm install, so a runtime dependency cannot resolve.
 * Instead this module:
 *
 *  1. matches the `export const meta =` header textually,
 *  2. finds the end of the object literal with a string/template/comment-aware brace scanner,
 *  3. token-checks that region so calls, identifier references, and template interpolation are
 *     rejected before anything is evaluated,
 *  4. evaluates the literal in a vm with a time budget, and
 *  5. asserts the result is plain data (strings, numbers, booleans, null, arrays, plain objects).
 *
 * Step 3 does the security work rather than the vm: pi ships as a bun binary whose `node:vm`
 * shim does not give `createContext` a separate realm, so host globals such as `Date` remain
 * reachable from evaluated code and cannot be deleted away.
 *
 * Determinism of the *body* is enforced at run time by the sandbox in `workflow.ts` rather than
 * by a static pass here.
 */

export interface WorkflowMetaPhase {
  title: string;
  detail?: string;
  model?: string;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: WorkflowMetaPhase[];
}

const HEADER = /^export[ \t\r\n]+(const|let|var)[ \t\r\n]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t\r\n]*=/;

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Time budget for evaluating the meta literal, so a pathological literal cannot hang pi. */
const META_EVAL_TIMEOUT_MS = 250;

export function parseWorkflowScript(script: string): { meta: WorkflowMeta; body: string } {
  const start = skipTrivia(script, 0);
  const header = HEADER.exec(script.slice(start));
  if (!header) {
    throw new Error("`export const meta = { name, description }` must be the first statement in the script");
  }
  if (header[1] !== "const") {
    throw new Error("meta export must be `export const meta = ...`");
  }
  if (header[2] !== "meta") {
    throw new Error("meta export must declare `meta`");
  }

  const valueStart = skipTrivia(script, start + header[0].length);
  if (script[valueStart] !== "{") {
    throw new Error("meta must have a literal object value");
  }

  const valueEnd = findLiteralEnd(script, valueStart);
  const literal = script.slice(valueStart, valueEnd);
  assertLiteralTokens(literal);
  const meta = evaluateMetaLiteral(literal);
  assertPlainData(meta, "meta");
  validateMeta(meta);

  let end = skipTrivia(script, valueEnd);
  if (script[end] === ",") {
    throw new Error("meta export must declare only `meta`");
  }
  if (script[end] === ";") end += 1;

  return { meta, body: script.slice(0, start) + script.slice(end) };
}

/** Advance past whitespace and comments. */
function skipTrivia(source: string, index: number): number {
  let cursor = index;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      cursor += 1;
      continue;
    }
    if (char === "/" && source[cursor + 1] === "/") {
      const newline = source.indexOf("\n", cursor);
      cursor = newline === -1 ? source.length : newline + 1;
      continue;
    }
    if (char === "/" && source[cursor + 1] === "*") {
      const close = source.indexOf("*/", cursor + 2);
      if (close === -1) throw new Error("unterminated block comment before `meta`");
      cursor = close + 2;
      continue;
    }
    return cursor;
  }
  return cursor;
}

/**
 * Return the index just past the object literal that starts at `open`.
 *
 * Tracks quoted strings, template literals (including nested `${}`), and comments so braces and
 * quotes inside them do not affect nesting.
 */
function findLiteralEnd(source: string, open: number): number {
  // Each entry is a brace nesting level; template literal `${}` pushes a new level.
  let depth = 0;
  let cursor = open;

  while (cursor < source.length) {
    const char = source[cursor];

    if (char === "/" && (source[cursor + 1] === "/" || source[cursor + 1] === "*")) {
      cursor = skipTrivia(source, cursor);
      continue;
    }

    if (char === '"' || char === "'") {
      cursor = skipQuoted(source, cursor);
      continue;
    }

    if (char === "`") {
      cursor = skipTemplate(source, cursor);
      continue;
    }

    if (char === "{") {
      depth += 1;
      cursor += 1;
      continue;
    }

    if (char === "}") {
      depth -= 1;
      cursor += 1;
      if (depth === 0) return cursor;
      continue;
    }

    cursor += 1;
  }

  throw new Error("meta object literal is not terminated");
}

function skipQuoted(source: string, index: number): number {
  const quote = source[index];
  let cursor = index + 1;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === "\\") {
      cursor += 2;
      continue;
    }
    if (char === quote) return cursor + 1;
    if (char === "\n") break;
    cursor += 1;
  }
  throw new Error("unterminated string in `meta`");
}

function skipTemplate(source: string, index: number): number {
  let cursor = index + 1;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === "\\") {
      cursor += 2;
      continue;
    }
    if (char === "`") return cursor + 1;
    if (char === "$" && source[cursor + 1] === "{") {
      // Interpolation is rejected later by evaluation; scan past it so brace counting stays sane.
      cursor = findLiteralEnd(source, cursor + 1);
      continue;
    }
    cursor += 1;
  }
  throw new Error("unterminated template literal in `meta`");
}

const LITERAL_WORDS = new Set(["true", "false", "null", "undefined", "Infinity", "NaN"]);

const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*/y;

/**
 * Reject anything in the literal region that could execute: calls, operators that can invoke,
 * assignments, and bare identifier references such as the `Date` in `Date.now()`.
 *
 * An identifier is only allowed when it is a property key (followed by `:`) or a literal keyword.
 */
function assertLiteralTokens(text: string): void {
  let cursor = 0;

  const reject = (what: string): never => {
    throw new Error(`meta must be a literal object with no computed values: ${what} is not allowed`);
  };

  while (cursor < text.length) {
    const char = text[cursor];

    if (char === "/" && (text[cursor + 1] === "/" || text[cursor + 1] === "*")) {
      cursor = skipTrivia(text, cursor);
      continue;
    }
    if (char === '"' || char === "'") {
      cursor = skipQuoted(text, cursor);
      continue;
    }
    if (char === "`") {
      const end = skipTemplate(text, cursor);
      if (text.slice(cursor, end).includes("${")) reject("template interpolation");
      cursor = end;
      continue;
    }
    if (char === "(" || char === ")") reject("parentheses");
    if (char === "=") reject("`=`");
    if (char === ";") reject("`;`");
    if (char === "." && !/[0-9]/.test(text[cursor + 1] ?? "")) reject("property access");

    IDENTIFIER.lastIndex = cursor;
    const identifier = IDENTIFIER.exec(text);
    if (identifier && identifier.index === cursor) {
      const word = identifier[0];
      cursor += word.length;
      if (LITERAL_WORDS.has(word)) continue;
      // Shorthand/spread/expression use all fail here; only `key:` survives.
      if (text[skipTrivia(text, cursor)] !== ":") reject(`reference to \`${word}\``);
      continue;
    }

    cursor += 1;
  }
}

/** Evaluate the (already token-checked) literal with a time budget. */
function evaluateMetaLiteral(text: string): unknown {
  try {
    return new vm.Script(`(${text})`).runInNewContext(undefined, { timeout: META_EVAL_TIMEOUT_MS });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`meta must be a literal object with no computed values: ${detail}`);
  }
}

/** Reject anything that is not plain JSON-shaped data, plus prototype-polluting keys. */
function assertPlainData(value: unknown, path: string): void {
  if (value === null) return;

  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") {
    if (type === "number" && !Number.isFinite(value as number)) {
      throw new Error(`${path} must be a finite number`);
    }
    return;
  }

  if (type !== "object") {
    throw new Error(`${path} must be plain data, got ${type}`);
  }

  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertPlainData(entry, `${path}[${index}]`));
    return;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype && prototype.constructor?.name !== "Object") {
    throw new Error(`${path} must be a plain object`);
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    if (RESERVED_KEYS.has(key)) throw new Error(`reserved key name not allowed in ${path}: ${key}`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && (descriptor.get || descriptor.set)) {
      throw new Error(`accessors not allowed in ${path}.${key}`);
    }
    assertPlainData((value as Record<string, unknown>)[key], `${path}.${key}`);
  }
}

export function validateMeta(meta: unknown): asserts meta is WorkflowMeta {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("meta must be an object");
  const value = meta as WorkflowMeta;
  if (typeof value.name !== "string" || !value.name.trim()) throw new Error("meta.name must be a non-empty string");
  if (typeof value.description !== "string" || !value.description.trim())
    throw new Error("meta.description must be a non-empty string");
  if (value.whenToUse !== undefined && typeof value.whenToUse !== "string")
    throw new Error("meta.whenToUse must be a string");
  if (value.phases !== undefined) {
    if (!Array.isArray(value.phases)) throw new Error("meta.phases must be an array");
    for (const phase of value.phases) {
      if (!phase || typeof phase !== "object" || typeof (phase as WorkflowMetaPhase).title !== "string") {
        throw new Error("each meta phase must have a title string");
      }
    }
  }
}
