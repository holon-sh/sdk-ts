import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type * as Ast from "typescript/ast";
import type * as Api from "typescript/sync";
import type { Signature, Signatures } from "./app.js";
import type { FileRules } from "./ext/files.shared.js";
import { EFFECTS, refusal, type Effect } from "./holder.js";
import { TAKEN } from "./protocol.js";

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
  if (typeof written !== "object" || written === null || Array.isArray(written)) throw new TypeError(`${path} must contain a JSON object`);
  const record = written as Record<string, unknown>;
  return Object.fromEntries(SERVER_FIELDS.filter(field => typeof record[field] === "string").map(field => [field, record[field]]));
}

type TypeScript = { api: typeof Api; ast: typeof Ast };

const HOME = "holon-sh/app";
const VALID_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const RESERVED_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype", ...Object.keys(TAKEN)]);
const DEEPEST = 64;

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
  cursor: { on: "string", schema: () => ({}) },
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
const literalsOf = (schema: JsonSchemaType) => ("const" in schema ? [schema.const] : schema.enum);
const kindsOf = (schema: JsonSchemaType) => literalsOf(schema)?.map(value => typeof value as string) ?? (schema.type && [schema.type === "integer" ? "number" : schema.type]);
const memberOf = ({ properties = {}, additionalProperties = ANYTHING }: JsonSchemaType, key: string) => (Object.hasOwn(properties, key) ? properties[key]! : additionalProperties);
const rulesOf = (schema: JsonSchemaType) => ("x-mcp-file" in schema ? schema["x-mcp-file"] as Partial<FileRules> : undefined);
const isStated = (most: number | undefined): most is number => Number.isSafeInteger(most) && most! > 0;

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
  const app = checker.getMemberInModuleExports(home, "App");
  const fn = app && checker.getTypeOfPropertyOfType(checker.getDeclaredTypeOfSymbol(app), "fn");
  if (!fn) return {};
  const wrapper = checker.getTypeOfSymbol(checker.getMemberInModuleExports(home, "task")!);
  const refused = new Set<string>();
  const lineOf = (node: Ast.Node) => {
    const file = node.getSourceFile();
    return `${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  };
  let reading: Ast.Node = source;
  const refuse = (where: string, why: string): JsonSchemaType => (refused.add(`${lineOf(reading)}: ${where}: ${why}`), {});
  const declarationOf = (symbol: Api.Symbol | undefined): Ast.Node | undefined => (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve(project);
  const partsOf = (type: Api.Type): readonly Api.Type[] => (type.isUnionType() ? type.getTypes() : [type]);
  const present = (type: Api.Type) => partsOf(type).filter(({ flags }) => !(flags & (TypeFlags.Undefined | TypeFlags.Void)));
  const membersOf = (symbol: Api.Symbol) => present(checker.getTypeOfSymbol(symbol)).flatMap(type => checker.getPropertiesOfType(type));
  const constraintsOf = (type: Api.Type) => {
    const constraints = checker.getPropertyOfType(type, "~holon.constraints");
    return constraints && membersOf(constraints);
  };
  const typeOf = (name: string) => checker.getDeclaredTypeOfSymbol(checker.getMemberInModuleExports(home, name)!);
  const contextType = typeOf("Context");
  const identityFile = checker.getPropertyOfType(contextType, "caller")?.declarations[0]?.path;
  const json = partsOf(typeOf("Json"));
  const file = checker.getDeclaredTypeOfSymbol(checker.getAliasedSymbol(checker.resolveName("File", SymbolFlags.Type, home.declarations[0]!.resolve(project), true)!));
  const isText = (type: Api.Type): boolean => Boolean(type.flags & TypeFlags.StringLike) || (type.isIntersectionType() && type.getTypes().some(isText));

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
    const constraints = constraintsOf(type);
    if (!constraints) return base;
    const schema: JsonSchemaType = { ...base };
    for (const keyword of constraints) {
      const { on, schema: described } = CONSTRAINTS[keyword.name]!;
      try {
        if (keyword.name === "cursor" && !where.endsWith(" input.since")) throw new Error("a Cursor is the parameter since of a read, written since?: Cursor");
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

    function schemaOf(type: Api.Type, where: string, depth: number, optional = false): JsonSchemaType {
      const { flags } = type, inside = depth + 1, presentParts = present(type);
      if (presentParts.length === json.length && presentParts.every(part => json.includes(part))) return {};
      if (depth > DEEPEST) throw new Error(`${lineOf(reading)}: ${place}: a type in it nests without end; use Json of ${HOME} for free-form JSON`);
      if (flags & TypeFlags.EnumLike) return refuse(where, "a TypeScript enum does not run in Node.js, which only strips types; use a string literal union or `as const`");
      if (flags & TypeFlags.Any) return refuse(where, "any says nothing; name the type");
      if (flags & TypeFlags.Unknown) return refuse(where, "unknown says nothing; use a concrete type or Json");
      if (!sending && flags & (TypeFlags.TemplateLiteral | TypeFlags.StringMapping)) return refuse(where, "template literal type is not checked; use string & Pattern<...>");
      if (type.isStringLiteralType() || type.isNumberLiteralType() || type.isBooleanLiteralType()) return { const: type.value };
      const primitive = PRIMITIVES.find(([flag]) => flags & flag)?.[1];
      if (primitive) return { type: primitive };

      if (type === file || (type.isIntersectionType() && type.getTypes().includes(file))) {
        if (sending) return refuse(where, "a function that returns a file returns exactly a File");
        const others = type.isIntersectionType() ? type.getTypes().filter(part => part !== file) : [];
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
      if (!sending && properties.some(({ declarations: [declaration] }) => declaration?.path === identityFile))
        return refuse(where, "a caller cannot say who it is in an argument; take Context as the last parameter");
      if (!sending && properties.some(property => {
        const node = declarationOf(property);
        return Boolean(node && ast.isPropertyAssignment(node) && checker.getPropertyOfType(checker.getTypeAtLocation(node.initializer), "~standard"));
      })) return refuse(where, "comes from a schema, whose rules its type does not carry; write the type out, with constraints such as Minimum<1>, and check the rest in the function");
      if (properties.some(property => property.flags & SymbolFlags.Method)) {
        if (sending && type.getSymbol()?.name === "Date") return { type: "string", format: "date-time" };
        const global = (type.isIntersectionType() ? type.getTypes() : [type]).map(part => part.getSymbol()?.name).find(name => name === "File" || name === "Blob");
        return refuse(where, global ? `${global} is the platform's own class; import type { File } from "holon-sh/ext/files"` : `${checker.typeToString(type)} has methods, so it is not JSON`);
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
    const resolve = (each: JsonSchemaType) => (each.$ref && byName.get(each.$ref.slice("#/$defs/".length))) || each;
    const totals = new Map<JsonSchemaType, number | undefined>(), nested = new Set<JsonSchemaType>();

    function bytesOf(schema: JsonSchemaType | boolean | undefined, where: string): number {
      if (typeof schema !== "object") return 0;
      const held = resolve(schema), rules = rulesOf(held);
      if (rules) return isStated(rules.maxSize) ? rules.maxSize : (refuse(where, "a File needs its largest size in bytes; add & MaxSize<N>"), 1);
      if (totals.has(held)) return totals.get(held) ?? (nested.add(held), 0);
      totals.set(held, undefined);
      const { anyOf = [], items, maxItems, properties = {}, additionalProperties } = held;
      const branches = anyOf.map(branch => bytesOf(branch, where));
      if (branches.some(Boolean) && mistakesFile(anyOf, resolve)) refuse(where, "a file could be read as another type of this union; wrap each type in an object with a required property that only it has");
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

  const brandOf = (type: Api.Type, member: string) => {
    const brand = checker.getTypeOfPropertyOfType(type, "~holon.fn");
    return brand && checker.getTypeOfPropertyOfType(brand, member);
  };
  const effectOf = (type: Api.Type): Effect | undefined => {
    const effect = brandOf(type, "effect");
    return effect?.isStringLiteralType() ? EFFECTS.find(each => each === effect.value) : undefined;
  };
  const callsIn = (body: Ast.Node): [Ast.CallExpression, Api.Type][] => {
    const calls: Ast.CallExpression[] = [];
    (function visit(node: Ast.Node) { if (ast.isCallExpression(node)) calls.push(node); node.forEachChild(visit); })(body);
    const callees = checker.getTypeAtLocation(calls.map(({ expression }) => expression));
    return calls.map((call, index) => [call, callees[index]!]);
  };

  function signatureOf(name: string, effect: Effect, call: Ast.CallExpression, whole: Ast.CallExpression): Signature | undefined {
    const declarator = `app.fn.${effect === "read" ? "read" : "write"}`;
    const made = checker.getTypeAtLocation(whole);
    const run = brandOf(made, "run");
    const [callable, ...others] = run && !run.isUnionType() ? checker.getSignaturesOfType(run, SignatureKind.Call) : [];
    if (!VALID_NAME.test(name) || RESERVED_NAMES.has(name)) return void refuse(name, "is not a name a function can have");
    if (!callable || others.length) return void refuse(name, `${declarator} takes one function of (input: { ... }, ctx: Context), with both types written`);

    const declared = callable.declaration?.resolve(project);
    for (const [{ expression }, callee] of declared ? callsIn(declared) : []) {
      const called = effectOf(callee);
      const why = called && refusal({ name, effect }, expression.getText(), called);
      if (why) refused.add(`${lineOf(expression)}: ${why}`);
    }
    const argument = call.arguments[0]!;
    if (effectOf(checker.getTypeAtLocation(argument))) refuse(name, `${argument.getText()} is already declared; pass ${declarator} an ordinary function`);
    const passed = checker.getSymbolAtLocation(argument);
    const named = declarationOf(passed && passed.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(passed) : passed);
    const description = [whole.parent, named, declared].map(node => docOf(node, true)).find(Boolean);
    if (!description) refuse(name, "needs a doc comment directly above it");
    const signature: Signature = { description: description ?? "", ...(whole !== call && { task: true }) };

    const parameters = callable.getParameters().flatMap((parameter, index) => {
      const [held, at] = [checker.getTypeOfSymbol(parameter), checker.getParameterType(callable, index)];
      return held !== at && checker.isTupleType(held) ? checker.getTypeArguments(held as Api.TypeReference) : [at];
    });
    const last = parameters.at(-1), bare = last && checker.getNonNullableType(last);
    if (bare && bare.flags & (TypeFlags.Object | TypeFlags.Intersection) && checker.isTypeAssignableTo(bare, contextType)) {
      parameters.pop();
      if (!checker.isTypeAssignableTo(contextType, last)) refuse(name, "context parameter must be Context, not a narrower type");
    }
    const [input, extra] = parameters;
    if (extra) refuse(name, "second parameter must be Context");
    if (input) {
      const [inputSchema, maxInlineBytes] = objectOf(input, `${name} input`, false);
      const cursor = present(input).every(part => {
        const since = checker.getPropertyOfType(part, "since");
        return since && since.flags & SymbolFlags.Optional && present(checker.getTypeOfSymbol(since)).some(type => constraintsOf(type)?.some(({ name }) => name === "cursor"));
      });
      Object.assign(signature, { inputSchema, ...(cursor && { cursor }), ...(maxInlineBytes && { maxInlineBytes }) });
    }

    const get = whole !== call && checker.getTypeOfPropertyOfType(checker.getTypeAtLocation(whole.arguments[1]!), "get");
    const answer = get ? checker.getSignaturesOfType(get, SignatureKind.Call)[0]?.declaration?.resolve(project) : declared;
    const result = brandOf(made, "output")!;
    const given = present(result);
    if (result === file) signature.file = true;
    else if (!given.every(isText) && (!ast.isFunctionLike(answer) || !answer.type)) refuse(`${name} result`, `write an explicit return type${get ? " on get" : ""} so undeclared fields are never exposed`);
    else if (given.length) {
      const [outputSchema, , value] = objectOf(result, `${name} result`, true);
      Object.assign(signature, { outputSchema, ...(value && { value }) });
    }
    return signature;
  }

  const { strict = true, strictNullChecks = strict } = program.getCompilerOptions();
  const [reads, writes] = ["read", "write"].map(declarator => checker.getTypeOfPropertyOfType(fn, declarator));
  const found: Record<string, Signature> = {};
  const calls = new Map(callsIn(source));
  for (const [call, callee] of calls) {
    if (![reads, writes, fn].includes(callee)) continue;
    if (!strictNullChecks) throw new Error(`strict or strictNullChecks is required in ${project.configFileName}`);
    const effect = callee === reads ? "read" : (effectOf(checker.getTypeAtLocation(call)) ?? "destructive");
    reading = call;
    const whole = calls.get(call.parent as Ast.CallExpression) === wrapper ? call.parent as Ast.CallExpression : call;
    const { parent: held } = whole;
    if (ast.isVariableDeclaration(held) && ast.isIdentifier(held.name) && held.parent.flags & ast.NodeFlags.Const && ast.isVariableStatement(held.parent.parent) && held.parent.parent.parent === source) {
      const signature = signatureOf(held.name.text, effect, call, whole);
      if (signature) found[held.name.text] = signature;
    } else {
      refused.add(`${lineOf(call)}: a function is named by its const, so write it at the top level of the file as export const name = ${call.expression.getText()}(...)`);
    }
  }
  if (refused.size) throw new Error(`cannot read functions from types:\n  ${[...refused].join("\n  ")}`);
  return found;
}

function readProjects(root: string, wanted?: string): Map<string, { text: string; signatures: Signatures }> {
  const require = createRequire(join(root, "app.ts"));
  let typescript: TypeScript;
  try {
    typescript = { api: require("typescript/sync"), ast: require("typescript/ast") };
  } catch (cause) {
    throw new MissingTypeScript("reading functions from their types needs TypeScript 7.1 or later among the app's dependencies", { cause });
  }
  const directory = findUp(root, "tsconfig.json");
  if (!directory) throw new Error(`reading functions from their types needs a tsconfig.json in ${root}`);
  const config = join(directory, "tsconfig.json");
  const failing = (path: string) => (wanted ? path === wanted : !/^\.\.[/\\]/.test(relative(root, path)));
  const { ast } = typescript;
  const files: ReturnType<typeof readProjects> = new Map();
  const client = new typescript.api.API({ cwd: directory });
  try {
    const configs = new Set([config]);
    for (const each of configs) {
      const project = client.createSnapshot({ openProjects: [each] }).getConfiguredProject(each);
      if (!project) throw new Error(`${each} is not a TypeScript project`);
      const { program, checker } = project;
      for (const { path } of program.getProjectReferences() ?? []) configs.add(path.endsWith(".json") ? path : join(path, "tsconfig.json"));
      const sources = program.getSourceFileNames().filter(name => !/node_modules[/\\]/.test(relative(directory, name))).map(name => program.getSourceFile(name)!);
      const homes = new Set(sources.flatMap(file => file.statements).flatMap(stmt => {
        const home = ast.isImportDeclaration(stmt) && ast.isStringLiteral(stmt.moduleSpecifier) && stmt.moduleSpecifier.text === HOME ? checker.getSymbolAtLocation(stmt.moduleSpecifier) : undefined;
        return home ? [home] : [];
      }));
      for (const source of sources) {
        const path = resolve(source.fileName);
        if (files.has(path)) continue;
        const text = readFileSync(path, "utf8");
        try {
          const found = /\bfn\b/.test(text) ? [...homes].map(home => read(typescript, project, home, source)) : [];
          files.set(path, { text, signatures: Object.assign({}, ...found) });
        } catch (error) {
          if (failing(path)) throw error;
        }
      }
      if (wanted && files.has(wanted)) return files;
    }
    if (wanted) throw new Error(`${wanted} is not among the TypeScript files of ${config}, and functions are read from the types of a .ts file`);
    return files;
  } finally {
    client.close();
  }
}

const known: ReturnType<typeof readProjects> = new Map();

/** Reads the signatures of the functions that `file` declares, in the order it declares them. Its nearest tsconfig.json has to include it. */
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
