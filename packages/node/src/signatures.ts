import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { specTypeSchemas, type JsonSchemaType } from "@modelcontextprotocol/server";
import type * as Ast from "typescript/ast";
import type * as Api from "typescript/sync";
import type { Signature, Signatures } from "./index.js";
import type { FileRules } from "./ext/files.shared.js";
import { EFFECTS, refusal, type Effect } from "./holder.js";
import { TAKEN, isRecord } from "./protocol.js";

const SERVER_FIELDS = ["name", "version", "description", "title", "websiteUrl"] as const;
/** App metadata read from `server.json` when omitted from `new App(...)`. */
export type ServerDefaults = { [Field in (typeof SERVER_FIELDS)[number]]?: string };

/** The app's functions cannot be read from their types, because the app has no TypeScript 7.1 or later. */
export class MissingTypeScript extends Error { override name: string = "MissingTypeScript"; }

/** What `.holon/signatures.json` holds: the signatures of each file that declares functions, by its path in the app. */
export interface DerivedBundle {
  version: 1;
  files: Record<string, Signatures>;
  /** The SHA-256 of each of those files, which are read again once they change. */
  hashes?: Record<string, string>;
  servers?: Record<string, ServerDefaults>;
}

export const keyOf = (root: string, file: string): string => relative(root, file).split(sep).join("/");
export const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

export function findUp(from: string, ...target: string[]): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ...target))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

export function readServerDefaults(file: string): ServerDefaults | undefined {
  const dir = isAbsolute(file) ? findUp(dirname(file), "server.json") : undefined;
  if (!dir) return undefined;
  const path = join(dir, "server.json");
  const written: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(written)) throw new TypeError(`${path} must contain a JSON object`);
  return Object.fromEntries(SERVER_FIELDS.filter(field => typeof written[field] === "string").map(field => [field, written[field]]));
}

type Kind = "fn" | "event" | "update" | "cancel" | "result";
type TypeScript = { api: typeof Api; ast: typeof Ast };

const HOME = "holon-sh";
const VALID_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const RESERVED_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype", ...Object.keys(TAKEN)]);
const DEEPEST = 64;
/** The keyword that marks the id of a task in a signature. Callers don't see it. */
export const TASK_ID = "x-holon-task-id";
const PLATFORM_FILE = /(?:^|[/\\])(?:lib\.(?:dom|webworker)(?:\.[^/\\]+)?\.d\.ts|@types[/\\]node[/\\]buffer\.d\.ts|undici-types[/\\]file\.d\.ts)$/;

const CONSTRAINTS: Record<string, { on: string; schema: (values: string[]) => JsonSchemaType & Partial<FileRules> }> = {
  ...Object.fromEntries(([
    ["minimum", "number", Math.max], ["maximum", "number", Math.min],
    ["exclusiveMinimum", "number", Math.max], ["exclusiveMaximum", "number", Math.min],
    ["minLength", "string", Math.max], ["maxLength", "string", Math.min],
    ["minItems", "array", Math.max], ["maxItems", "array", Math.min],
    ["maxSize", "file", Math.min],
  ] as const).map(([key, on, pick]) => [key, { on, schema: (values: string[]) => ({ [key]: pick(...values.map(Number)) }) }])),
  integer: { on: "number", schema: () => ({ type: "integer" }) },
  accept: { on: "file", schema: accept => ({ accept }) },
  taskId: { on: "string", schema: () => ({ [TASK_ID]: true }) as JsonSchemaType },
  format: { on: "string", schema: ([format, ...others]) => { if (others.length) throw new Error(`conflicting string formats: ${[format, ...others].join(", ")}`); return { format }; } },
  pattern: { on: "string", schema: patterns => (patterns.forEach(pattern => new RegExp(pattern, "u")), patterns.length === 1 ? { pattern: patterns[0] } : { allOf: patterns.map(pattern => ({ pattern })) }) },
};

// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md#file-arguments
const FILE_INPUT: JsonSchemaType = {
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    name: { type: "string" },
    mimeType: { type: "string" },
    size: { type: "integer", minimum: 0 },
    digest: { type: "object", properties: { algorithm: { const: "sha-256" }, value: { type: "string" } }, required: ["algorithm", "value"] },
    data: { type: "string" },
  },
  required: ["id", "mimeType", "size"],
};

const ANYTHING: JsonSchemaType = {};
const refName = (ref: string) => ref.slice("#/$defs/".length);
const literalsOf = (schema: JsonSchemaType) => ("const" in schema ? [schema.const] : schema.enum);
const kindsOf = (schema: JsonSchemaType) => literalsOf(schema)?.map(value => typeof value as string) ?? (schema.type && [schema.type === "integer" ? "number" : schema.type]);
const memberOf = ({ properties = {}, additionalProperties = ANYTHING }: JsonSchemaType, key: string) => (Object.hasOwn(properties, key) ? properties[key]! : additionalProperties);
const rulesOf = (schema: JsonSchemaType) => ("x-mcp-file" in schema ? schema["x-mcp-file"] as Partial<FileRules> : undefined);
const isStated = (most: number | undefined): most is number => Number.isSafeInteger(most) && most! > 0;

function isTextOrNumber(schema: JsonSchemaType | boolean | undefined): boolean {
  if (typeof schema !== "object") return false;
  if (schema.anyOf) return schema.anyOf.every(isTextOrNumber);
  if (schema.type) return ["string", "number", "integer"].includes(String(schema.type));
  return (schema.enum ?? [schema.const]).every(value => typeof value === "string" || typeof value === "number");
}

function hasRowId(schema: JsonSchemaType | boolean | undefined, defs: JsonSchemaType["$defs"], seen = new Set<JsonSchemaType>()): boolean {
  if (typeof schema !== "object" || seen.has(schema)) return false;
  const next = new Set(seen).add(schema);
  if (schema.$ref) return hasRowId(defs?.[refName(schema.$ref)], defs, next);
  if (schema.anyOf) return schema.anyOf.length > 0 && schema.anyOf.every(branch => hasRowId(branch, defs, next));
  return schema.type === "object" && Boolean(schema.required?.includes("id")) && isTextOrNumber(schema.properties?.id);
}

