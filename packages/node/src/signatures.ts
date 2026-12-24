import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type * as Ast from "typescript/ast";
import type * as Api from "typescript/sync";
import type { Signature, Signatures } from "./app.js";
import { EFFECTS, refusal, type Effect } from "./holder.js";
import { readServerDefaults, type ServerDefaults } from "./manifest.js";

export type { ServerDefaults } from "./manifest.js";

/** The app's functions cannot be read from their types, because the app has no TypeScript 7.1 or later. */
export class MissingTypeScript extends Error {
  override name: string = "MissingTypeScript";
}

/** What `.holon/signatures.json` holds: the signatures of each file that calls `new App(...)`, by its path in the app. */
export interface DerivedBundle {
  version: 1;
  files: Record<string, Signatures>;
  servers?: Record<string, ServerDefaults>;
}

interface TypeScript {
  api: typeof Api;
  ast: typeof Ast;
}

const HOME = "holon-sh/app";
const VALID_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const RESERVED_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype", "then", "toJSON"]);

const DEEPEST = 64;

const CONSTRAINTS: Record<string, { on: string; schema: (values: string[]) => JsonSchemaType }> = {
  integer: { on: "number", schema: () => ({ type: "integer" }) },
  minimum: { on: "number", schema: values => ({ minimum: Math.max(...values.map(Number)) }) },
  maximum: { on: "number", schema: values => ({ maximum: Math.min(...values.map(Number)) }) },
  exclusiveMinimum: { on: "number", schema: values => ({ exclusiveMinimum: Math.max(...values.map(Number)) }) },
  exclusiveMaximum: { on: "number", schema: values => ({ exclusiveMaximum: Math.min(...values.map(Number)) }) },
  minLength: { on: "string", schema: values => ({ minLength: Math.max(...values.map(Number)) }) },
  maxLength: { on: "string", schema: values => ({ maxLength: Math.min(...values.map(Number)) }) },
  minItems: { on: "array", schema: values => ({ minItems: Math.max(...values.map(Number)) }) },
  maxItems: { on: "array", schema: values => ({ maxItems: Math.min(...values.map(Number)) }) },
  format: {
    on: "string",
    schema: ([format, ...others]) => {
      if (others.length) throw new Error(`conflicting string formats: ${[format, ...others].join(", ")}`);
      return { format };
    },
  },
  pattern: {
    on: "string",
    schema: patterns => {
      for (const pattern of patterns) new RegExp(pattern, "u");
      return patterns.length === 1 ? { pattern: patterns[0] } : { allOf: patterns.map(pattern => ({ pattern })) };
    },
  },
};

