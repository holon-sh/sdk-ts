// Derives tool descriptions and JSON Schemas from TypeScript 7.1+ static types for `new App(...)` and `fn.register(...)`.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Signature, Signatures, SiteSignatures } from "./app.js";

/** Thrown when functions must be read from their TypeScript types and TypeScript 7.1+ is unavailable. */
export class MissingTypeScript extends Error {
  override name: string = "MissingTypeScript";
}

/** Options for `derive` and `deriveAll`. */
export interface DeriveOptions {
  /**
   * Temporary files (relative to package root) to materialize when absent on disk — e.g. generated `#holon-sh` client
   * declaration files during clean-checkout or deploy extraction. Only files created by this call are removed in `finally`.
   */
  clients?: Readonly<Record<string, string>>;
}

/** Frozen signatures bundle written to `.holon/signatures.json`. */
export interface DerivedBundle {
  version: 1;
  files: Record<string, Signatures>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Schema = Record<string, Any>;

const HOME = "holon-sh/app";
const RESERVED_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype", "then", "toJSON"]);
const VALID_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const VALID_FORMATS = new Set([
  "date-time", "date", "time", "duration", "email", "hostname", "ipv4", "ipv6", "uri", "uri-reference", "uuid",
]);
const UNSENDABLE = new Set([
  "Date", "Map", "Set", "WeakMap", "WeakSet", "Promise", "RegExp",
  "Error", "Function", "Symbol", "URL", "Blob", "File", "ArrayBuffer", "Uint8Array", "Buffer",
]);
const BOUND_LIMITS = {
  minimum: "max",
  maximum: "min",
  minLength: "max",
  maxLength: "min",
  minItems: "max",
  maxItems: "min",
} as const;
type BoundKey = keyof typeof BOUND_LIMITS;
const NON_NEG_INT_BOUNDS = new Set<string>(["minLength", "maxLength", "minItems", "maxItems"]);

const posix = (p: string): string => p.split(sep).join("/");

function findUp(dir: string, name: string): string | undefined {
  for (; ; dir = dirname(dir)) {
    if (existsSync(join(dir, name))) return join(dir, name);
    if (dirname(dir) === dir) return undefined;
  }
}

const stripJsonc = (raw: string): string =>
  raw
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, m => (m[0] === '"' ? m : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, close?: string) => close ?? m);

function collectConfigs(configPath: string, seen: Set<string> = new Set()): string[] {
  const abs = resolve(configPath);
  if (seen.has(abs) || !existsSync(abs)) return [];
  seen.add(abs);
  const result = [abs];
  try {
    const parsed = JSON.parse(stripJsonc(readFileSync(abs, "utf8"))) as { references?: { path: string }[] };
    for (const ref of parsed.references ?? []) {
      if (typeof ref?.path !== "string") continue;
      const target = resolve(dirname(abs), ref.path);
      result.push(...collectConfigs(existsSync(join(target, "tsconfig.json")) ? join(target, "tsconfig.json") : target, seen));
    }
  } catch {
    // Ignore unreadable/invalid references; TypeScript itself will report real tsconfig errors.
  }
  return result;
}

function loadTypeScript(packaged: string): { api: Any; ast: Any } {
  const require = createRequire(packaged);
  try {
    return { api: require("typescript/sync"), ast: require("typescript/ast") };
  } catch (error) {
    let found: string | undefined;
    try {
      found = (require("typescript/package.json") as { version?: string }).version;
    } catch {
      // TypeScript not installed at all.
    }
    const parts = found?.split(".") ?? [];
    const recent = parts.length >= 2 && Number(parts[0]) * 100 + Number(parts[1]) >= 701;
    throw new MissingTypeScript(
      recent
        ? `TypeScript ${found} could not be loaded to read functions from their types: ${(error as Error).message}`
        : `reading functions from their types needs TypeScript 7.1 or later among the app's dependencies${found ? `, and it has ${found}` : ""}`,
      { cause: error },
    );
  }
}