// https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation#requested-schema
const fitsForm = (field: JsonSchemaType | boolean) => isDeepStrictEqual(specTypeSchemas.PrimitiveSchemaDefinition["~standard"].validate(field), { value: field });

const APART = 0, ALIKE = 1, MISTAKEN = 2;

function mistakesFile(branches: NonNullable<JsonSchemaType["anyOf"]>, resolve: (schema: JsonSchemaType) => JsonSchemaType): boolean {
  const met = new Map<JsonSchemaType, Map<JsonSchemaType, number>>();
  const compare = (one: JsonSchemaType | boolean, other: JsonSchemaType | boolean): number => {
    if (typeof one !== "object" || typeof other !== "object") return APART;
    const [a, b] = [resolve(one), resolve(other)];
    const known = met.get(a) ?? met.set(a, new Map()).get(a)!;
    if (!known.has(b)) known.set(b, ALIKE).set(b, shared(a, b));
    return known.get(b)!;
  };
  const shared = (a: JsonSchemaType, b: JsonSchemaType): number => {
    if (a.anyOf) return Math.max(...a.anyOf.map(part => compare(part, b)));
    if (b.anyOf) return Math.max(...b.anyOf.map(part => compare(a, part)));
    for (const of of [kindsOf, literalsOf]) {
      const [some, others] = [of(a), of(b)];
      if (some && others && !some.some(each => others.includes(each))) return APART;
    }
    const members = new Map(Object.keys({ ...a.properties, ...b.properties }).map(key => [key, compare(memberOf(a, key), memberOf(b, key))]));
    if ([...(a.required ?? []), ...(b.required ?? [])].some(key => members.get(key) === APART)) return APART;
    const items = a.items || b.items ? compare(a.items ?? ANYTHING, b.items ?? ANYTHING) : ALIKE;
    return isDeepStrictEqual(rulesOf(a), rulesOf(b)) ? Math.max(ALIKE, items, ...members.values()) : MISTAKEN;
  };
  return branches.some((one, index) => branches.slice(index + 1).some(other => compare(one, other) === MISTAKEN));
}

