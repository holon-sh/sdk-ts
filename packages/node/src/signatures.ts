// Reads the signatures of an app's functions from their types, with the app's own TypeScript: each function's
// description from its doc comment, and its parameter and result as JSON Schema. `holon types generate` and a deploy's
// build keep the result in the generated #holon-sh, and an app whose copy is missing or older than its source reads
// them again as it starts, which is how `holon dev` runs one.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Signature, Signatures } from "./app.js";

/** An app's signatures, and what its source files held when they were read. */
export interface Derived { signatures: Signatures; sources: Record<string, string> }
/** Thrown when the app has functions to read and no TypeScript that can read them. */
export class MissingTypeScript extends Error { override name = "MissingTypeScript"; }

// The compiler's own API, loaded from the app at run time: its shapes are read as they are, not declared here.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Schema = Record<string, Any>;

const skipped = new Set(["node_modules", "generated", "dist"]);
const mentions = /\b(?:defineApp|addFunctions)\b/, generated = /#holon-sh|generated\/holon-sh/;
// What an import of either from the generated clients looks like, for when no compiler is there to parse it.
const imported = /^\s*import\s+(?:\{[^}]*\b(?:defineApp|addFunctions)\b[^}]*\}|\*\s+as\s+\w+)\s+from\s+["'](?:#holon-sh|[^"']*generated\/holon-sh[^"']*)["']/m;
const numeric = ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"];
const fits: Record<string, string[]> = { minimum: ["number", "integer"], maximum: ["number", "integer"], integer: ["number"], minLength: ["string"], maxLength: ["string"], pattern: ["string"], format: ["string"], minItems: ["array"], maxItems: ["array"] };
const unsupported = ["default", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "uniqueItems", "minProperties", "maxProperties"];
// What JSON cannot carry, by the name the language gives it.
const unsendable = new Set(["Date", "Map", "Set", "WeakMap", "WeakSet", "Promise", "RegExp", "Error", "Function", "Symbol", "URL", "Blob", "File", "ArrayBuffer", "Uint8Array", "Buffer"]);
const context = ["principal", "caller", "origin", "signal", "mcp"];

const posix = (path: string) => path.split(sep).join("/");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 32);

function findUp(directory: string, name: string): string | undefined {
  for (; ; directory = dirname(directory)) {
    if (existsSync(join(directory, name))) return join(directory, name);
    if (dirname(directory) === directory) return undefined;
  }
}

// The source files that could hold an app's defineApp or addFunctions call: no compiler is loaded for an app with none.
function candidates(root: string): string[] {
  const found: string[] = [];
  (function walk(directory: string, depth: number) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth < 8 && !entry.name.startsWith(".") && !skipped.has(entry.name)) walk(path, depth + 1);
      } else if (/\.[mc]?tsx?$/.test(entry.name) && !/\.d\.[mc]?ts$/.test(entry.name)) {
        const text = readFileSync(path, "utf8");
        if (mentions.test(text) && generated.test(text)) found.push(path);
      }
    }
  })(root, 0);
  return found.sort();
}

interface Doc { text: string; tags: [string, string][] }

/**
 * The signatures of the functions an app gives to defineApp or addFunctions, by name, or undefined when none of its
 * source files imports either from its generated clients. Throws, naming each, when a function's types say something
 * JSON Schema cannot, or leave it unsaid.
 */