function read({ api, ast }: TypeScript, project: Api.Project, source: Ast.SourceFile): Signatures | undefined {
  const { checker, program } = project;
  const { TypeFlags, SymbolFlags, SignatureKind } = api;
  const refused = new Set<string>();
  const refuse = (where: string, why: string): JsonSchemaType => (refused.add(`${where}: ${why}`), {});
  const followed = (symbol: Api.Symbol | undefined) => (symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
  const declarationOf = (symbol: Api.Symbol | undefined): Ast.Node | undefined => (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve(project);
  const partsOf = (type: Api.Type): readonly Api.Type[] => (type.isUnionType() ? type.getTypes() : [type]);
  const present = (type: Api.Type) => partsOf(type).filter(({ flags }) => !(flags & TypeFlags.Undefined));
  const isSchema = (node: Ast.Node | undefined): boolean =>
    Boolean(node && ast.isPropertyAssignment(node) && checker.getPropertyOfType(checker.getTypeAtLocation(node.initializer), "~standard"));
  const membersOf = (symbol: Api.Symbol) => present(checker.getTypeOfSymbol(symbol)).flatMap(type => checker.getPropertiesOfType(type));

  const imported = source.statements.filter(ast.isImportDeclaration).find(({ moduleSpecifier }) => ast.isStringLiteral(moduleSpecifier) && moduleSpecifier.text === HOME);
  const home = imported && checker.getSymbolAtLocation(imported.moduleSpecifier);
  if (!home) return undefined;
  const typeOf = (name: string): Api.Type => checker.getDeclaredTypeOfSymbol(checker.getMemberInModuleExports(home, name)!);
  const contextType = typeOf("Context");
  const identityFile = checker.getPropertyOfType(contextType, "caller")?.declarations[0]?.path;
  const json = partsOf(typeOf("Json"));
  const app = typeOf("App").getSymbol();

  const isJson = (type: Api.Type) => {
    const parts = present(type);
    return parts.length === json.length && parts.every(part => json.includes(part));
  };
  const isContext = (type: Api.Type) => {
    const bare = checker.getNonNullableType(type);
    return Boolean(bare.flags & (TypeFlags.Object | TypeFlags.Intersection)) && checker.isTypeAssignableTo(bare, contextType);
  };
  const isText = (type: Api.Type): boolean => Boolean(type.flags & TypeFlags.StringLike) || (type.isIntersectionType() && type.getTypes().some(isText));

  function docOf(node: Ast.Node | undefined): string {
    if (!node) return "";
    const { text } = node.getSourceFile();
    const above = ast.getLeadingCommentRanges(text, node.pos);
    const last = (above ?? ast.getTrailingCommentRanges(text, node.pos))?.at(-1);
    if (!last || !text.startsWith("/**", last.pos)) return "";
    if (text.slice(last.end, node.getStart()).split("\n").length > (above ? 2 : 1)) return "";
    const lines = text.slice(last.pos + "/**".length, last.end - "*/".length).split("\n");
    return lines.map(line => line.replace(/^\s*\*? ?/, "").trimEnd()).join("\n").trim();
  }

  function documented(node: Ast.Node | undefined): Ast.Node | undefined {
    const holder = node && ast.isFunctionLike(node) && ast.isVariableDeclaration(node.parent) ? node.parent : node;
    return holder && ast.isVariableDeclaration(holder) && ast.isVariableDeclarationList(holder.parent) && holder.parent.declarations[0] === holder ? holder.parent.parent : holder;
  }

  function passedIn(node: Ast.Node | undefined): Ast.Node | undefined {
    const call = node && (ast.isVariableDeclaration(node) || ast.isPropertyAssignment(node)) ? node.initializer : undefined;
    return call && ast.isCallExpression(call) && call.arguments[0] ? declarationOf(followed(checker.getSymbolAtLocation(call.arguments[0]))) : undefined;
  }

  function constrained(base: JsonSchemaType, type: Api.Type, where: string): JsonSchemaType {
    const constraints = checker.getPropertyOfType(type, "~holon.constraints");
    if (!constraints) return base;
    const schema: JsonSchemaType = { ...base };
    for (const keyword of membersOf(constraints)) {
      const { on, schema: described } = CONSTRAINTS[keyword.name]!;
      try {
        if (on !== (base.type ?? typeof base.const)) throw new Error(`${keyword.name} only applies to ${on}`);
        const values = membersOf(keyword).map(({ name }) => name);
        if (!values.length) throw new Error(`${keyword.name} needs a literal type; add \`as const\` to the value it comes from`);
        Object.assign(schema, described(values));
      } catch (error) {
        refuse(where, error instanceof Error ? error.message : String(error));
      }
    }
    for (const [least = -Infinity, most = Infinity] of [
      [schema.minimum, schema.maximum],
      [schema.minLength, schema.maxLength],
      [schema.minItems, schema.maxItems],
    ]) {
      if (least > most) refuse(where, `unsatisfiable bounds: at least ${least} and at most ${most}`);
    }
    return schema;
  }

  const isHidden = (node: Ast.Node | undefined) =>
    Boolean(node && (ast.isPropertyDeclaration(node) || ast.isParameterDeclaration(node)) && ast.getCombinedModifierFlags(node) & (ast.ModifierFlags.Private | ast.ModifierFlags.Protected));

  function objectOf(root: Api.Type, place: string, sending: boolean): JsonSchemaType {
    const defs = new Map<Api.Type, { name?: string; schema?: JsonSchemaType }>();
    let unnamed = 0;
    const free = (type: Api.Type) => {
      const name = type.getSymbol()?.name;
      return name === undefined || name.startsWith("__") || [...defs.values()].some(def => def.name === name) ? undefined : name;
    };

    function schemaOf(type: Api.Type, where: string, depth: number, optional = false): JsonSchemaType {
      const { flags } = type;
      const inside = depth + 1;
      if (isJson(type)) return {};
      if (depth > DEEPEST) throw new Error(`${where}: nested too deeply`);
      if (flags & TypeFlags.EnumLike) return refuse(where, "a TypeScript enum does not run in Node.js, which only strips types; use a string literal union or `as const`");
      if (flags & TypeFlags.Any) return refuse(where, "any says nothing; name the type");
      if (flags & TypeFlags.Unknown) return refuse(where, "unknown says nothing; use a concrete type or Json");
      if (flags & TypeFlags.TemplateLiteral) return refuse(where, "template literal type is not checked; use string & Pattern<...>");
      if (type.isStringLiteralType() || type.isNumberLiteralType() || type.isBooleanLiteralType()) return { const: type.value };
      if (flags & TypeFlags.String) return { type: "string" };
      if (flags & TypeFlags.Number) return { type: "number" };
      if (flags & TypeFlags.Boolean) return { type: "boolean" };
      if (flags & TypeFlags.Null) return { type: "null" };

      if (type.isIntersectionType()) {
        const base = type.getTypes().find(part => !(part.flags & TypeFlags.Object) || checker.isArrayType(part));
        if (base) return constrained(schemaOf(base, where, inside), type, where);
      }

      if (type.isUnionType()) {
        const parts = present(type);
        if (!optional && parts.length < type.getTypes().length) return refuse(where, "undefined is not JSON; use an optional property (`?`) or `| null`");
        const schemas = parts.map(part => schemaOf(part, where, inside));
        const literals = schemas.filter(schema => "const" in schema).map(schema => schema.const);
        const kinds = new Set(literals.map(value => typeof value));
        const named: JsonSchemaType =
          kinds.size === 1 && kinds.has("boolean") && literals.length === 2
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
      if (known) return { $ref: `#/$defs/${(known.name ??= free(type) ?? `__${++unnamed}`)}` };
      const properties = checker.getPropertiesOfType(type);
      if (!sending && properties.some(({ declarations: [declaration] }) => declaration?.path === identityFile)) {
        return refuse(where, "a caller cannot say who it is in an argument; take Context as the last parameter");
      }
      if (!sending && properties.some(property => isSchema(declarationOf(property)))) {
        return refuse(where, "comes from a schema, whose rules its type does not carry; write the type out, with constraints such as Minimum<1>, and check the rest in the function");
      }
      if (properties.some(property => property.flags & SymbolFlags.Method)) {
        return sending && type.getSymbol()?.name === "Date" ? { type: "string", format: "date-time" } : refuse(where, `${checker.typeToString(type)} has methods, so it is not JSON`);
      }
      const [index, ...others] = checker.getIndexInfosOfType(type);
      if (others.length || (index && !(index.keyType.flags & TypeFlags.String))) return refuse(where, "index signature keys must be string");
      if (!properties.length && !index) return refuse(where, "{} allows anything; write Record<string, never> for an empty object");
      const def: { name?: string; schema?: JsonSchemaType } = { name: depth ? free(type) : undefined };
      defs.set(type, def);
      const additional = index && !(index.valueType.flags & TypeFlags.Never) && schemaOf(index.valueType, `${where}[key]`, inside);

      const members: Record<string, JsonSchemaType> = {};
      const required: string[] = [];
      for (const property of properties) {
        const at = `${where}.${property.name}`;
        const declaration = declarationOf(property);
        const absent = Boolean(property.flags & SymbolFlags.Optional);
        const held = checker.getTypeOfSymbol(property);
        if (/^(__@|#|~|__proto__$)/.test(property.name) || property.flags & SymbolFlags.Accessor || isHidden(declaration)) {
          refuse(at, "only a plain public property can be sent as JSON");
        } else if (absent && !present(held).some(({ flags }) => !(flags & TypeFlags.Never))) {
          if (additional) members[property.name] = { not: {} };
        } else {
          const description = docOf(declaration);
          members[property.name] = { ...(description && { description }), ...schemaOf(held, at, inside, absent) };
          if (!absent) required.push(property.name);
        }
      }
      def.schema = { type: "object", properties: members, ...(required.length && { required }), ...((additional || !sending) && { additionalProperties: additional || false }) };
      if (def.name) return { $ref: `#/$defs/${def.name}` };
      defs.delete(type);
      return def.schema;
    }

    const before = refused.size;
    const schema = schemaOf(root, place, 0, true);
    if (refused.size === before && !(schema.anyOf ?? [schema]).every(part => typeof part === "object" && (part.$ref || part.type === "object"))) {
      refuse(place, `must be an object (or union of objects)${sending ? ", string, or void" : " of named arguments"}`);
    }
    return { type: "object", ...schema, ...(defs.size && { $defs: Object.fromEntries([...defs.values()].map(({ name, schema }) => [name, schema])) }) };
  }

  const brandOf = (type: Api.Type, member: string): Api.Type | undefined => {
    const brand = checker.getTypeOfPropertyOfType(type, "~holon.fn");
    return brand && checker.getTypeOfPropertyOfType(brand, member);
  };
  const effectOf = (type: Api.Type): Effect | undefined => {
    const effect = brandOf(type, "effect");
    return EFFECTS.find(each => effect?.isStringLiteralType() && effect.value === each);
  };

  function checkCalls(name: string, effect: Effect, body: Ast.Node): void {
    const callees: Ast.Node[] = [];
    (function visit(node: Ast.Node): void {
      if (ast.isCallExpression(node)) callees.push(node.expression);
      node.forEachChild(visit);
    })(body);
    for (const [index, type] of checker.getTypeAtLocation(callees).entries()) {
      const called = effectOf(type);
      const callee = callees[index]!;
      const file = callee.getSourceFile();
      const why = called && refusal({ name, effect }, `${callee.getText()}, which is declared ${called}`, called);
      if (why) refuse(`${file.fileName}:${file.getLineAndCharacterOfPosition(callee.getStart()).line + 1}`, why);
    }
  }

  function signatureOf(entry: Api.Symbol): Signature | undefined {
    const { name } = entry;
    const type = checker.getTypeOfSymbol(entry);
    const effect = effectOf(type);
    const run = brandOf(type, "run");
    const [callable, ...others] = run && !run.isUnionType() ? checker.getSignaturesOfType(run, SignatureKind.Call) : [];
    if (!VALID_NAME.test(name) || RESERVED_NAMES.has(name)) return void refuse(name, "is not a name a function can have");
    if (!effect || !callable || others.length) {
      return void refuse(name, "must be one function declared with fn.read, fn.write, or fn.destructive that takes (input: { ... }, ctx: Context), with both types written");
    }

    const declared = callable.declaration?.resolve(project);
    if (declared) checkCalls(name, effect, declared);
    const place = declarationOf(followed(entry));
    const value = place && (ast.isShorthandPropertyAssignment(place) ? checker.getShorthandAssignmentValueSymbol(place) : ast.isPropertyAssignment(place) ? checker.getSymbolAtLocation(place.initializer) : undefined);
    const held = declarationOf(followed(value));
    const description = [place, held, passedIn(held ?? place), declared].map(node => docOf(documented(node))).find(Boolean);
    if (!description) refuse(name, "needs a doc comment directly above it");
    const signature: Signature = { description: description ?? "" };

    const parameters = callable.getParameters().map((_, index) => checker.getParameterType(callable, index));
    const last = parameters.at(-1);
    if (last && isContext(last)) {
      parameters.pop();
      if (!checker.isTypeAssignableTo(contextType, last)) signature.confirmed = true;
    }
    const [input, extra] = parameters;
    if (extra) refuse(name, "second parameter must be Context or Confirmed<T>");
    if (input) signature.inputSchema = objectOf(input, `${name} input`, false);

    const returned = checker.getReturnTypeOfSignature(callable);
    const result = checker.getAwaitedType(returned) ?? returned;
    const results = partsOf(result);
    const given = results.filter(({ flags }) => !(flags & (TypeFlags.Void | TypeFlags.Undefined)));
    if (given.every(isText)) {
      if (given.length) signature.text = true;
    } else if (given.length < results.length) {
      refuse(`${name} result`, "cannot be undefined; return an object or throw ToolError");
    } else if (!ast.isFunctionLike(declared) || !declared.type) {
      refuse(`${name} result`, "write an explicit return type so undeclared fields are never exposed");
    } else {
      signature.outputSchema = objectOf(result, `${name} result`, true);
    }
    return signature;
  }

  const apps: Ast.NewExpression[] = [];
  (function visit(node: Ast.Node): void {
    if (ast.isNewExpression(node) && checker.getTypeAtLocation(node).getSymbol()?.id === app?.id) apps.push(node);
    node.forEachChild(visit);
  })(source);
  if (!apps.length) return undefined;
  const { strict, strictNullChecks = strict } = program.getCompilerOptions();
  if (!strictNullChecks) throw new Error(`strict or strictNullChecks is required in ${project.configFileName}`);

  const found: Record<string, Signature> = {};
  for (const { arguments: [config] = [] } of apps) {
    const functions = config && checker.getTypeOfPropertyOfType(checker.getTypeAtLocation(config), "functions");
    if (!functions || functions.flags & (TypeFlags.Any | TypeFlags.Union) || checker.getIndexInfosOfType(functions).length) {
      refuse("functions", "its type has to name each function; pass new App an object that lists them");
      continue;
    }
    for (const entry of checker.getPropertiesOfType(functions)) {
      const signature = signatureOf(entry);
      const other = found[entry.name];
      if (!signature) continue;
      if (other && JSON.stringify(other) !== JSON.stringify(signature)) refuse(entry.name, "has two signatures in this file; give one of them another name, or its app its own file");
      found[entry.name] = signature;
    }
  }
  if (refused.size) throw new Error(`${source.fileName}: cannot read functions from types:\n  ${[...refused].join("\n  ")}`);
  return found;
}

function* projects(config: string, from: string): Generator<{ program: Api.Program; read: (source: Ast.SourceFile) => Signatures | undefined }> {
  const require = createRequire(from);
  let typescript: TypeScript;
  try {
    typescript = { api: require("typescript/sync"), ast: require("typescript/ast") };
  } catch (cause) {
    throw new MissingTypeScript("reading functions from their types needs TypeScript 7.1 or later among the app's dependencies", { cause });
  }
  const client = new typescript.api.API({ cwd: dirname(config) });
  try {
    const configs = new Set([config]);
    for (const each of configs) {
      const project = client.createSnapshot({ openProjects: [each] }).getConfiguredProject(each);
      if (!project) throw new Error(`${each} is not a TypeScript project; an app needs a tsconfig.json in its directory`);
      for (const { path } of project.program.getProjectReferences() ?? []) {
        configs.add(path.endsWith(".json") ? path : join(path, "tsconfig.json"));
      }
      yield { program: project.program, read: source => read(typescript, project, source) };
    }
  } finally {
    client.close();
  }
}

/** Reads the signatures of the functions of every `new App(...)` in `file`, which its nearest tsconfig.json has to include. */
export function derive(file: string): Signatures {
  const path = resolve(file);
  let root = dirname(path);
  while (!existsSync(join(root, "tsconfig.json")) && dirname(root) !== root) root = dirname(root);
  const config = join(root, "tsconfig.json");
  for (const { program, read } of projects(config, path)) {
    const source = program.getSourceFile(path);
    if (!source) continue;
    const found = read(source);
    if (!found) throw new Error(`${path} has no new App(...) from ${HOME}`);
    return found;
  }
  throw new Error(`${path} is not among the files of ${config}`);
}

/** Reads every file of the project at `root` that calls `new App(...)`, as `.holon/signatures.json` holds them. */
export function deriveAll(root: string): DerivedBundle {
  const files: Record<string, Signatures> = {};
  const servers: Record<string, ServerDefaults> = {};
  const config = resolve(root, "tsconfig.json");
  for (const { program, read } of projects(config, config)) {
    for (const name of program.getSourceFileNames()) {
      const path = relative(dirname(config), name).split(sep).join("/");
      const source = files[path] || path.startsWith("../") || path.includes("node_modules/") ? undefined : program.getSourceFile(name);
      const found = source && read(source);
      if (found) {
        files[path] = found;
        try {
          const server = readServerDefaults(resolve(dirname(config), name));
          if (server) servers[path] = server;
        } catch {}
      }
    }
  }
  return { version: 1, files, ...(Object.keys(servers).length && { servers }) };
}