function read({ api, ast }: TypeScript, project: Api.Project, home: Api.Symbol, source: Ast.SourceFile): Signatures {
  const { checker, program } = project;
  const { TypeFlags, SymbolFlags, SignatureKind } = api;
  const PRIMITIVES = [[TypeFlags.StringLike, "string"], [TypeFlags.Number, "number"], [TypeFlags.Boolean, "boolean"], [TypeFlags.Null, "null"]] as const;
  const REFUSED_FLAGS = [
    [TypeFlags.EnumLike, "a TypeScript enum does not run in Node.js, which only strips types; use a string literal union or `as const`"],
    [TypeFlags.Any, "any says nothing; name the type"],
    [TypeFlags.Unknown, "unknown says nothing; use a concrete type or Json"],
  ] as const;
  const unalias = (symbol: Api.Symbol | undefined) => (symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
  const exported = (name: string) => {
    const symbol = unalias(checker.getMemberInModuleExports(home, name));
    return symbol && checker.getDeclaredTypeOfSymbol(symbol);
  };
  const app = exported("App");
  const [fn, task, eventFn] = ["fn", "task", "event"].map(name => app && checker.getTypeOfPropertyOfType(app, name));
  if (!fn || !task || !eventFn) return {};
  const taskFn = exported("TaskFn")!.getSymbol();

  const refused = new Set<string>();
  const lineOf = (node: Ast.Node) => `${node.getSourceFile().fileName}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  let reading: Ast.Node = source;
  const refuse = (where: string, why: string): JsonSchemaType => (refused.add(`${lineOf(reading)}: ${where}: ${why}`), {});
  const unwrap = (type: Api.Type): Api.Type => (type.flags & TypeFlags.Substitution ? checker.getBaseConstraintOfType(type) ?? type : type);
  const declarationOf = (symbol: Api.Symbol | undefined): Ast.Node | undefined => (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve(project);
  const partsOf = (type: Api.Type): readonly Api.Type[] => {
    const base = unwrap(type);
    return base.isUnionType() ? base.getTypes().map(unwrap) : [base];
  };
  const present = (type: Api.Type) => partsOf(type).filter(({ flags }) => !(flags & (TypeFlags.Undefined | TypeFlags.Void)));
  const membersOf = (symbol: Api.Symbol) => present(checker.getTypeOfSymbol(symbol)).flatMap(type => checker.getPropertiesOfType(type));
  const identityFile = checker.getPropertyOfType(exported("Context")!, "caller")?.declarations[0]?.path;
  const json = partsOf(exported("Json")!);
  const isIn = (type: Api.Type, test: (base: Api.Type) => boolean): boolean => {
    const base = unwrap(type);
    return test(base) || (base.isIntersectionType() && base.getTypes().some(part => isIn(part, test)));
  };
  const isText = (type: Api.Type): boolean => isIn(type, base => Boolean(base.flags & TypeFlags.StringLike));
  const isPlatformFile = (type: Api.Type): boolean => {
    const symbol = unwrap(type).getSymbol();
    return symbol?.name === "File" && symbol.declarations.some(decl => PLATFORM_FILE.test(decl.path));
  };

  function docOf(node: Ast.Node | undefined, climb = false): string {
    if (climb && node) {
      if (ast.isFunctionLike(node) && ast.isVariableDeclaration(node.parent)) node = node.parent;
      if (ast.isVariableDeclaration(node) && ast.isVariableDeclarationList(node.parent) && node.parent.declarations[0] === node) node = node.parent.parent;
    }
    if (!node) return "";
    const { text } = node.getSourceFile();
    const above = ast.getLeadingCommentRanges(text, node.pos);
    const last = (above ?? ast.getTrailingCommentRanges(text, node.pos))?.at(-1);
    if (!last || !text.startsWith("/**", last.pos) || text.slice(last.end, node.getStart()).split("\n").length > (above ? 2 : 1)) return "";
    return text.slice(last.pos + 3, last.end - 2).split("\n").map(line => line.replace(/^\s*\*? ?/, "").trimEnd()).join("\n").trim();
  }

  function constrained(base: JsonSchemaType, type: Api.Type, where: string, kind = base.type ?? typeof base.const): JsonSchemaType & Partial<FileRules> {
    const constraints = checker.getPropertyOfType(type, "~holon.constraints");
    if (!constraints) return base;
    const schema: JsonSchemaType = { ...base };
    for (const keyword of membersOf(constraints)) {
      const { on, schema: described } = CONSTRAINTS[keyword.name]!;
      try {
        if (on !== kind) throw new Error(`${keyword.name} only applies to ${on}`);
        const values = membersOf(keyword).map(({ name }) => name);
        if (!values.length) throw new Error(`${keyword.name} needs a literal type; add \`as const\` to the value it comes from`);
        Object.assign(schema, described(values));
      } catch (error) {
        refuse(where, error instanceof Error ? error.message : String(error));
      }
    }
    for (const [least, most] of [[schema.minimum, schema.maximum], [schema.minLength, schema.maxLength], [schema.minItems, schema.maxItems]])
      if (least !== undefined && most !== undefined && least > most) refuse(where, `unsatisfiable bounds: at least ${least} and at most ${most}`);
    return schema;
  }

  function objectOf(root: Api.Type, place: string, sending: boolean): [schema: JsonSchemaType, files: number, value: boolean] {
    const defs = new Map<Api.Type, { name?: string }>();
    const byName = new Map<string, JsonSchemaType>();
    let unnamed = 0;
    const claim = (type: Api.Type, fallback = false): string | undefined => {
      const symbol = type.getSymbol()?.name;
      const name = symbol && !symbol.startsWith("__") && !byName.has(symbol) ? symbol : fallback ? `__${++unnamed}` : undefined;
      if (name) byName.set(name, {});
      return name;
    };

    function schemaOf(rawType: Api.Type, where: string, depth: number, optional = false): JsonSchemaType {
      const type = unwrap(rawType);
      const { flags } = type, inside = depth + 1, presentParts = present(type);
      if (presentParts.length === json.length && presentParts.every(part => json.includes(part))) return {};
      if (depth > DEEPEST) throw new Error(`${lineOf(reading)}: ${place}: a type in it nests without end; use Json of ${HOME} for free-form JSON`);
      const refusedFlag = REFUSED_FLAGS.find(([flag]) => flags & flag)?.[1];
      if (refusedFlag) return refuse(where, refusedFlag);
      if (!sending && flags & (TypeFlags.TemplateLiteral | TypeFlags.StringMapping)) return refuse(where, "template literal type is not checked; use string & Pattern<...>");
      if (type.isStringLiteralType() || type.isNumberLiteralType() || type.isBooleanLiteralType()) return { const: type.value };
      const primitive = PRIMITIVES.find(([flag]) => flags & flag)?.[1];
      if (primitive) return { type: primitive };

      if (isIn(type, isPlatformFile)) {
        if (sending) return refuse(where, "a function that returns a file returns exactly a File");
        const others = type.isIntersectionType() ? type.getTypes().filter(part => !isPlatformFile(part)) : [];
        if (others.flatMap(part => checker.getPropertiesOfType(part)).some(({ name }) => name !== "~holon.constraints")) return refuse(where, "only Accept and MaxSize narrow a File; check the rest in the function");
        return { type: "object", ...{ "x-mcp-file": constrained({}, type, where, "file") }, ...FILE_INPUT };
      }

      if (type.isIntersectionType()) {
        const base = type.getTypes().find(part => !(part.flags & TypeFlags.Object) || checker.isArrayType(part));
        if (base) return constrained(schemaOf(base, where, inside), type, where);
      }

      if (type.isUnionType()) {
        if (!optional && presentParts.length < type.getTypes().length) return refuse(where, "undefined is not JSON; use an optional property (`?`) or `| null`");
        const schemas = presentParts.map(part => schemaOf(part, where, inside));
        const literals = schemas.filter(schema => "const" in schema).map(schema => schema.const);
        const kinds = new Set(literals.map(value => typeof value));
        const named: JsonSchemaType = kinds.size === 1 && kinds.has("boolean") && literals.length === 2
          ? { type: "boolean" }
          : { ...(kinds.size === 1 && { type: [...kinds][0] }), enum: literals };
        const anyOf = [...(literals.length ? [named] : []), ...schemas.filter(schema => !("const" in schema))];
        return anyOf.length === 1 ? anyOf[0]! : { anyOf };
      }

      if (!(flags & (TypeFlags.Object | TypeFlags.Intersection))) return refuse(where, `${checker.typeToString(type)} has no JSON Schema`);
      if (type.isTypeReference() && checker.isArrayType(type)) return { type: "array", items: schemaOf(checker.getTypeArguments(type)[0]!, `${where}[]`, inside) };
      if (checker.isTupleType(type)) return refuse(where, "tuple is not supported; use an object with named members");
      if (checker.getSignaturesOfType(type, SignatureKind.Call).length) return refuse(where, "function is not JSON");

      const known = defs.get(type);
      if (known) return { $ref: `#/$defs/${(known.name ??= claim(type, true)!)}` };
      const properties = checker.getPropertiesOfType(type);
      if (!sending && identityFile && properties.some(({ declarations: [declaration] }) => declaration?.path === identityFile))
        return refuse(where, "a caller cannot say who it is in an argument; call context() inside the function");
      if (!sending && properties.some(property => {
        const node = declarationOf(property);
        return Boolean(node && ast.isPropertyAssignment(node) && checker.getPropertyOfType(checker.getTypeAtLocation(node.initializer), "~standard"));
      })) return refuse(where, "comes from a schema, whose rules its type does not carry; write the type out, with constraints such as Minimum<1>, and check the rest in the function");
      if (properties.some(property => property.flags & SymbolFlags.Method)) {
        if (sending && type.getSymbol()?.name === "Date") return { type: "string", format: "date-time" };
        return refuse(where, `${checker.typeToString(type)} has methods, so it is not JSON`);
      }
      const [index, ...others] = checker.getIndexInfosOfType(type);
      if (others.length || (index && !(index.keyType.flags & TypeFlags.String))) return refuse(where, "index signature keys must be string");
      if (!properties.length && !index) return refuse(where, "{} allows anything; write Record<string, never> for an empty object");

      const def = { name: depth ? claim(type) : undefined };
      defs.set(type, def);
      const additional = index && !(index.valueType.flags & TypeFlags.Never) && schemaOf(index.valueType, `${where}[key]`, inside);
      const members: Record<string, JsonSchemaType> = {};
      const required: string[] = [];
      for (const property of properties) {
        const at = `${where}.${property.name}`, declaration = declarationOf(property);
        const absent = Boolean(property.flags & SymbolFlags.Optional), held = checker.getTypeOfSymbol(property);
        const hidden = declaration && (ast.isPropertyDeclaration(declaration) || ast.isParameterDeclaration(declaration)) && ast.getCombinedModifierFlags(declaration) & (ast.ModifierFlags.Private | ast.ModifierFlags.Protected);
        if (/^(__@|#|~|__proto__$)/.test(property.name) || property.flags & SymbolFlags.Accessor || hidden) {
          refuse(at, "only a plain public property can be sent as JSON");
        } else if (absent && !present(held).some(({ flags }) => !(flags & TypeFlags.Never))) {
          if (additional) members[property.name] = { not: {} };
        } else {
          const description = docOf(declaration);
          members[property.name] = { ...(description && { description }), ...schemaOf(held, at, inside, absent) };
          if (!absent) required.push(property.name);
        }
      }
      const built: JsonSchemaType = { type: "object", properties: members, ...(required.length && { required }), ...((additional || !sending) && { additionalProperties: additional || false }) };
      if (def.name) return byName.set(def.name, built), { $ref: `#/$defs/${def.name}` };
      defs.delete(type);
      return built;
    }

    const before = refused.size;
    const schema = schemaOf(root, place, 0, true);
    const always = present(root).length === partsOf(root).length;
    const value = !(schema.anyOf ?? [schema]).every(part => typeof part === "object" && !("x-mcp-file" in part) && (part.$ref || part.type === "object")) || (sending && !always);
    if (refused.size === before && value && !sending) refuse(place, "must be an object (or union of objects) of named arguments");
    const resolveRef = (each: JsonSchemaType) => (each.$ref && byName.get(refName(each.$ref))) || each;
    const totals = new Map<JsonSchemaType, number | undefined>(), nested = new Set<JsonSchemaType>();

    function bytesOf(schema: JsonSchemaType | boolean | undefined, where: string): number {
      if (typeof schema !== "object") return 0;
      const held = resolveRef(schema), rules = rulesOf(held);
      if (rules) return isStated(rules.maxSize) ? rules.maxSize : (refuse(where, "a File needs its largest size in bytes; add & MaxSize<N>"), 1);
      if (totals.has(held)) return totals.get(held) ?? (nested.add(held), 0);
      totals.set(held, undefined);
      const { anyOf = [], items, maxItems, properties = {}, additionalProperties } = held;
      const branches = anyOf.map(branch => bytesOf(branch, where));
      if (branches.some(Boolean) && mistakesFile(anyOf, resolveRef)) refuse(where, "a file could be read as another type of this union; wrap each type in an object with a required property that only it has");
      const item = bytesOf(items, `${where}[]`);
      if (item && !isStated(maxItems)) refuse(where, "a list of files needs its largest length; add & MaxItems<N>");
      const unlisted = bytesOf(additionalProperties, `${where}[key]`);
      const total = Object.entries(properties).reduce((sum, [name, prop]) => sum + bytesOf(prop, `${where}.${name}`), Math.max(0, ...branches) + item * (maxItems ?? 1) + unlisted);
      if (unlisted || (total && nested.has(held))) refuse(where, "nothing says how many files this type holds; use a list of files & MaxItems<N>");
      totals.set(held, total);
      return total;
    }

    const files = refused.size === before ? bytesOf(schema, place) : 0;
    const whole: JsonSchemaType = value ? { properties: { result: schema }, ...(always && { required: ["result"] }) } : schema;
    return [{ type: "object", ...whole, ...(byName.size && { $defs: Object.fromEntries(byName) }) }, files, value];
  }

  const brandOf = (type: Api.Type, member: string, key = "~holon.fn") => {
    const brand = checker.getTypeOfPropertyOfType(type, key);
    return brand && checker.getTypeOfPropertyOfType(brand, member);
  };
  const effectOf = (type: Api.Type): Effect | undefined => {
    const effect = brandOf(type, "effect");
    return effect?.isStringLiteralType() ? EFFECTS.find(each => each === effect.value) : undefined;
  };
  const callsIn = (body: Ast.Node): [Ast.CallExpression, Api.Type][] => {
    const calls: Ast.CallExpression[] = [];
    (function visit(node: Ast.Node) { if (ast.isCallExpression(node)) calls.push(node); node.forEachChild(visit); })(body);
    if (!calls.length) return [];
    const callees = checker.getTypeAtLocation(calls.map(({ expression }) => expression));
    return calls.map((call, index) => [call, callees[index]!]);
  };
  const checkCalls = (ownerName: string, effect: Effect, body: Ast.Node | undefined) => {
    if (!body) return;
    for (const [{ expression }, callee] of callsIn(body)) {
      const called = effectOf(callee);
      const why = called && refusal({ name: ownerName, effect }, expression.getText(), called);
      if (why) refused.add(`${lineOf(expression)}: ${why}`);
    }
  };
  const resolvedDeclaration = (expr: Ast.Expression | undefined): Ast.Node | undefined =>
    declarationOf(unalias(expr && checker.getSymbolAtLocation(expr)));
  const callback = (expr: Ast.Expression | undefined, type: Api.Type | undefined) => {
    const parts = type ? present(type) : [];
    const sigs = parts.length === 1 ? checker.getSignaturesOfType(parts[0]!, SignatureKind.Call) : [];
    const sig = sigs.length === 1 ? sigs[0] : undefined;
    return { sig, expr, body: sig?.declaration?.resolve(project) ?? resolvedDeclaration(expr) };
  };
  const memberCallback = (obj: Ast.Expression | undefined, objType: Api.Type | undefined, prop: string) => {
    const member = obj && ast.isObjectLiteralExpression(obj) ? obj.properties.find(p => "name" in p && p.name && ast.isIdentifier(p.name) && p.name.text === prop) : undefined;
    const expr = member && (ast.isPropertyAssignment(member) ? member.initializer : ast.isShorthandPropertyAssignment(member) ? member.name : member) as Ast.Expression;
    return callback(expr, objType && checker.getTypeOfPropertyOfType(objType, prop));
  };
  const paramsOf = (sig: Api.Signature): readonly Api.Type[] =>
    sig.getParameters().flatMap((parameter, index) => {
      const [held, at] = [checker.getTypeOfSymbol(parameter), checker.getParameterType(sig, index)];
      return held !== at && checker.isTupleType(held) ? checker.getTypeArguments(held as Api.TypeReference) : [at];
    });
  const readInput = (signature: Signature, name: string, type: Api.Type | undefined) => {
    if (!type) return;
    const [inputSchema, maxInlineBytes] = objectOf(type, `${name} input`, false);
    Object.assign(signature, { inputSchema, ...(maxInlineBytes && { maxInlineBytes }) });
  };
  const answerOf = (name: string, answer: string, { $defs = {}, properties = {}, required = [] }: JsonSchemaType): Signature["answer"] => {
    const { description, ...takes } = (required.includes(answer) ? properties[answer] : {}) as JsonSchemaType;
    const form = (properties: object, required: readonly string[]) => ({ type: "object", properties, ...(required.length && { required }) }) as NonNullable<Signature["answer"]>["form"];
    if (takes.type === "boolean") return { name: answer, whole: false, form: form({}, []) };
    const [given, ...others] = (takes.anyOf ?? []).filter(part => typeof part === "object" && part.type !== "null") as JsonSchemaType[];
    if (!given || others.length) return void refuse(`${name} input.${answer}`, "an answer is a boolean, or a type or null, which it is when the person declines");
    const held = given.$ref ? $defs[refName(given.$ref)] as JsonSchemaType : given;
    const whole = held.type === "object";
    const fields = whole ? held.properties ?? {} : { [answer]: { ...(description && { description }), ...held } };
    const unfit = Object.keys(fields).filter(field => !fitsForm(fields[field]!)).map(field => (whole ? `${answer}.${field}` : answer));
    for (const at of Object.keys(fields).length ? unfit : [answer]) refuse(`${name} input.${at}`, "a form can't ask for it: MCP's forms hold text, numbers, and yes or no");
    return { name: answer, whole, form: form(fields, whole ? held.required ?? [] : [answer]) };
  };
  const describe = (call: Ast.CallExpression, expr: Ast.Expression | undefined, body: Ast.Node | undefined, name: string): string => {
    const description = [call.parent, resolvedDeclaration(expr), body].map(node => docOf(node, true)).find(Boolean);
    if (!description) refuse(name, "needs a doc comment directly above it");
    return description ?? "";
  };

  function declareSignature(name: string, kind: Kind, effect: Effect, call: Ast.CallExpression, outer: Ast.CallExpression): Signature | undefined {
    if (!VALID_NAME.test(name) || RESERVED_NAMES.has(name)) return void refuse(name, "is not a name a function can have");
    const arg0 = call.arguments[0]!;
    const arg0Type = checker.getTypeAtLocation(arg0);

    if (kind === "event") {
      const now = memberCallback(arg0, arg0Type, "now");
      const poll = memberCallback(arg0, arg0Type, "poll");
      if (!now.sig || !poll.sig) return void refuse(name, "app.event requires now and poll functions");
      checkCalls(`${name}'s now`, "read", now.body);
      checkCalls(name, "read", poll.body);
      const signature: Signature = { description: describe(call, poll.expr, poll.body, name), event: true };
      const nowParams = paramsOf(now.sig), pollParams = paramsOf(poll.sig);
      if (nowParams.length > 1) refuse(name, "now takes at most one parameter (input); call context() inside the function");
      if (pollParams.length > 2) refuse(name, "poll takes at most two parameters (input, since); call context() inside the function");
      const declaredInput = brandOf(checker.getTypeAtLocation(call), "input", "~holon.event");
      readInput(signature, name, (declaredInput && present(declaredInput).length ? declaredInput : undefined) ?? nowParams[0] ?? (pollParams.length === 2 ? pollParams[0] : undefined));
      if (!ast.isFunctionLike(poll.body) || !poll.body.type) return refuse(`${name} event`, "write an explicit return type on poll so undeclared fields are never exposed"), signature;
      const pollRet = unwrap(checker.getAwaitedType(poll.sig.getReturnType()) ?? poll.sig.getReturnType());
      if (!pollRet.isTypeReference() || !checker.isArrayType(pollRet)) return refuse(`${name} event`, "poll must return a list of row objects, each with an id"), signature;
      const before = refused.size;
      const [rowSchema, , isValue] = objectOf(checker.getTypeArguments(pollRet)[0]!, `${name} event`, true);
      if (refused.size === before) {
        if (isValue || !hasRowId(rowSchema, rowSchema.$defs)) refuse(`${name} event`, "each row must be an object with a required id (string or number)");
        signature.outputSchema = rowSchema;
      }
      return signature;
    }

    const declarator = kind === "fn" ? `app.fn.${effect === "read" ? "read" : "write"}` : kind;
    const { sig, expr, body } = callback(arg0, arg0Type);
    if (!sig) return void refuse(name, `${declarator} takes one function of (input?: { ... }), with its type written`);
    if (effectOf(arg0Type)) refuse(name, `${arg0.getText()} is already declared; pass ${declarator} an ordinary function`);
    checkCalls(name, effect, body);
    const options = call.arguments[1], optionsType = options && checker.getTypeAtLocation(options);
    for (const hook of ["confirm", "content"] as const) checkCalls(`${name}'s ${hook}`, "read", memberCallback(options, optionsType, hook).body);

    const signature: Signature = { description: describe(outer, expr, body, name) };
    const params = paramsOf(sig), type = checker.getTypeAtLocation(call);
    if (kind === "fn" && params.length > 1) refuse(name, "takes at most one parameter (input); call context() inside the function");
    const [answer, ...others] = kind === "update" && params[1] ? checker.getPropertiesOfType(params[1]) : [];
    if (kind === "update" && (!answer || others.length)) return void refuse(name, "takes the job and one named answer, with its type written");
    readInput(signature, name, kind === "fn" ? params[0] : brandOf(type, "input"));
    if (answer && signature.inputSchema?.properties?.[answer.name]) signature.answer = answerOf(name, answer.name, signature.inputSchema);
    const result = unwrap(brandOf(type, "output")!);
    const given = present(result);
    if (isPlatformFile(result)) signature.file = true;
    else if (!given.every(isText) && (!ast.isFunctionLike(body) || !body.type)) refuse(`${name} result`, "write an explicit return type so undeclared fields are never exposed");
    else if (given.length) {
      const [outputSchema, , value] = objectOf(result, `${name} result`, true);
      Object.assign(signature, { outputSchema, ...(value && { value }) });
    }
    return signature;
  }

  const { strict = true, strictNullChecks = strict } = program.getCompilerOptions();
  const declarators = new Map<Api.Type | undefined, ["fn" | "event", boolean]>([
    [checker.getTypeOfPropertyOfType(fn, "read"), ["fn", true]],
    [checker.getTypeOfPropertyOfType(fn, "write"), ["fn", false]],
    [fn, ["fn", false]],
    [eventFn, ["event", true]],
  ]);
  const follower = (callee: Api.Type): [Kind, boolean] | undefined => {
    const symbol = callee.getSymbol();
    return symbol && symbol.getParent() === taskFn ? [symbol.name as Kind, symbol.name === "result"] : undefined;
  };
  const found: Record<string, Signature> = {};
  for (const [call, callee] of callsIn(source)) {
    const matched = declarators.get(callee) ?? follower(callee);
    if (!matched) continue;
    if (!strictNullChecks) throw new Error(`strict or strictNullChecks is required in ${project.configFileName}`);
    reading = call;
    const [kind, isRead] = matched;
    const outer = ast.isCallExpression(call.parent) && checker.getTypeAtLocation(call.parent.expression) === task ? call.parent : call;
    const { parent: held } = outer;
    if (ast.isVariableDeclaration(held) && ast.isIdentifier(held.name) && held.parent.flags & ast.NodeFlags.Const && ast.isVariableStatement(held.parent.parent) && held.parent.parent.parent === source) {
      const effect: Effect = isRead ? "read" : (effectOf(checker.getTypeAtLocation(call)) ?? "destructive");
      const signature = declareSignature(held.name.text, kind, effect, call, outer);
      if (signature) found[held.name.text] = signature;
    } else {
      refused.add(`${lineOf(call)}: a function is named by its const, so write it at the top level of the file as export const name = ${call.expression.getText()}(...)`);
    }
  }
  if (refused.size) throw new Error(`cannot read functions from types:\n  ${[...refused].join("\n  ")}`);
  return found;
}