export function derive(root: string): Derived | undefined {
  const files = candidates(root);
  if (!files.length) return undefined;
  const require = createRequire(join(root, "package.json"));
  let api: Any, ast: Any;
  try {
    [api, ast] = [require("typescript/sync"), require("typescript/ast")];
  } catch {
    if (!files.some(file => imported.test(readFileSync(file, "utf8")))) return undefined;
    let found: string | undefined;
    try {
      found = (require("typescript/package.json") as { version?: string }).version;
    } catch {
      // No TypeScript at all.
    }
    throw new MissingTypeScript(`reading functions from their types needs TypeScript 7.1 or later among the app's dependencies${found ? `, and it has ${found}` : ""}`);
  }
  const config = findUp(root, "tsconfig.json");
  if (!config) throw new Error("reading functions from their types needs a tsconfig.json in the app's directory or above it");
  const { API, TypeFlags, SignatureKind, SymbolFlags } = api;
  const client = new API({ cwd: root });
  try {
    const project = client.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
    if (!project) throw new Error(`${config} could not be opened as a project`);
    const { checker, program } = project;
    const options = program.getCompilerOptions();
    if (!(options.strictNullChecks ?? options.strict)) throw new Error("reading functions from their types needs strict or strictNullChecks in tsconfig.json: without it every type also allows null and undefined");

    const refused: string[] = [];
    const refuse = (where: string, why: string): Schema => (refused.push(`${where}: ${why}`), {});
    const resolved = (handle: Any): Any => handle?.resolve(project);
    const unwrapped = (node: Any): Any => {
      while (node && (ast.isAsExpression(node) || ast.isSatisfiesExpression(node) || ast.isParenthesizedExpression(node))) node = node.expression;
      return node;
    };

    // A doc comment belongs to what follows it: directly, or from the line above. One that trails the line before
    // would be read as the next member's, so it is refused, and one a blank line away is not a doc comment at all.
    function docOf(node: Any, where: string): Doc | undefined {
      if (!node) return undefined;
      const trivia: string = node.getFullText().slice(0, node.getLeadingTriviaWidth());
      let last: { start: number; end: number } | undefined;
      for (let at = 0; at < trivia.length; ) {
        if (trivia.startsWith("//", at)) {
          const end = trivia.indexOf("\n", at);
          at = end < 0 ? trivia.length : end;
        } else if (trivia.startsWith("/*", at)) {
          const end = trivia.indexOf("*/", at + 2);
          if (end < 0) break;
          if (trivia.startsWith("/**", at) && end > at + 2) last = { start: at, end: end + 2 };
          else last = undefined;
          at = end + 2;
        } else at++;
      }
      if (!last) return undefined;
      const before = trivia.slice(0, last.start), after = trivia.slice(last.end);
      if (after.trim() || (after.match(/\n/g)?.length ?? 0) > 1) return undefined;
      if (node.pos > 0 && !before.includes("\n") && after.includes("\n")) {
        refuse(where, "the doc comment before it trails the line above: put it on its own line, or directly before what it documents");
        return undefined;
      }
      const body = trivia.slice(last.start + 3, last.end - 2).split("\n").map(line => line.replace(/^\s*\*? ?/, "")).join("\n");
      const parts = body.split(/(?:^|\s)@(?=[A-Za-z])/);
      const tags = parts.slice(1).map((part): [string, string] => {
        const [, name = "", text = ""] = /^(\w+)\s*([\s\S]*)$/.exec(part) ?? [];
        return [name, text.trim()];
      });
      return { text: parts[0]!.replace(/\s+/g, " ").replace(/[\u200b-\u200d\ufeff]/g, "").trim(), tags };
    }
    // The statement a name was declared by, which is where its doc comment stands.
    const declaredBy = (declaration: Any): Any => (declaration && ast.isVariableDeclaration(declaration) ? declaration.parent?.parent : declaration);

    function constrain(schema: Schema, doc: Doc, where: string) {
      for (const [tag, text] of doc.tags) {
        if (unsupported.includes(tag)) refuse(where, `@${tag} is not supported: check it in the function`);
        if (!fits[tag]) continue;
        if (!fits[tag].includes(schema.type)) {
          refuse(where, `@${tag} applies to ${tag === "integer" ? "a number" : fits[tag].includes("string") ? "a string" : fits[tag].includes("array") ? "an array" : "a number"}, and this is ${schema.type ?? "not one"}`);
        } else if (tag === "integer") {
          schema.type = "integer";
        } else if (numeric.includes(tag)) {
          if (!text || !Number.isFinite(Number(text))) refuse(where, `@${tag} takes a number, not ${JSON.stringify(text)}`);
          else schema[tag] = Number(text);
        } else if (tag === "pattern") {
          try {
            new RegExp(text, "u");
            if (!text) throw new Error("empty");
            schema.pattern = text;
          } catch {
            refuse(where, `@pattern ${JSON.stringify(text)} is not a regular expression`);
          }
        } else if (!text) refuse(where, `@${tag} takes a value`);
        else schema[tag] = text;
      }
    }

    const visiting = new Set<number>();
    // Set once a type turns out to contain itself, so that one such type is refused once and not at every turn of it.
    let endless = false;
    function schemaOf(type: Any, where: string, depth = 0, member = false): Schema {
      if (endless) return {};
      if (depth > 16) return (endless = true), refuse(where, "is nested too deeply, or contains itself, which is not supported yet");
      const flags: number = type.flags;
      if (flags & TypeFlags.Any) return refuse(where, "any says nothing; name the type here, in this app's own source");
      if (flags & TypeFlags.Unknown) return refuse(where, "unknown says nothing; name the type");
      if (flags & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral | TypeFlags.BooleanLiteral)) return { const: type.value };
      if (flags & TypeFlags.TemplateLiteral) return refuse(where, "a template literal type is not checked as written; use string, with @pattern if it has a form");
      if (flags & TypeFlags.String) return { type: "string" };
      if (flags & TypeFlags.Number) return { type: "number" };
      if (flags & TypeFlags.Boolean) return { type: "boolean" };
      if (flags & TypeFlags.Null) return { type: "null" };
      if (flags & TypeFlags.Union) {
        const parts: Any[] = type.getTypes();
        // Only a member that may be left out can be undefined: JSON has no way to say it anywhere else.
        if (!member && parts.some(part => part.flags & TypeFlags.Undefined)) return refuse(where, "undefined is not JSON; use null, or leave the member out");
        const members = parts.filter(part => !(part.flags & TypeFlags.Undefined)).map(part => schemaOf(part, where, depth + 1));
        const values = members.filter(schema => "const" in schema).map(schema => schema.const);
        const boolean = values.includes(true) && values.includes(false);
        const literals = values.filter(value => !(boolean && typeof value === "boolean"));
        const merged = [...(boolean ? [{ type: "boolean" }] : []), ...(literals.length > 1 ? [{ enum: literals }] : literals.map(value => ({ const: value }))), ...members.filter(schema => !("const" in schema))];
        return merged.length === 1 ? merged[0]! : { anyOf: merged };
      }
      if (flags & TypeFlags.TypeParameter) return refuse(where, "a type parameter is not a type a caller can send");
      if (flags & TypeFlags.Intersection) {
        // A branded string or number is sent as the string or number it is.
        const base = (type.getTypes() as Any[]).find(part => part.flags & (TypeFlags.String | TypeFlags.Number | TypeFlags.Boolean | TypeFlags.StringLiteral | TypeFlags.NumberLiteral));
        if (base) return schemaOf(base, where, depth + 1);
      }
      if (!(flags & (TypeFlags.Object | TypeFlags.Intersection))) return refuse(where, `${checker.typeToString(type)} has no JSON Schema`);
      if (visiting.has(type.id)) return (endless = true), refuse(where, "contains itself, which is not supported yet");
      visiting.add(type.id);
      try {
        if (checker.isArrayType(type)) return { type: "array", items: schemaOf(checker.getTypeArguments(type)[0], `${where}[]`, depth + 1) };
        if (checker.isTupleType(type)) return refuse(where, "a tuple is not supported yet; use an object with named members");
        const name: string | undefined = type.getSymbol()?.name;
        const properties: Any[] = checker.getPropertiesOfType(type);
        if (checker.getSignaturesOfType(type, SignatureKind.Call).length) return refuse(where, "a function is not JSON");
        const methods = properties.filter(property => property.flags & SymbolFlags.Method || checker.getSignaturesOfType(checker.getTypeOfSymbol(property), SignatureKind.Call).length);
        // A type that is mostly behaviour, such as a class from a library, is refused once and not method by method.
        if (name && unsendable.has(name) && methods.length) return refuse(where, `${name} is not JSON; send what it is made from`);
        if (name && !name.startsWith("__") && methods.length > 3) return refuse(where, `${name} has methods (${methods.slice(0, 3).map(property => property.name).join(", ")}, ...), so it is not data JSON can carry`);
        const indexes: Any[] = checker.getIndexInfosOfType(type);
        if (indexes.length > 1) return refuse(where, "more than one index signature has no JSON Schema here; use one, with string keys");
        if (indexes.length && !(indexes[0].keyType.flags & TypeFlags.String)) return refuse(where, "an index signature whose keys are not plain strings is not checked as written; use string keys");
        if (!properties.length && !indexes.length) return refuse(where, "{} allows anything; write Record<string, never> for an object with no members");
        const members: Schema = {}, required: string[] = [];
        for (const property of properties) {
          const hidden = property.name.startsWith("__@") ? "[symbol]" : property.name.startsWith("#") ? `.${property.name}` : undefined;
          const at = `${where}.${property.name}`;
          if (hidden) refuse(where + hidden, "a symbol or private member is not sent as JSON; leave it out of the type");
          else if (property.flags & SymbolFlags.Accessor) refuse(at, "a getter is in the type and may not be in the JSON; use a plain member");
          else {
            const propertyType = checker.getTypeOfSymbol(property);
            if (depth === 0) endless = false;
            const schema = schemaOf(propertyType, at, depth + 1, true);
            const doc = docOf(resolved(property.valueDeclaration ?? property.declarations?.[0]), at);
            if (doc) constrain(schema, doc, at);
            members[property.name] = { ...(doc?.text && { description: doc.text }), ...schema };
            const absent = property.flags & SymbolFlags.Optional || (propertyType.flags & TypeFlags.Union && (propertyType.getTypes() as Any[]).some(part => part.flags & TypeFlags.Undefined));
            if (!absent) required.push(property.name);
          }
        }
        // Record<string, never> is how an object with no members is written.
        const more = indexes.length && !(indexes[0].valueType.flags & TypeFlags.Never) ? schemaOf(indexes[0].valueType, `${where}[key]`, depth + 1) : false;
        return { type: "object", properties: members, ...(required.length && { required }), additionalProperties: more };
      } finally {
        visiting.delete(type.id);
      }
    }

    const signatures: Record<string, Signature> = {};
    for (const file of files) {
      const source = program.getSourceFile(file), shown = posix(relative(root, file));
      if (!source) {
        if (imported.test(readFileSync(file, "utf8"))) refused.push(`${shown}: is not among the files of ${posix(relative(root, config)) || "tsconfig.json"}`);
        continue;
      }
      // The names this file knows defineApp and addFunctions by, as it imports them from the generated clients.
      const locals = new Set<string>(), namespaces = new Set<string>();
      for (const statement of source.statements) {
        if (!ast.isImportDeclaration(statement) || !generated.test(statement.moduleSpecifier.text ?? "")) continue;
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ast.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
        else for (const element of bindings?.elements ?? []) if (mentions.test((element.propertyName ?? element.name).text)) locals.add(element.name.text);
      }
      if (!locals.size && !namespaces.size) continue;
      const lists: Any[] = [];
      (function visit(node: Any) {
        if (ast.isCallExpression(node)) {
          const callee = node.expression;
          const called = ast.isIdentifier(callee) ? locals.has(callee.text) : ast.isPropertyAccessExpression(callee) && ast.isIdentifier(callee.expression) && namespaces.has(callee.expression.text) && mentions.test(callee.name.text);
          if (called) {
            const list = unwrapped(node.arguments[1]);
            if (list && ast.isObjectLiteralExpression(list)) lists.push(list);
            else refused.push(`${shown}: list the functions in the call itself, each by name, as in { greet, remove }`);
          }
        }
        node.forEachChild(visit);
      })(source);
      if (!lists.length && !refused.length) refused.push(`${shown}: imports defineApp or addFunctions and calls neither: the functions an app offers are read from that call`);

      for (const property of lists.flatMap(list => [...list.properties])) {
        const shorthand = ast.isShorthandPropertyAssignment(property);
        if (!shorthand && !ast.isPropertyAssignment(property)) {
          refused.push(`${shown}: list each function by name, without spreads or methods`);
          continue;
        }
        if (!ast.isIdentifier(property.name) && !ast.isStringLiteral(property.name)) {
          refused.push(`${shown}: a function's name is written out, not computed`);
          continue;
        }
        const name: string = property.name.text;
        const value = shorthand ? property.name : unwrapped(property.initializer);
        // What is listed is one function, known where the app is written: a name, or the function itself.
        const inline = ast.isArrowFunction(value) || ast.isFunctionExpression(value) || ast.isCallExpression(value);
        let declaration: Any;
        if (!inline) {
          if (!ast.isIdentifier(value) && !ast.isPropertyAccessExpression(value)) {
            refused.push(`${name}: is listed as an expression; list a function by its name, or write it in place`);
            continue;
          }
          let symbol = shorthand ? checker.getShorthandAssignmentValueSymbol(property) : checker.getSymbolAtLocation(ast.isIdentifier(value) ? value : value.name);
          if (symbol && symbol.flags & SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
          declaration = resolved(symbol?.valueDeclaration);
          // NodeFlags.Const: a name that can be assigned again may not be the function that was read.
          if (declaration && ast.isVariableDeclaration(declaration) && !(declaration.parent?.flags & 2)) {
            refused.push(`${name}: is declared with let or var; declare a function an app offers with const`);
            continue;
          }
        }
        // A function declared with read, write or destructive is read as it was written, inside the declaration: the
        // declaration's own type says how it may be called, not what its author wrote.
        const site = unwrapped(inline ? value : declaration && ast.isVariableDeclaration(declaration) ? declaration.initializer : undefined);
        const written = site && ast.isCallExpression(site) && ast.isIdentifier(site.expression) && /^(?:read|write|destructive)$/.test(site.expression.text) ? unwrapped(site.arguments[0]) : undefined;
        const type = checker.getTypeAtLocation(written ?? value);
        const calls: Any[] = checker.getSignaturesOfType(type, SignatureKind.Call);
        if (calls.length !== 1) {
          refused.push(`${name}: ${calls.length ? "a function with overloads has no one signature" : "is not a function"}`);
          continue;
        }
        const [signature] = calls;
        const doc = docOf(inline ? property : declaredBy(declaration), name);
        if (!doc?.text) refused.push(`${name}: needs a doc comment directly above it, which is what a model reads to choose it`);
        const signed: { description: string; inputSchema?: Schema; outputSchema?: Schema; text?: boolean } = { description: doc?.text ?? "" };
        endless = false;
        const before = refused.length;
        if (signature.parameters.length) {
          const parameter = checker.getParameterType(signature, 0);
          const names = new Set((parameter.flags & TypeFlags.Object ? (checker.getPropertiesOfType(parameter) as Any[]) : []).map(member => member.name));
          if (context.every(member => names.has(member))) {
            refused.push(`${name} input: a function takes its input first and its context second; with no input, write (_: Record<string, never>, ctx: Context)`);
          } else {
            const input = schemaOf(parameter, `${name} input`);
            if (input.type === "object") signed.inputSchema = input;
            else if (refused.length === before) refused.push(`${name} input: a function takes one object of named arguments`);
          }
        }
        const returned = checker.getAwaitedType(checker.getReturnTypeOfSignature(signature));
        const parts: Any[] = returned.flags & TypeFlags.Union ? returned.getTypes() : [returned];
        const something = parts.filter(part => !(part.flags & (TypeFlags.Void | TypeFlags.Undefined)));
        const textual = something.every(part => part.flags & (TypeFlags.String | TypeFlags.StringLiteral | TypeFlags.TemplateLiteral));
        // Text is sent as it is. A function typed as returning nothing sends nothing, whatever it returns.
        if (textual && something.length) signed.text = true;
        if (!textual) {
          const stated = resolved(signature.declaration)?.type;
          const at = refused.length;
          if (something.length !== parts.length) refused.push(`${name} result: may be nothing, which its callers cannot tell from a failure; return the object every time, or throw a ToolError`);
          // What a function sends is what it says it sends, not whatever its body happens to return.
          else if (!stated) refused.push(`${name} result: write the type it returns, so that what callers are sent is what was meant: (input): { ... } => ...`);
          else {
            endless = false;
            const output = schemaOf(returned, `${name} result`);
            if (output.type === "object") signed.outputSchema = output;
            else if (refused.length === at) refused.push(`${name} result: a function returns an object, text or nothing`);
          }
        }
        if (name in signatures && JSON.stringify(signatures[name]) !== JSON.stringify(signed)) refused.push(`${name}: names two different functions; an app's functions have one name each`);
        signatures[name] = signed;
      }
    }
    if (refused.length) throw new Error(`cannot read these from their types:\n${[...new Set(refused)].map(line => `  ${line}`).join("\n")}`);
    if (!Object.keys(signatures).length) return undefined;
    // What the signatures were read from: every source file of the project that is the app's own.
    const sources: Record<string, string> = {};
    for (const file of program.getSourceFileNames() as string[]) {
      const path = posix(relative(root, file));
      // What is generated is written after the signatures are read, so it is not part of what they were read from.
      if (path.startsWith("..") || /(?:^|\/)(?:node_modules|generated)\//.test(path) || !existsSync(file)) continue;
      sources[path] = digest(file);
    }
    return { signatures, sources };
  } finally {
    client.close();
  }
}

/**
 * The signatures an app runs with: the ones kept in its generated clients when its source is as it was when they were
 * read, and otherwise the ones its source says now. The generated #holon-sh calls this, with its own address.
 */
export function current(at: string, kept: Derived | null): Signatures {
  const packaged = findUp(dirname(fileURLToPath(at)), "package.json");
  if (!packaged) throw new Error("The generated clients are not inside an app with a package.json");
  const root = dirname(packaged);
  // A file that is gone cannot be compared, and one that differs has been edited since.
  if (kept && Object.entries(kept.sources).every(([path, hash]) => !existsSync(join(root, path)) || digest(join(root, path)) === hash)) return kept.signatures;
  let derived: Derived | undefined;
  try {
    derived = derive(root);
  } catch (error) {
    if (error instanceof MissingTypeScript && kept) throw new Error("This app's source has changed since its functions were last read, and it has no TypeScript 7.1 to read them again: run holon types generate", { cause: error });
    throw error;
  }
  if (!derived) throw new Error("No call of defineApp or addFunctions was found in this app's source files");
  return derived.signatures;
}