function materializeClients(root: string, clients?: Readonly<Record<string, string>>): () => void {
  if (!clients) return () => {};
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  const absRoot = resolve(root);

  const ensureDir = (dir: string): void => {
    if (existsSync(dir)) return;
    ensureDir(dirname(dir));
    mkdirSync(dir);
    createdDirs.push(dir);
  };
  const cleanup = (): void => {
    for (const f of createdFiles) { try { rmSync(f, { force: true }); } catch {} }
    for (let i = createdDirs.length - 1; i >= 0; i--) { try { rmdirSync(createdDirs[i]!); } catch {} }
  };

  try {
    for (const [relPath, content] of Object.entries(clients)) {
      const target = resolve(absRoot, relPath);
      const rel = relative(absRoot, target);
      if (isAbsolute(rel) || rel.split(sep)[0] === "..") {
        throw new Error(`client file path ${JSON.stringify(relPath)} escapes package root`);
      }
      if (existsSync(target)) continue;
      ensureDir(dirname(target));
      writeFileSync(target, content, "utf8");
      createdFiles.push(target);
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}

function withTsSession<T>(
  root: string,
  packaged: string,
  clients: Readonly<Record<string, string>> | undefined,
  run: (api: Any, ast: Any, client: Any) => T,
): T {
  const { api, ast } = loadTypeScript(packaged);
  const cleanup = materializeClients(root, clients);
  const client = new api.API({ cwd: root });
  try {
    return run(api, ast, client);
  } finally {
    try {
      client.close();
    } finally {
      cleanup();
    }
  }
}

interface ExtractedEntry {
  name: string;
  targetNode: Any;
  entryProp?: Any;
  wrapperDecl?: Any;
  targetDecl?: Any;
  hasCustomInput: boolean;
  siteKey: string;
}

function deriveFromProject(
  project: Any,
  source: Any,
  root: string,
  configPath: string,
  api: Any,
  ast: Any,
  requireHolonImport: boolean,
): Signatures | undefined {
  const { TypeFlags, SignatureKind, SymbolFlags } = api;
  const { checker, program } = project;
  const shown = posix(relative(root, source.fileName));
  const compilerOptions = program.getCompilerOptions();
  const hasStrictNullChecks = Boolean(compilerOptions.strictNullChecks ?? compilerOptions.strict);

  const refused: string[] = [];
  const refuse = (where: string, why: string): Schema => (refused.push(`${where}: ${why}`), {});
  const resolved = (handle: Any): Any => handle?.resolve(project);
  const unwrapped = (node: Any): Any => {
    while (node && (ast.isAsExpression(node) || ast.isSatisfiesExpression(node) || ast.isParenthesizedExpression(node))) {
      node = node.expression;
    }
    return node;
  };
  const placed = (node: Any): string | undefined => (node ? `${node.getSourceFile().fileName}:${node.pos}` : undefined);
  const declarationOf = (symbol: Any): Any => resolved(symbol?.valueDeclaration ?? symbol?.declarations?.[0]);
  const followAlias = (sym: Any): Any => (sym && sym.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym);
  const symbolAtExpr = (node: Any): Any => followAlias(checker.getSymbolAtLocation(ast.isPropertyAccessExpression(node) ? node.name : node));
  const symbolPlace = (node: Any): string | undefined => placed(declarationOf(symbolAtExpr(node)));
  const propsOf = (t: Any): Any[] => checker.getPropertiesOfType(t);

  // Locate holon-sh/app exports imported in this source file.
  let appExportPlace: string | undefined;
  let fnExportPlace: string | undefined;
  let contextType: Any;
  let confirmedSymbolPlace: string | undefined;
  let jsonTypeId: number | undefined;
  let jsonPartIds: Set<number> | undefined;
  const contextMemberPlaces = new Set<string>();
  const forbiddenInputSymbols = new Set<string>();

  let sawHolonImport = false;
  for (const stmt of source.statements) {
    if (!ast.isImportDeclaration(stmt)) continue;
    const spec: string = stmt.moduleSpecifier.text;
    if (spec !== HOME && !spec.endsWith("/app.ts") && !spec.endsWith("/app.js") && spec !== "./app.ts" && spec !== "./app.js") continue;
    const mod = checker.getSymbolAtLocation(stmt.moduleSpecifier);
    if (!mod) continue;
    const exports = checker.getExportsOfModule(mod) as Any[];
    if (!exports.some(s => s.name === "App") || !exports.some(s => s.name === "fn")) continue;
    sawHolonImport = true;
    for (const sym of exports) {
      const target = followAlias(sym);
      const place = placed(declarationOf(target));
      if (sym.name === "App" && place) appExportPlace = place;
      else if (sym.name === "fn" && place) fnExportPlace = place;
      else if (sym.name === "Confirmed" && place) {
        confirmedSymbolPlace = place;
        forbiddenInputSymbols.add(place);
      } else if (sym.name === "Context") {
        contextType = checker.getDeclaredTypeOfSymbol(target);
        if (place) forbiddenInputSymbols.add(place);
        for (const m of propsOf(contextType)) {
          const mp = placed(declarationOf(m));
          if (mp) contextMemberPlaces.add(mp);
          const mt = checker.getTypeOfSymbol(m);
          for (const pt of (mt.flags & TypeFlags.Union ? mt.getTypes() : [mt]) as Any[]) {
            const s = pt.getSymbol?.();
            const sp = s && (s.name === "Caller" || s.name === "Principal") ? placed(declarationOf(s)) : undefined;
            if (sp) forbiddenInputSymbols.add(sp);
          }
        }
      } else if (sym.name === "Json") {
        const jt = checker.getDeclaredTypeOfSymbol(target);
        if (jt) {
          jsonTypeId = jt.id;
          if (jt.flags & TypeFlags.Union) jsonPartIds = new Set((jt.getTypes() as Any[]).map(p => p.id));
        }
      }
    }
  }

  if (!sawHolonImport) {
    if (requireHolonImport) throw new Error(`${shown}: import App or fn from "${HOME}" in this file`);
    return undefined;
  }

  const isContextLike = (t: Any): boolean => {
    if (!contextType) return false;
    if (t === contextType) return true;
    if (!(t.flags & (TypeFlags.Object | TypeFlags.Intersection))) return false;
    const props = propsOf(t);
    return props.length === 5 && props.every(p => contextMemberPlaces.has(placed(declarationOf(p)) ?? "?"));
  };

  const isConfirmedLike = (t: Any): boolean => {
    const sym = t.getSymbol?.();
    return Boolean(
      (confirmedSymbolPlace && sym && placed(declarationOf(sym)) === confirmedSymbolPlace) ||
        (t.flags & (TypeFlags.Object | TypeFlags.Intersection) && propsOf(t).some(p => p.name.includes("confirmedBrand"))),
    );
  };

  const isForbiddenIdentityType = (t: Any): boolean => {
    if (isContextLike(t) || isConfirmedLike(t)) return true;
    const sym = t.getSymbol?.();
    return Boolean(sym && forbiddenInputSymbols.has(placed(declarationOf(sym)) ?? "?"));
  };

  const isJsonType = (t: Any): boolean => {
    if (jsonTypeId !== undefined && t.id === jsonTypeId) return true;
    if (!jsonPartIds || !(t.flags & TypeFlags.Union)) return false;
    const nonUndef = (t.getTypes() as Any[]).filter(p => !(p.flags & TypeFlags.Undefined));
    return nonUndef.length === jsonPartIds.size && nonUndef.every(p => jsonPartIds!.has(p.id));
  };

  const isHolonFnType = (t: Any): boolean =>
    Boolean(t.flags & (TypeFlags.Object | TypeFlags.Intersection) && propsOf(t).some(p => p.name.includes("fnBrand")));

  // Detect reassigned bindings in a source file (catches `function f() {}; f = evil;` and destructuring assignments).
  const reassignedCache = new Map<string, Set<string>>();
  function getReassignedPlaces(sf: Any): Set<string> {
    const cached = reassignedCache.get(sf.fileName);
    if (cached) return cached;
    const written = new Set<string>();
    const markTarget = (target: Any): void => {
      target = unwrapped(target);
      if (!target) return;
      if (ast.isIdentifier(target)) {
        const p = symbolPlace(target);
        if (p) written.add(p);
      } else if (ast.isObjectLiteralExpression(target)) {
        for (const prop of target.properties) {
          markTarget(ast.isShorthandPropertyAssignment(prop) ? prop.name : ast.isPropertyAssignment(prop) ? prop.initializer : ast.isSpreadAssignment(prop) ? prop.expression : undefined);
        }
      } else if (ast.isArrayLiteralExpression(target)) {
        for (const el of target.elements) markTarget(ast.isSpreadElement(el) ? el.expression : el);
      } else if (ast.isBinaryExpression(target) && target.operatorToken?.kind === ast.SyntaxKind.EqualsToken) {
        markTarget(target.left);
      }
    };
    const scan = (n: Any): void => {
      if (ast.isBinaryExpression(n) && ast.isAssignmentOperator(n.operatorToken.kind)) markTarget(n.left);
      else if ((ast.isForInStatement(n) || ast.isForOfStatement(n)) && !ast.isVariableDeclarationList(n.initializer)) markTarget(n.initializer);
      n.forEachChild(scan);
    };
    scan(sf);
    reassignedCache.set(sf.fileName, written);
    return written;
  }

  function checkMutableDeclaration(decl: Any, name: string): boolean {
    if (!decl) return false;
    let cur = decl;
    while (cur && (ast.isBindingElement(cur) || ast.isObjectBindingPattern(cur) || ast.isArrayBindingPattern(cur))) cur = cur.parent;
    if (cur && ast.isVariableDeclaration(cur) && !(cur.parent?.flags & ast.NodeFlags.Const)) {
      refused.push(`${name}: declared with let/var; use const or function`);
      return true;
    }
    if (ast.isFunctionDeclaration(decl)) {
      const place = placed(decl);
      if (place && getReassignedPlaces(decl.getSourceFile()).has(place)) {
        refused.push(`${name}: function declaration is reassigned; keep function bindings immutable`);
        return true;
      }
    }
    return false;
  }

  // Pure doc comment reader (no JSDoc constraint tags).
  function docTextOf(node: Any, where: string): string {
    if (!node) return "";
    const trivia: string = node.getFullText().slice(0, node.getLeadingTriviaWidth());
    let last: { start: number; end: number } | undefined;
    for (let at = 0; at < trivia.length; ) {
      if (trivia.startsWith("//", at)) {
        const end = trivia.indexOf("\n", at);
        at = end < 0 ? trivia.length : end;
      } else if (trivia.startsWith("/*", at)) {
        const end = trivia.indexOf("*/", at + 2);
        if (end < 0) break;
        last = trivia.startsWith("/**", at) && end > at + 2 ? { start: at, end: end + 2 } : undefined;
        at = end + 2;
      } else {
        at++;
      }
    }
    if (!last) return "";
    const before = trivia.slice(0, last.start);
    const after = trivia.slice(last.end);
    if (after.trim() || (after.match(/\n/g)?.length ?? 0) > 1) return "";
    if (node.pos > 0 && !before.includes("\n") && after.includes("\n")) {
      refuse(where, "doc comment trails the line above; put it on its own line");
      return "";
    }
    return trivia
      .slice(last.start + 3, last.end - 2)
      .split("\n")
      .map(l => l.replace(/^\s*\*? ?/, "").trimEnd())
      .join("\n")
      .replace(/[\u00ad\u180e\u200b-\u200f\u2060\ufeff]/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  const statementOf = (d: Any): Any =>
    d && ast.isVariableDeclaration(d) && d.parent?.declarations?.[0] === d ? d.parent.parent : d;

  // Map-keyed constraint extraction with TypeFlags.Undefined stripping and full bound validation.
  const nonUndefined = (t: Any): Any[] =>
    t.flags & TypeFlags.Union ? (t.getTypes() as Any[]).filter(x => !(x.flags & TypeFlags.Undefined)) : [t];
  const flattenIntersection = (t: Any): Any[] =>
    t.flags & TypeFlags.Intersection ? (t.getTypes() as Any[]).flatMap(flattenIntersection) : [t];
  const isConstraintOnlyPart = (part: Any): boolean => {
    if (!(part.flags & TypeFlags.Object)) return false;
    const props = propsOf(part);
    return props.length > 0 && props.every(pr => pr.name.includes("constraintBrand"));
  };

  interface ExtractedConstraints {
    integer: boolean;
    bounds: Partial<Record<BoundKey, number>>;
    patterns: string[];
    formats: string[];
  }

  function extractConstraints(parts: Any[], where: string): ExtractedConstraints {
    const bounds: Partial<Record<BoundKey, number>> = {};
    const patterns = new Set<string>();
    const formats = new Set<string>();
    let integer = false;

    for (const part of parts) {
      if (!(part.flags & TypeFlags.Object)) continue;
      for (const prop of propsOf(part)) {
        if (!prop.name.includes("constraintBrand")) continue;
        for (const bt of nonUndefined(checker.getTypeOfSymbol(prop))) {
          if (!(bt.flags & TypeFlags.Object)) continue;
          for (const cp of propsOf(bt)) {
            const keys = nonUndefined(checker.getTypeOfSymbol(cp)).flatMap(ct =>
              ct.flags & TypeFlags.Object ? propsOf(ct).map(p => p.name) : [],
            );
            for (const rawKey of keys) {
              if (cp.name === "integer") {
                if (rawKey === "true") integer = true;
              } else if (cp.name in BOUND_LIMITS) {
                const k = cp.name as BoundKey;
                const n = Number(rawKey);
                if (NON_NEG_INT_BOUNDS.has(k) ? !Number.isInteger(n) || n < 0 : !Number.isFinite(n)) {
                  refuse(where, `${k} must be a ${NON_NEG_INT_BOUNDS.has(k) ? "non-negative integer" : "finite number"}`);
                } else {
                  bounds[k] = bounds[k] === undefined ? n : Math[BOUND_LIMITS[k]](bounds[k]!, n);
                }
              } else if (cp.name === "pattern") {
                try {
                  new RegExp(rawKey, "u");
                  patterns.add(rawKey);
                } catch {
                  refuse(where, `Pattern<${JSON.stringify(rawKey)}> is not a valid ECMA-262 regular expression`);
                }
              } else if (cp.name === "format") {
                if (!VALID_FORMATS.has(rawKey)) refuse(where, `unknown string format ${JSON.stringify(rawKey)}`);
                else formats.add(rawKey);
              }
            }
          }
        }
      }
    }

    for (const [loKey, hiKey] of [
      ["minimum", "maximum"],
      ["minLength", "maxLength"],
      ["minItems", "maxItems"],
    ] as const) {
      const lo = bounds[loKey];
      const hi = bounds[hiKey];
      if (lo === undefined || hi === undefined) continue;
      if (lo > hi) refuse(where, `unsatisfiable bounds: ${loKey} (${lo}) exceeds ${hiKey} (${hi})`);
      else if (loKey === "minimum" && integer && Math.ceil(lo) > Math.floor(hi)) {
        refuse(where, `unsatisfiable integer bounds: no integer between ${lo} and ${hi}`);
      }
    }
    if (formats.size > 1) refuse(where, `conflicting string formats: ${[...formats].join(", ")}`);
    return { integer, bounds, patterns: [...patterns], formats: [...formats] };
  }

  function applyTypeConstraints(baseSchema: Schema, c: ExtractedConstraints, where: string): Schema {
    const schema = structuredClone(baseSchema);
    const hasConst = "const" in schema;
    const constVal = schema.const;
    const baseType = hasConst ? typeof constVal : schema.type;

    if (c.integer) {
      if (hasConst) {
        if (typeof constVal !== "number" || !Number.isInteger(constVal)) refuse(where, `literal ${JSON.stringify(constVal)} does not satisfy Integer`);
      } else if (baseType !== "number") refuse(where, "Integer only applies to number");
      else schema.type = "integer";
    }
    const boundSpecs: Array<[BoundKey, string, string, (v: Any, n: number) => boolean]> = [
      ["minimum", "Minimum", "number", (v, n) => typeof v === "number" && v >= n],
      ["maximum", "Maximum", "number", (v, n) => typeof v === "number" && v <= n],
      ["minLength", "MinLength", "string", (v, n) => typeof v === "string" && v.length >= n],
      ["maxLength", "MaxLength", "string", (v, n) => typeof v === "string" && v.length <= n],
      ["minItems", "MinItems", "array", () => false],
      ["maxItems", "MaxItems", "array", () => false],
    ];
    for (const [key, label, kind, okConst] of boundSpecs) {
      const n = c.bounds[key];
      if (n === undefined) continue;
      if (hasConst && kind !== "array") {
        if (!okConst(constVal, n)) refuse(where, `literal ${JSON.stringify(constVal)} violates ${label}<${n}>`);
      } else if (baseType !== kind && !(kind === "number" && baseType === "integer")) {
        refuse(where, `${label} only applies to ${kind}`);
      } else {
        schema[key] = n;
      }
    }
    if (c.patterns.length > 0) {
      if (hasConst) {
        if (typeof constVal !== "string" || c.patterns.some(p => !new RegExp(p, "u").test(constVal))) {
          refuse(where, `literal ${JSON.stringify(constVal)} does not match Pattern`);
        }
      } else if (baseType !== "string") refuse(where, "Pattern only applies to string");
      else if (c.patterns.length === 1) schema.pattern = c.patterns[0];
      else schema.allOf = c.patterns.map(pattern => ({ pattern }));
    }
    if (c.formats.length === 1) {
      if (baseType !== "string") refuse(where, "Format only applies to string");
      else if (!hasConst) schema.format = c.formats[0];
    }
    return schema;
  }

  // Convert a TypeScript type to JSON Schema 2020-12 with `$defs` for named/shared objects and recursive `Json`.
  let sending = false;
  const visiting = new Set<number>();
  let endless = false;
  let defs: Record<string, Schema> = {};
  let defNames = new Map<number, string>();
  let jsonDefKey: string | undefined;

  const resetDefs = (): void => {
    defs = {};
    defNames = new Map();
    jsonDefKey = undefined;
    endless = false;
  };

  function allocateDefKey(base: string): string {
    if (!Object.hasOwn(defs, base)) return base;
    let n = 2;
    while (Object.hasOwn(defs, `${base}_${n}`)) n++;
    return `${base}_${n}`;
  }

  function emitJsonRef(): Schema {
    if (!jsonDefKey) {
      const key = (jsonDefKey = allocateDefKey("Json"));
      const ref = `#/$defs/${key}`;
      defs[key] = {
        anyOf: [
          { type: "string" },
          { type: "number" },
          { type: "boolean" },
          { type: "null" },
          { type: "array", items: { $ref: ref } },
          { type: "object", additionalProperties: { $ref: ref } },
        ],
      };
    }
    return { $ref: `#/$defs/${jsonDefKey}` };
  }

  const isNonPublicProperty = (prop: Any): boolean =>
    ((prop.declarations ?? (prop.valueDeclaration ? [prop.valueDeclaration] : [])) as Any[]).some(h => {
      const d = resolved(h);
      return Boolean(d && ast.getCombinedModifierFlags(d) & (ast.ModifierFlags.Private | ast.ModifierFlags.Protected));
    });

  function schemaOf(type: Any, where: string, depth = 0, allowUndefined = false): Schema {
    if (endless) return {};
    if (isJsonType(type)) return emitJsonRef();
    if (depth > 16) return (endless = true), refuse(where, "nested too deeply or recursive");

    const flags: number = type.flags;
    if (flags & TypeFlags.EnumLike) return refuse(where, "TypeScript enum is not supported in Node strip-only mode; use a string literal union or `as const`");
    if (flags & TypeFlags.Any) return refuse(where, "any says nothing; name the type");
    if (flags & TypeFlags.Unknown) return refuse(where, "unknown says nothing; use a concrete type or Json");
    if (flags & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral | TypeFlags.BooleanLiteral)) return { const: type.value };
    if (flags & TypeFlags.TemplateLiteral) return refuse(where, "template literal type is not checked; use string & Pattern<...>");
    if (flags & TypeFlags.String) return { type: "string" };
    if (flags & TypeFlags.Number) return { type: "number" };
    if (flags & TypeFlags.Boolean) return { type: "boolean" };
    if (flags & TypeFlags.Null) return { type: "null" };
    if (flags & TypeFlags.TypeParameter) return refuse(where, "type parameter cannot be represented in JSON Schema");

    if (flags & TypeFlags.Intersection) {
      const parts = flattenIntersection(type);
      const constraints = extractConstraints(parts, where);
      const nonBrand = parts.filter(p => !isConstraintOnlyPart(p));
      const base =
        nonBrand.find(
          p =>
            p.flags &
            (TypeFlags.String | TypeFlags.Number | TypeFlags.Boolean | TypeFlags.StringLiteral | TypeFlags.NumberLiteral | TypeFlags.BooleanLiteral),
        ) ?? nonBrand.find(p => checker.isArrayType(p));
      if (base) return applyTypeConstraints(schemaOf(base, where, depth + 1), constraints, where);
    }

    if (flags & TypeFlags.Union) {
      const parts: Any[] = type.getTypes();
      if (!allowUndefined && parts.some(p => p.flags & TypeFlags.Undefined)) {
        return refuse(where, "undefined is not JSON; use an optional property (`?`) or `| null`");
      }
      const members = parts.filter(p => !(p.flags & TypeFlags.Undefined)).map(p => schemaOf(p, where, depth + 1));
      const values = members.filter(s => "const" in s).map(s => s.const);
      const isBool = values.includes(true) && values.includes(false);
      const literals = values.filter(v => !(isBool && typeof v === "boolean"));
      const kinds = new Set(literals.map(v => typeof v));
      const merged = [
        ...(isBool ? [{ type: "boolean" }] : []),
        ...(literals.length > 1 ? [{ ...(kinds.size === 1 && { type: [...kinds][0] }), enum: literals }] : literals.map(v => ({ const: v }))),
        ...members.filter(s => !("const" in s)),
      ];
      return merged.length === 1 ? merged[0]! : { anyOf: merged };
    }

    if (!(flags & (TypeFlags.Object | TypeFlags.Intersection))) return refuse(where, `${checker.typeToString(type)} has no JSON Schema`);
    if (visiting.has(type.id)) return (endless = true), refuse(where, "recursive type is not supported");

    const symName: string | undefined = type.getSymbol()?.name ?? type.aliasSymbol?.name;
    const isNamedObj =
      depth > 0 && Boolean(symName) && !symName!.startsWith("__") && !checker.isArrayType(type) && !checker.isTupleType(type) && symName !== "Date";
    if (isNamedObj && defNames.has(type.id)) return { $ref: `#/$defs/${defNames.get(type.id)!}` };

    visiting.add(type.id);
    try {
      if (checker.isArrayType(type)) return { type: "array", items: schemaOf(checker.getTypeArguments(type)[0], `${where}[]`, depth + 1) };
      if (checker.isTupleType(type)) return refuse(where, "tuple is not supported; use an object with named members");
      const properties = propsOf(type);
      if (sending && symName === "Date" && properties.some(p => p.name === "toISOString")) return { type: "string", format: "date-time" };
      if (checker.getSignaturesOfType(type, SignatureKind.Call).length) return refuse(where, "function is not JSON");
      const methods = properties.filter(
        p => p.flags & SymbolFlags.Method || checker.getSignaturesOfType(checker.getTypeOfSymbol(p), SignatureKind.Call).length,
      );
      if (symName && UNSENDABLE.has(symName) && methods.length) return refuse(where, `${symName} is not JSON`);
      if (symName && !symName.startsWith("__") && methods.length > 3) return refuse(where, `${symName} has methods, not plain JSON data`);
      const indexes: Any[] = checker.getIndexInfosOfType(type);
      if (indexes.length > 1) return refuse(where, "more than one index signature is not supported");
      if (indexes.length && !(indexes[0].keyType.flags & TypeFlags.String)) return refuse(where, "index signature keys must be string");
      if (!properties.length && !indexes.length) return refuse(where, "{} allows anything; write Record<string, never> for an empty object");

      const more = indexes.length && !(indexes[0].valueType.flags & TypeFlags.Never) ? schemaOf(indexes[0].valueType, `${where}[key]`, depth + 1) : false;
      const members: Schema = {};
      const required: string[] = [];
      for (const prop of properties) {
        if (prop.name.includes("constraintBrand") || prop.name.includes("fnBrand")) continue;
        const at = `${where}.${prop.name}`;
        if (prop.name.startsWith("__@") || prop.name.startsWith("#")) refuse(at, "symbol or private member cannot be sent as JSON");
        else if (isNonPublicProperty(prop)) refuse(at, "private or protected class member cannot be sent as JSON");
        else if (prop.name === "__proto__") refuse(at, "__proto__ is not a safe JSON property name");
        else if (prop.flags & SymbolFlags.Accessor) refuse(at, "getter is not plain JSON data");
        else {
          const propType = checker.getTypeOfSymbol(prop);
          const optional = Boolean(prop.flags & SymbolFlags.Optional);
          // Accept `prop?: never` in discriminated unions: forbid via `additionalProperties: false` or `{ not: {} }`.
          if (optional && propType.flags & (TypeFlags.Never | TypeFlags.Undefined)) {
            if (more !== false) members[prop.name] = { not: {} };
            continue;
          }
          const schema = schemaOf(propType, at, depth + 1, optional);
          const desc = docTextOf(declarationOf(prop), at);
          members[prop.name] = { ...(desc && { description: desc }), ...schema };
          if (!optional) required.push(prop.name);
        }
      }

      const obj: Schema = { type: "object", properties: members, ...(required.length && { required }), additionalProperties: more };
      if (isNamedObj) {
        const defKey = allocateDefKey(symName!);
        defNames.set(type.id, defKey);
        defs[defKey] = obj;
        return { $ref: `#/$defs/${defKey}` };
      }
      return obj;
    } finally {
      visiting.delete(type.id);
    }
  }

  // AST helpers for `new App(...)`, `fn.register(...)`, and `fn.read/write/destructive(...)`.
  const isIdentOrAccess = (n: Any): boolean => Boolean(n && (ast.isIdentifier(n) || ast.isPropertyAccessExpression(n)));
  const isExportRef = (expr: Any, place: string | undefined): boolean => Boolean(place && isIdentOrAccess(expr) && symbolPlace(expr) === place);

  const findNamedProp = (obj: Any, propName: string, allowMethod = false): Any =>
    obj.properties.find(
      (p: Any) =>
        (ast.isPropertyAssignment(p) || ast.isShorthandPropertyAssignment(p) || (allowMethod && ast.isMethodDeclaration(p))) &&
        (ast.isIdentifier(p.name) || ast.isStringLiteral(p.name)) &&
        p.name.text === propName,
    );

  const resolveDeclIfIdent = (node: Any, name: string, initialSym?: Any): { decl?: Any; mutable: boolean } => {
    if (!isIdentOrAccess(node)) return { mutable: false };
    const decl = declarationOf(initialSym ? followAlias(initialSym) : symbolAtExpr(node));
    return { decl, mutable: Boolean(decl && checkMutableDeclaration(decl, name)) };
  };

  function unwrapFnBinding(
    expr: Any,
    name: string,
    entryProp?: Any,
    initialSym?: Any,
  ): { targetNode: Any; wrapperDecl?: Any; targetDecl?: Any; hasCustomInput: boolean } | undefined {
    let cur = unwrapped(expr);
    let wrapperDecl: Any;
    const seenPlaces = new Set<string>();
    let first = true;

    while (isIdentOrAccess(cur)) {
      const { decl, mutable } = resolveDeclIfIdent(cur, name, first ? initialSym : undefined);
      first = false;
      if (mutable) return undefined;
      if (!decl) break;
      const p = placed(decl);
      if (p) {
        if (seenPlaces.has(p)) break;
        seenPlaces.add(p);
      }
      wrapperDecl ??= decl;
      if (ast.isVariableDeclaration(decl) && decl.initializer) cur = unwrapped(decl.initializer);
      else break;
    }

    if (cur && ast.isCallExpression(cur)) {
      const callee = unwrapped(cur.expression);
      if (
        ast.isPropertyAccessExpression(callee) &&
        ["read", "write", "destructive"].includes(callee.name.text) &&
        isExportRef(unwrapped(callee.expression), fnExportPlace)
      ) {
        const arg0 = unwrapped(cur.arguments[0]);
        if (!arg0) return refused.push(`${name}: missing function argument`), undefined;
        if (ast.isObjectLiteralExpression(arg0)) {
          const runProp = findNamedProp(arg0, "run", true);
          if (!runProp) return refused.push(`${name}: missing run function in schema declaration`), undefined;
          if (ast.isMethodDeclaration(runProp)) return { targetNode: runProp, wrapperDecl, targetDecl: runProp, hasCustomInput: true };
          const shorthand = ast.isShorthandPropertyAssignment(runProp);
          const runVal = shorthand ? runProp.name : unwrapped(runProp.initializer);
          const { decl, mutable } = resolveDeclIfIdent(runVal, name, shorthand ? checker.getShorthandAssignmentValueSymbol(runProp) : undefined);
          return mutable ? undefined : { targetNode: runVal, wrapperDecl, targetDecl: decl ?? runProp, hasCustomInput: true };
        }
        const { decl, mutable } = resolveDeclIfIdent(arg0, name);
        return mutable ? undefined : { targetNode: arg0, wrapperDecl, targetDecl: decl ?? entryProp ?? wrapperDecl, hasCustomInput: false };
      }
    }

    // Verify non-direct expressions carry `HolonFn` (`fnBrand`) — rejects bare functions and helpers.
    const exprType = initialSym ? checker.getTypeOfSymbol(followAlias(initialSym)) : checker.getTypeAtLocation(expr);
    if (!isHolonFnType(exprType)) {
      refused.push(`${name}: must be declared with fn.read, fn.write, or fn.destructive`);
      return undefined;
    }
    return { targetNode: expr, wrapperDecl, targetDecl: wrapperDecl ?? entryProp, hasCustomInput: false };
  }

  function collectFunctionsArg(fnObj: Any, siteKey: string, entries: ExtractedEntry[]): void {
    const val = unwrapped(fnObj);
    const collectNamespace = (nsIdent: Any): void => {
      const holder = declarationOf(checker.getSymbolAtLocation(nsIdent));
      if (!holder || !ast.isNamespaceImport(holder)) {
        refused.push(`${shown}: only namespace imports (import * as ...) may be spread or passed directly`);
        return;
      }
      const modSym = checker.getSymbolAtLocation(holder.parent.parent.moduleSpecifier);
      for (const exp of (modSym ? checker.getExportsOfModule(modSym) : []) as Any[]) {
        const target = followAlias(exp);
        if (!(target.flags & SymbolFlags.Value)) continue;
        const decl = declarationOf(target);
        if (!decl || checkMutableDeclaration(decl, exp.name)) continue;
        if (!isHolonFnType(checker.getTypeOfSymbol(target))) {
          refused.push(`${exp.name}: exported from namespace without fn.read, fn.write, or fn.destructive`);
          continue;
        }
        const inner =
          ast.isVariableDeclaration(decl) && decl.initializer
            ? unwrapFnBinding(decl.initializer, exp.name)
            : { targetNode: decl, wrapperDecl: decl, targetDecl: decl, hasCustomInput: false };
        if (inner) entries.push({ name: exp.name, ...inner, wrapperDecl: inner.wrapperDecl ?? decl, siteKey });
      }
    };

    if (val && ast.isIdentifier(val)) return collectNamespace(val);
    if (!val || !ast.isObjectLiteralExpression(val)) {
      refused.push(`${shown}: functions must be an object literal or namespace import`);
      return;
    }

    for (const prop of val.properties) {
      if (ast.isSpreadAssignment(prop)) {
        const spreadExpr = unwrapped(prop.expression);
        if (!ast.isIdentifier(spreadExpr)) refused.push(`${shown}: only namespace imports (import * as ...) may be spread in functions`);
        else collectNamespace(spreadExpr);
        continue;
      }
      const shorthand = ast.isShorthandPropertyAssignment(prop);
      if (!shorthand && !ast.isPropertyAssignment(prop)) {
        refused.push(`${shown}: list functions by name in functions`);
      } else if (!ast.isIdentifier(prop.name) && !ast.isStringLiteral(prop.name)) {
        refused.push(`${shown}: computed function names are not allowed`);
      } else {
        const inner = unwrapFnBinding(
          shorthand ? prop.name : unwrapped(prop.initializer),
          prop.name.text,
          prop,
          shorthand ? checker.getShorthandAssignmentValueSymbol(prop) : undefined,
        );
        if (inner) entries.push({ name: prop.name.text, entryProp: prop, ...inner, siteKey });
      }
    }
  }

  // Walk the source file for `new App(...)` and `fn.register(...)` call sites.
  const entries: ExtractedEntry[] = [];
  const siteLines = new Map<number, string[]>();
  const recordSite = (pos: number): string => {
    const lc = source.getLineAndCharacterOfPosition(pos);
    const siteKey = `${lc.line + 1}:${lc.character + 1}`;
    const list = siteLines.get(lc.line + 1) ?? [];
    list.push(siteKey);
    siteLines.set(lc.line + 1, list);
    return siteKey;
  };

  (function visit(node: Any) {
    if (ast.isNewExpression(node) && isExportRef(unwrapped(node.expression), appExportPlace)) {
      const siteKey = recordSite(node.getStart(source));
      const cfg = unwrapped(node.arguments?.[0]);
      if (!cfg || !ast.isObjectLiteralExpression(cfg)) {
        refused.push(`${shown}: pass a plain configuration object directly to new App(...)`);
      } else {
        const fnProp = findNamedProp(cfg, "functions");
        if (!fnProp) refused.push(`${shown}: new App(...) requires a functions property`);
        else collectFunctionsArg(ast.isShorthandPropertyAssignment(fnProp) ? fnProp.name : fnProp.initializer, siteKey, entries);
      }
    } else if (ast.isCallExpression(node)) {
      const callee = unwrapped(node.expression);
      if (ast.isPropertyAccessExpression(callee) && callee.name.text === "register" && isExportRef(unwrapped(callee.expression), fnExportPlace)) {
        collectFunctionsArg(node.arguments[1], recordSite(callee.name.getStart(source)), entries);
      }
    }
    node.forEachChild(visit);
  })(source);

  if (!siteLines.size) {
    if (requireHolonImport) throw new Error(`${shown}: no new App(...) or fn.register(...) call found`);
    return undefined;
  }
  if (!hasStrictNullChecks) {
    throw new Error(`strict or strictNullChecks is required in ${posix(relative(root, configPath))}`);
  }

  const perSite: Record<string, Record<string, Signature>> = {};
  for (const keys of siteLines.values()) for (const sk of keys) perSite[sk] = {};

  const isObjectSchemaBranch = (b: Schema): boolean => {
    const r = b.$ref?.startsWith("#/$defs/") ? defs[b.$ref.slice("#/$defs/".length)] : b;
    return r?.type === "object" || (Array.isArray(r?.anyOf) && (r.anyOf as Schema[]).every(isObjectSchemaBranch));
  };

  const toObjectSchema = (schema: Schema, label: string, before: number, hint: string): Schema | undefined => {
    if (schema.type === "object" || (schema.anyOf && (schema.anyOf as Schema[]).every(isObjectSchemaBranch))) {
      return { ...(schema.type ? schema : { type: "object", ...schema }), ...(Object.keys(defs).length && { $defs: defs }) };
    }
    if (refused.length === before) refused.push(`${label}: ${hint}`);
    return undefined;
  };

  const isStringLike = (p: Any): boolean =>
    Boolean(
      p.flags & (TypeFlags.String | TypeFlags.StringLiteral | TypeFlags.TemplateLiteral) ||
        (p.flags & TypeFlags.Intersection && flattenIntersection(p).some(sub => sub.flags & (TypeFlags.String | TypeFlags.StringLiteral))),
    );

  for (const { name, targetNode, entryProp, wrapperDecl, targetDecl, hasCustomInput, siteKey } of entries) {
    if (!VALID_NAME.test(name)) { refused.push(`${name}: invalid function name`); continue; }
    if (RESERVED_NAMES.has(name)) { refused.push(`${name}: "${name}" is a reserved JavaScript name and cannot be used as a function name`); continue; }

    const callable: Any[] = checker.getSignaturesOfType(checker.getTypeAtLocation(targetNode), SignatureKind.Call);
    if (callable.length !== 1) { refused.push(`${name}: must have a single call signature`); continue; }
    const [sig] = callable;
    const sigDecl = resolved(sig.declaration);

    // Search doc comments in order: property entry, wrapper const declaration, underlying function declaration.
    let desc = "";
    const seenDocNodes = new Set<string>();
    for (const cand of [entryProp, statementOf(wrapperDecl), statementOf(targetDecl), statementOf(sigDecl)]) {
      if (!cand) continue;
      const key = placed(cand);
      if (key && seenDocNodes.has(key)) continue;
      if (key) seenDocNodes.add(key);
      if ((desc = docTextOf(cand, name))) break;
    }
    if (!desc) refused.push(`${name}: needs a doc comment directly above it`);

    const signed: Signature = { description: desc, ...(hasCustomInput && { customInput: true }) };

    const unwrapOptionalParam = (paramType: Any, index: number): Any => {
      const pAst = sigDecl?.parameters?.[index];
      const optional = Boolean((sig.parameters[index]?.flags & SymbolFlags.Optional) || pAst?.initializer || pAst?.questionToken);
      if (!optional || !(paramType.flags & TypeFlags.Union)) return paramType;
      const parts = (paramType.getTypes() as Any[]).filter(t => !(t.flags & TypeFlags.Undefined));
      return parts.length === 1 ? parts[0]! : paramType;
    };

    const checkCtxParam = (t: Any): void => {
      if (isConfirmedLike(t)) signed.confirmed = true;
      else if (!isContextLike(t)) refused.push(`${name}: second parameter must be Context or Confirmed<T>`);
    };

    resetDefs();
    const pCount: number = sig.parameters.length;
    if (pCount > 2) {
      refused.push(`${name}: takes at most two parameters: (input, ctx)`);
    } else if (hasCustomInput) {
      if (pCount === 1 && isConfirmedLike(unwrapOptionalParam(checker.getParameterType(sig, 0), 0))) {
        refused.push(`${name}: run with input schema must take (input, ctx), not Confirmed alone`);
      } else if (pCount === 2) {
        checkCtxParam(unwrapOptionalParam(checker.getParameterType(sig, 1), 1));
      }
    } else if (pCount === 0) {
      signed.noInput = true;
    } else {
      const p0 = unwrapOptionalParam(checker.getParameterType(sig, 0), 0);
      if (pCount === 1 && (isConfirmedLike(p0) || isContextLike(p0))) {
        signed.noInput = true;
        if (isConfirmedLike(p0)) signed.confirmed = true;
      } else if (isForbiddenIdentityType(p0)) {
        refused.push(`${name}: Context, Confirmed, Principal, or Caller cannot be the input parameter`);
      } else {
        if (pCount === 2) checkCtxParam(unwrapOptionalParam(checker.getParameterType(sig, 1), 1));
        // Refuse any Context member or Caller/Principal type nested inside input properties.
        if (p0.flags & (TypeFlags.Object | TypeFlags.Intersection)) {
          for (const prop of propsOf(p0)) {
            const pt = checker.getTypeOfSymbol(prop);
            const ptParts = pt.flags & TypeFlags.Union ? pt.getTypes() : [pt];
            if (contextMemberPlaces.has(placed(declarationOf(prop)) ?? "?") || ptParts.some((ptp: Any) => isForbiddenIdentityType(ptp))) {
              refused.push(`${name} input.${prop.name}: Holon identity/context cannot be an input argument; take Context as the second parameter`);
            }
          }
        }
        sending = false;
        const before = refused.length;
        const inputSchema = toObjectSchema(schemaOf(p0, `${name} input`), `${name} input`, before, "must be an object (or union of objects) of named arguments");
        if (inputSchema) signed.inputSchema = inputSchema;
      }
    }

    // Output schema
    resetDefs();
    const returned = checker.getAwaitedType(checker.getReturnTypeOfSignature(sig));
    const retParts: Any[] = returned.flags & TypeFlags.Union ? returned.getTypes() : [returned];
    const nonVoid = retParts.filter(p => !(p.flags & (TypeFlags.Void | TypeFlags.Undefined)));
    if (nonVoid.every(isStringLike)) {
      if (nonVoid.length) signed.text = true;
    } else if (nonVoid.length !== retParts.length) {
      refused.push(`${name} result: cannot be undefined; return an object or throw ToolError`);
    } else if (!sigDecl?.type) {
      refused.push(`${name} result: write an explicit return type so undeclared fields are never exposed`);
    } else {
      sending = true;
      const before = refused.length;
      const outputSchema = toObjectSchema(schemaOf(returned, `${name} result`), `${name} result`, before, "must be an object (or union of objects), string, or void");
      sending = false;
      if (outputSchema) signed.outputSchema = outputSchema;
    }

    perSite[siteKey]![name] = signed;
  }

  if (refused.length) throw new Error(`cannot read functions from types:\n  ${[...new Set(refused)].join("\n  ")}`);

  // Build `@sites` with both `${line}:${col}` and unique `${line}` keys, plus non-colliding top-level entries.
  const sitesOut: Record<string, SiteSignatures> = {};
  for (const [line, keys] of siteLines) {
    for (const sk of keys) sitesOut[sk] = perSite[sk]!;
    if (keys.length === 1) sitesOut[`${line}`] = perSite[keys[0]!]!;
  }

  const COLLIDED = Symbol();
  const topLevel: Record<string, unknown> = {};
  const seenNames = new Map<string, string | typeof COLLIDED>();
  for (const siteMap of Object.values(perSite)) {
    for (const [fnName, sig] of Object.entries(siteMap)) {
      const serialized = JSON.stringify(sig);
      const prev = seenNames.get(fnName);
      if (prev === undefined) {
        seenNames.set(fnName, serialized);
        topLevel[fnName] = sig;
      } else if (prev !== serialized) {
        seenNames.set(fnName, COLLIDED);
        delete topLevel[fnName];
      }
    }
  }
  if (Object.keys(sitesOut).length > 0) topLevel["@sites"] = sitesOut;
  return topLevel as Signatures;
}

/** Reads the signatures of every `new App(...)` and `fn.register(...)` call site in `file`. */
export function derive(file: string, options?: DeriveOptions): Signatures {
  const absFile = resolve(file);
  const packaged = findUp(dirname(absFile), "package.json");
  if (!packaged) throw new Error(`${file} is not inside an app with a package.json`);
  const root = dirname(packaged);
  const config = findUp(dirname(absFile), "tsconfig.json");
  if (!config) throw new Error("reading functions from their types needs a tsconfig.json in the app's directory or above it");

  return withTsSession(root, packaged, options?.clients, (api, ast, client) => {
    const realFile = existsSync(absFile) ? realpathSync(absFile) : absFile;
    let fallback: { project: Any; configPath: string } | undefined;
    for (const cfg of collectConfigs(config)) {
      const project = client.createSnapshot({ openProjects: [cfg] }).getConfiguredProject(cfg);
      if (!project) continue;
      fallback ??= { project, configPath: cfg };
      const source = project.program.getSourceFile(absFile) ?? project.program.getSourceFile(realFile);
      if (source) return deriveFromProject(project, source, root, cfg, api, ast, true)!;
    }
    if (!fallback) throw new Error(`${config} could not be opened as a project`);
    throw new Error(`${posix(relative(root, absFile))} is not among the files of ${posix(relative(root, fallback.configPath))}`);
  });
}

/**
 * Reads all `new App(...)` and `fn.register(...)` files in an app rooted at `root` and returns the frozen
 * `.holon/signatures.json` bundle (`{ version: 1, files }`).
 */
export function deriveAll(root: string, options?: DeriveOptions): DerivedBundle {
  const absRoot = realpathSync(resolve(root));
  const packaged = join(absRoot, "package.json");
  if (!existsSync(packaged)) throw new Error(`${root} does not contain a package.json`);
  const config = join(absRoot, "tsconfig.json");
  if (!existsSync(config)) throw new Error(`${root} does not contain a tsconfig.json`);

  return withTsSession(absRoot, packaged, options?.clients, (api, ast, client) => {
    const files: Record<string, Signatures> = {};
    const visited = new Set<string>();
    for (const cfg of collectConfigs(config)) {
      const project = client.createSnapshot({ openProjects: [cfg] }).getConfiguredProject(cfg);
      if (!project) continue;
      for (const fileName of project.program.getSourceFileNames() as string[]) {
        if (/\.(?:d\.[cm]?ts)$/.test(fileName)) continue;
        const sfPath = existsSync(fileName) ? realpathSync(fileName) : resolve(fileName);
        if (visited.has(sfPath)) continue;
        const rel = posix(relative(absRoot, sfPath));
        if (isAbsolute(rel) || rel.startsWith("../") || rel === ".." || rel.includes("node_modules/")) continue;
        const sf = project.program.getSourceFile(fileName);
        if (!sf || sf.isDeclarationFile) continue;
        visited.add(sfPath);
        const derived = deriveFromProject(project, sf, absRoot, cfg, api, ast, false);
        if (derived) files[rel] = derived;
      }
    }
    return { version: 1, files };
  });
}