type ProjectFiles = Map<string, { text: string; signatures: Signatures }>;

interface CachedProjects extends Pick<DerivedBundle, "files"> {
  complete: boolean;
  flags: number;
  hashes: string[];
  dirs: string[];
  trees: string[];
  digest: string;
}

type FileCheck = string | Buffer | (() => string | undefined);

const SKIP_DIRS = new Set(["node_modules", ".git", ".holon"]);
const PKG_ROOT = /^(.*[/\\]node_modules[/\\](?:@[^/\\]+[/\\][^/\\]+|[^@/\\][^/\\]*))(?:[/\\]|$)/;
let selfStamp: string | undefined;
const cachePath = (config: string, tsSync: string) =>
  join(tmpdir(), `holon-signatures-${process.getuid?.() ?? 0}`, `${hashOf(`${selfStamp ??= hashOf(readFileSync(fileURLToPath(import.meta.url), "utf8"))}\0${tsSync}\0${config}`)}.json`);
const owned = (dir: string) => {
  const info = lstatSync(dir);
  return info.isDirectory() && (!process.getuid || info.uid === process.getuid());
};
const linkOf = (path: string) => {
  try { return realpathSync(path); }
  catch { return readlinkSync(path); }
};
const stripBom = (text: string) => text.replace(/^\uFEFF/, "");
const pkgRootOf = (path: string) => dirname(path).match(PKG_ROOT)?.[1];
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(each => typeof each === "string");
const isCache = (value: unknown): value is CachedProjects =>
  isRecord(value) && typeof value.complete === "boolean" && typeof value.flags === "number" && typeof value.digest === "string"
  && isRecord(value.files) && [value.hashes, value.dirs, value.trees].every(isStrings);
const dirOf = (baseDir: string, spec: string) => resolve(baseDir, spec.replace(/[*?][\s\S]*$/, "").replace(/[^/\\]*$/, ""));
const configRoots = (configDir: string, dir: string, raw: unknown): string[] => {
  if (!isRecord(raw)) return [];
  const at = (spec: string) => spec.replace(/^\$\{configDir\}(?=[/\\]|$)/, configDir);
  const list = (value: unknown) => (isStrings(value) ? value : []);
  const opts = isRecord(raw.compilerOptions) ? raw.compilerOptions : {};
  const base = [opts.baseUrl, opts.pathsBasePath].find((value): value is string => typeof value === "string");
  const pathsBase = resolve(dir, at(base ?? "."));
  return [
    ...list(raw.include).map(spec => (/[*?]|\.[cm]?[jt]sx?$|\.json$/i.test(spec) ? dirOf(dir, at(spec)) : resolve(dir, at(spec)))),
    ...list(raw.files).map(spec => dirOf(dir, at(spec))),
    ...[...list(opts.rootDirs), ...list(opts.typeRoots)].map(spec => resolve(dir, at(spec))),
    ...Object.values(isRecord(opts.paths) ? opts.paths : {}).flatMap(list).map(spec => dirOf(pathsBase, at(spec))),
  ];
};

function fingerprint(
  { hashes, dirs, trees, flags }: Pick<CachedProjects, "hashes" | "dirs" | "trees" | "flags">,
  texts?: Map<string, string | undefined>,
  verify?: { started: number; files: Map<string, FileCheck>; recent: boolean; recheck: boolean },
): string | undefined {
  const hash = createHash("sha256").update(`${flags}`);
  const match = new RegExp(`\\.[cm]?${flags & 1 ? "[jt]" : "t"}sx?$|${flags & 2 ? "\\.json$" : "^package\\.json$"}`);
  const recentDirs = new Set<string>();
  const scan = (roots: string[], recursive: boolean) => {
    const seen = new Set<string>(), found: string[] = [];
    const enter = (dir: string, scoped: boolean) => {
      if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir, realpathSync(dir), scoped);
    };
    const walk = (dir: string, real: string, scoped: boolean) => {
      if (verify && statSync(dir).ctimeMs >= verify.started) { verify.recent = true; recentDirs.add(dir).add(real); }
      if (!recursive || real !== dir) found.push(`${dir}\t${real}`);
      if (seen.has(real)) return;
      seen.add(real);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const { name } = entry;
        if (recursive ? SKIP_DIRS.has(name) : scoped && name.startsWith(".")) continue;
        const path = join(dir, name);
        const item = entry.isSymbolicLink() ? `${path}\t${linkOf(path)}` : path;
        if (!recursive) {
          found.push(item);
          if (scoped && name.startsWith("@")) enter(path, false);
        } else if (entry.isDirectory()) {
          walk(path, join(real, name), false);
        } else {
          if (entry.isSymbolicLink()) enter(path, false);
          if (match.test(name)) found.push(item);
        }
      }
    };
    for (const root of roots) enter(root, !recursive && basename(root) === "node_modules");
    hash.update(`\0${found.sort().join("\0")}\0`);
  };
  scan(dirs, false);
  scan(trees, true);
  const hasRecentAncestor = (path: string) => {
    for (let dir = dirname(path); recentDirs.size; dir = dirname(dir)) {
      if (recentDirs.has(dir)) return true;
      if (basename(dir) === "node_modules" || dirname(dir) === dir) return recentDirs.has(dirname(dir));
    }
    return false;
  };
  const matches = (path: string, buf: Buffer): boolean => {
    if (!verify) return true;
    const check = verify.files.get(path);
    if (typeof check === "string") return stripBom(buf.toString("utf8")) === check;
    if (Buffer.isBuffer(check)) return buf.equals(check);
    if (statSync(path).ctimeMs < verify.started && !hasRecentAncestor(path)) return true;
    return check ? stripBom(buf.toString("utf8")) === check() : (verify.recent = verify.recheck = true);
  };
  for (const path of hashes) {
    const buf = readFileSync(path);
    hash.update(`\0${path}\0${buf.length}\0`).update(buf);
    if (texts?.has(path)) texts.set(path, buf.toString("utf8"));
    if (!matches(path, buf)) return undefined;
  }
  return hash.digest("hex");
}

function readCache(target: string, wanted?: string): ProjectFiles | undefined {
  try {
    if (!owned(dirname(target))) return undefined;
    const cached: unknown = JSON.parse(readFileSync(target, "utf8"));
    if (!isCache(cached) || (wanted ? !Object.hasOwn(cached.files, wanted) : !cached.complete)) return undefined;
    const texts = new Map<string, string | undefined>(Object.keys(cached.files).map(path => [path, undefined]));
    if (fingerprint(cached, texts) !== cached.digest) return undefined;
    const files: ProjectFiles = new Map();
    for (const [path, signatures] of Object.entries(cached.files)) {
      const text = texts.get(path);
      if (text === undefined || !isRecord(signatures) || !Object.values(signatures).every(isRecord)) return undefined;
      files.set(path, { text, signatures: signatures as Signatures });
    }
    return files;
  } catch {
    return undefined;
  }
}

function writeCache(target: string, payload: CachedProjects): void {
  const dir = dirname(target);
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!owned(dir)) return;
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmp, target);
  } catch {
    try { unlinkSync(tmp); } catch {}
  }
}

function readProjects(root: string, wanted?: string): ProjectFiles {
  const require = createRequire(join(root, "app.ts"));
  let tsSync: string, tsAst: string;
  try {
    [tsSync, tsAst] = [require.resolve("typescript/sync"), require.resolve("typescript/ast")];
  } catch (cause) {
    throw new MissingTypeScript("reading functions from their types needs TypeScript 7.1 or later among the app's dependencies", { cause });
  }
  const directory = findUp(root, "tsconfig.json");
  if (!directory) throw new Error(`reading functions from their types needs a tsconfig.json in ${root}`);
  const config = join(directory, "tsconfig.json");
  const target = cachePath(config, tsSync);
  const cached = readCache(target, wanted);
  if (cached) return cached;
  const typescript: TypeScript = { api: require(tsSync), ast: require(tsAst) };
  const failing = (path: string) => (wanted ? path === wanted : !/^\.\.[/\\]/.test(relative(root, path)));
  const { ast } = typescript;
  const files: ProjectFiles = new Map();
  const hashPaths = new Set([tsSync]), verifiers = new Map<string, FileCheck>();
  const roots = new Set<string>(), watchedDirs = new Set<string>(), seen = new Set<string>();
  const visited: [string, Api.Program, Set<string>][] = [];
  let flags = 0, skipped = false, stale = false;
  const inNodeModules = (path: string) => /(?:^|[/\\])node_modules[/\\]/.test(relative(directory, path));
  const addRoot = (dir: string) => (basename(dir) === "node_modules" ? watchedDirs : roots).add(dir);
  const readSources = (project: Api.Project, sources: readonly Ast.SourceFile[]) => {
    const homes = new Set(sources.flatMap(file => file.statements).flatMap(stmt => {
      const home = ast.isImportDeclaration(stmt) && ast.isStringLiteral(stmt.moduleSpecifier) && stmt.moduleSpecifier.text === HOME ? project.checker.getSymbolAtLocation(stmt.moduleSpecifier) : undefined;
      return home ? [home] : [];
    }));
    return (source: Ast.SourceFile): Signatures => Object.assign({}, ...[...homes].map(home => read(typescript, project, home, source)));
  };
  const expectText = (path: string, text: string | undefined) => {
    const prev = verifiers.get(path);
    if (text === undefined || (typeof prev === "string" && prev !== text)) stale = true;
    else verifiers.set(path, text);
  };
  const trackAncestors = (from: string, watch = false) => {
    for (let dir = from; ; dir = dirname(dir)) {
      const pkg = join(dir, "package.json"), hasPkg = existsSync(pkg), isNm = basename(dir) === "node_modules";
      if (isNm) watch = false;
      else if (watch) { watchedDirs.add(dir); watch = !hasPkg; }
      if (!seen.has(dir)) {
        seen.add(dir);
        const nm = join(dir, "node_modules");
        if (!isNm) {
          watchedDirs.add(nm);
          if (existsSync(join(nm, "@types"))) roots.add(join(nm, "@types"));
        }
        if (hasPkg) hashPaths.add(pkg);
      } else if (!watch) break;
      if (dirname(dir) === dir) break;
    }
  };
  const trackFile = (path: string, watch = false) => {
    const pkgRoot = inNodeModules(path) ? pkgRootOf(path) : undefined;
    if (pkgRoot) roots.add(pkgRoot);
    trackAncestors(dirname(path), inNodeModules(path) ? !pkgRoot : watch);
  };
  const started = Date.now() - 2000;
  trackAncestors(dirname(tsSync));
  trackAncestors(directory);
  for (const path of hashPaths) {
    try { verifiers.set(path, readFileSync(path)); }
    catch { stale = true; }
  }
  const client = new typescript.api.API({ cwd: directory });
  try {
    const configs = new Set([config]);
    for (const each of configs) {
      const configDir = dirname(each);
      trackAncestors(configDir);
      const project = client.createSnapshot({ openProjects: [each] }).getConfiguredProject(each);
      if (!project) throw new Error(`${each} is not a TypeScript project`);
      const { program } = project;
      const ownedFiles = new Set<string>();
      visited.push([each, program, ownedFiles]);
      const options = program.getCompilerOptions();
      if (options.allowJs || options.checkJs) flags |= 1;
      if (options.resolveJsonModule) flags |= 2;
      addRoot(configDir);
      for (const rootDir of configRoots(configDir, configDir, { compilerOptions: project.parsedCommandLine.options })) addRoot(rootDir);
      for (const file of program.getConfigFileNames()) {
        const cfg = resolve(configDir, file);
        expectText(cfg, program.getConfigSourceFile(file)?.text);
        trackFile(cfg);
        hashPaths.add(cfg);
        for (const rootDir of configRoots(configDir, dirname(cfg), client.readConfigFile(cfg).config)) addRoot(rootDir);
      }
      for (const { path } of program.getProjectReferences() ?? []) configs.add(path.endsWith(".json") ? path : join(path, "tsconfig.json"));
      const sources = program.getSourceFileNames().flatMap(name => {
        const path = resolve(name);
        if (!inNodeModules(path)) return [program.getSourceFile(name)!];
        trackFile(path);
        hashPaths.add(path);
        if (!verifiers.has(path)) verifiers.set(path, () => program.getSourceFile(name)?.text);
        return [];
      });
      const deriveSource = readSources(project, sources);
      for (const source of sources) {
        const path = resolve(source.fileName);
        expectText(path, source.text);
        if (files.has(path)) continue;
        const disk = readFileSync(path, "utf8");
        const text = stripBom(disk) === source.text ? disk : source.text;
        roots.add(dirname(path));
        trackFile(path, /^\.\.[/\\]/.test(relative(configDir, path)));
        hashPaths.add(path);
        try {
          files.set(path, { text, signatures: deriveSource(source) });
          ownedFiles.add(path);
        } catch (error) {
          if (failing(path)) throw error;
          skipped = true;
        }
      }
      if (wanted && files.has(wanted)) break;
    }
    if (wanted && !files.has(wanted)) throw new Error(`${wanted} is not among the TypeScript files of ${config}, and functions are read from the types of a .ts file`);
    if (!stale) try {
      const entry = {
        complete: !skipped && visited.length === configs.size,
        flags,
        hashes: [...hashPaths],
        dirs: [...watchedDirs],
        trees: [...roots].sort((a, b) => a.length - b.length),
        files: Object.fromEntries([...files].map(([path, { signatures }]) => [path, signatures])),
      };
      const verify = { started, files: verifiers, recent: false, recheck: false };
      const digest = fingerprint(entry, undefined, verify);
      const unchanged = (cfg: string, prev: Api.Program, ownedFiles: Set<string>) => {
        const nextProject = client.createSnapshot({ openProjects: [cfg] }).getConfiguredProject(cfg);
        const next = nextProject?.program;
        if (!next || !isDeepStrictEqual([next.getSourceFileNames().toSorted(), next.getConfigFileNames().toSorted()], [prev.getSourceFileNames().toSorted(), prev.getConfigFileNames().toSorted()])) return false;
        if (!verify.recheck) return true;
        const nextSources = next.getSourceFileNames().flatMap(name => (inNodeModules(resolve(name)) ? [] : [next.getSourceFile(name)!]));
        const deriveNext = readSources(nextProject, nextSources);
        return nextSources.every(source => {
          const path = resolve(source.fileName);
          return !ownedFiles.has(path) || isDeepStrictEqual(deriveNext(source), files.get(path)!.signatures);
        });
      };
      if (digest && (!verify.recent || (visited.every(([cfg, prev, ownedFiles]) => unchanged(cfg, prev, ownedFiles)) && fingerprint(entry) === digest)))
        writeCache(target, { ...entry, digest });
    } catch {}
    return files;
  } finally {
    client.close();
  }
}

const known: ProjectFiles = new Map();

/** Reads the signatures of the functions, tasks, and events that `file` declares, in source order. Its nearest tsconfig.json has to include it. */
export function derive(file: string): Signatures {
  const path = resolve(file);
  const held = known.get(path);
  if (held && held.text === readFileSync(path, "utf8")) return held.signatures;
  const files = readProjects(dirname(path), path);
  for (const [each, entry] of files) known.set(each, entry);
  return files.get(path)!.signatures;
}

/** Reads every file in `root` that declares an app or functions, as `.holon/signatures.json` holds them. */
export function deriveAll(root: string): DerivedBundle {
  const files: Record<string, Signatures> = {}, hashes: Record<string, string> = {}, servers: Record<string, ServerDefaults> = {};
  for (const [path, { text, signatures }] of readProjects(resolve(root))) {
    const key = keyOf(root, path);
    const server = /\bnew App\b/.test(text) ? readServerDefaults(path) : undefined;
    if (Object.keys(signatures).length) [files[key], hashes[key]] = [signatures, hashOf(text)];
    if (server) servers[key] = server;
  }
  return { version: 1, files, hashes, ...(Object.keys(servers).length && { servers }) };
}
