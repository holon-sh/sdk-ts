// Reads the signatures of an app's functions from their types, with the app's own TypeScript: each function's
// description from its doc comment, and its parameter and result as JSON Schema. defineApp and addFunctions call this
// with the file they are called in, as an app starts; the CLI calls it the same way where it reads an app's contract.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import type { Signature, Signatures } from "./app.js";

/** Thrown when the app has functions to read and no TypeScript that can read them. */
export class MissingTypeScript extends Error { override name = "MissingTypeScript"; }

// The compiler's own API, loaded from the app at run time: its shapes are read as they are, not declared here.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Schema = Record<string, Any>;

// Where defineApp, addFunctions and the declarations of a function's effect are imported from.
const home = "holon-sh/app", offered = ["defineApp", "addFunctions"], effects = ["read", "write", "destructive"];
const numeric = ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"], counts = ["minLength", "maxLength", "minItems", "maxItems"];
// https://json-schema.org/draft/2020-12/json-schema-validation#section-7.3
const formats = ["date-time", "date", "time", "duration", "email", "hostname", "ipv4", "ipv6", "uri", "uri-reference", "uuid"];
// Tags that document and constrain nothing. Any other is refused, since a constraint that is misspelt is a constraint lost.
const documenting = ["deprecated", "example", "see", "since", "remarks", "param", "returns", "throws", "internal", "public", "link"];
const fits: Record<string, string[]> = { minimum: ["number", "integer"], maximum: ["number", "integer"], integer: ["number"], minLength: ["string"], maxLength: ["string"], pattern: ["string"], format: ["string"], minItems: ["array"], maxItems: ["array"] };
const unsupported = ["default", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "uniqueItems", "minProperties", "maxProperties"];
// What JSON cannot carry, by the name the language gives it.
const unsendable = new Set(["Date", "Map", "Set", "WeakMap", "WeakSet", "Promise", "RegExp", "Error", "Function", "Symbol", "URL", "Blob", "File", "ArrayBuffer", "Uint8Array", "Buffer"]);

const posix = (path: string) => path.split(sep).join("/");

function findUp(directory: string, name: string): string | undefined {
  for (; ; directory = dirname(directory)) {
    if (existsSync(join(directory, name))) return join(directory, name);
    if (dirname(directory) === directory) return undefined;
  }
}

interface Doc { text: string; tags: [string, string][] }

/**
 * The signatures of the functions a file gives to defineApp or addFunctions, by name. Throws, naming each, when a
 * function's types say something JSON Schema cannot, or leave it unsaid.
 */
export function derive(file: string): Signatures {
  const packaged = findUp(dirname(file), "package.json");
  if (!packaged) throw new Error(`${file} is not inside an app with a package.json`);
  const root = dirname(packaged), shown = posix(relative(root, file));
  const require = createRequire(packaged);
  let api: Any, ast: Any;
  try {
    [api, ast] = [require("typescript/sync"), require("typescript/ast")];
  } catch (error) {
    let found: string | undefined;
    try {
      found = (require("typescript/package.json") as { version?: string }).version;
    } catch {
      // No TypeScript at all.
    }
    const recent = found !== undefined && Number(found.split(".")[0]) * 100 + Number(found.split(".")[1]) >= 701;
    // A compiler that should have loaded and did not says why itself.
    throw new MissingTypeScript(
      recent ? `TypeScript ${found} could not be loaded to read functions from their types: ${(error as Error).message}` : `reading functions from their types needs TypeScript 7.1 or later among the app's dependencies${found ? `, and it has ${found}` : ""}`,
      { cause: error },
    );
  }
  const config = findUp(dirname(file), "tsconfig.json");
  if (!config) throw new Error("reading functions from their types needs a tsconfig.json in the app's directory or above it");
  const settings = posix(relative(root, config));
  const { API, TypeFlags, SignatureKind, SymbolFlags } = api;
  const client = new API({ cwd: root });
  try {
    const project = client.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
    if (!project) throw new Error(`${config} could not be opened as a project`);
    const { checker, program } = project;
    const options = program.getCompilerOptions();
    if (!(options.strictNullChecks ?? options.strict)) throw new Error(`reading functions from their types needs strict or strictNullChecks in ${settings}, the configuration the app's source is checked by: without it every type also allows null and undefined`);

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
      // A tag starts a line, as JSDoc has it; a constraint may also follow the text on its line. Anything else after an
      // at sign is text: a handle, a package, an address.
      const lines = trivia.slice(last.start + 3, last.end - 2).split("\n").map(line => line.replace(/^\s*\*? ?/, "").trimEnd());
      const text: string[] = [], tags: [string, string][] = [];
      for (const line of lines) {
        const [, lead = "", started, rest = ""] = /^(\s*)@([A-Za-z]+)\b\s*(.*)$/.exec(line) ?? [];
        if (started !== undefined && !lead.length) tags.push([started, rest]);
        else if (tags.length) tags[tags.length - 1]![1] += `\n${line}`;
        else {
          const inline = new RegExp(`\\s@(${[...Object.keys(fits), ...unsupported].join("|")})\\b`).exec(line);
          text.push(inline ? line.slice(0, inline.index) : line);
          if (inline) for (const each of line.slice(inline.index).split(/\s@(?=[A-Za-z])/).slice(1)) tags.push([/^\w+/.exec(each)![0], each.replace(/^\w+\s*/, "")]);
        }
      }
      for (const [tag] of tags) {
        if (!fits[tag] && !unsupported.includes(tag) && !documenting.includes(tag)) refuse(where, `@${tag} is not a tag this reads: the constraints are ${Object.keys(fits).map(each => `@${each}`).join(", ")}`);
      }
      return { text: text.join("\n").replace(/[\u00ad\u180e\u200b-\u200f\u2060\ufeff]/g, "").replace(/\n{3,}/g, "\n\n").trim(), tags: tags.map(([tag, value]): [string, string] => [tag, value.trim()]) };
    }
    // Where a name's doc comment stands: before the statement for the first name it declares, and before the name itself
    // for any other, so that one name is never described by another's comment.
    const declaredBy = (declaration: Any): Any => (declaration && ast.isVariableDeclaration(declaration) && declaration.parent?.declarations?.[0] === declaration ? declaration.parent.parent : declaration);

    function constrain(given: Schema, doc: Doc, where: string) {
      for (const [tag, text] of doc.tags) {
        if (unsupported.includes(tag)) refuse(where, `@${tag} is not supported: check it in the function`);
        if (!fits[tag]) continue;
        // A member that may be null is constrained where it is not.
        const schema: Schema = given.anyOf?.find((each: Schema) => fits[tag]!.includes(each.type)) ?? given;
        const kind = tag === "integer" ? "a number" : fits[tag].includes("string") ? "a string" : fits[tag].includes("array") ? "an array" : "a number";
        if (!fits[tag].includes(schema.type)) {
          refuse(where, `@${tag} applies to ${kind}, and this is ${schema.type ?? "not one"}`);
        } else if (tag === "integer") {
          schema.type = "integer";
        } else if (numeric.includes(tag)) {
          const value = Number(text);
          if (!text || !Number.isFinite(value)) refuse(where, `@${tag} takes a number, not ${JSON.stringify(text)}`);
          else if (counts.includes(tag) && !(Number.isInteger(value) && value >= 0)) refuse(where, `@${tag} takes a whole number that is not negative, not ${text}`);
          else schema[tag] = value;
        } else if (tag === "pattern") {
          try {
            new RegExp(text, "u");
            if (!text || /\n/.test(text)) throw new Error("empty");
            schema.pattern = text;
          } catch {
            refuse(where, `@pattern ${JSON.stringify(text)} is not a regular expression: the pattern is the rest of its line`);
          }
        } else if (!formats.includes(text)) refuse(where, `@format takes one of ${formats.join(", ")}, not ${JSON.stringify(text)}`);
        else schema[tag] = text;
      }
    }
    // A union's values in the order their author wrote them, where the source shows it: the compiler keeps its own.
    function ordered(schema: Schema, texts: string[]) {
      for (const each of [schema, ...(schema.anyOf ?? [])] as Schema[]) {
        if (!each.enum) continue;
        const values: unknown[] = each.enum;
        const text = texts.find(candidate => values.every(value => typeof value !== "string" || candidate.includes(JSON.stringify(value)) || candidate.includes(`'${value}'`)));
        const at = (value: unknown) => (typeof value === "string" ? Math.max(text!.indexOf(JSON.stringify(value)), text!.indexOf(`'${value}'`)) : -1);
        if (text && values.every(value => typeof value === "string")) each.enum = [...values].sort((a, b) => at(a) - at(b));
      }
    }

    const visiting = new Set<number>();
    // Set once a type turns out to contain itself, so that one such type is refused once and not at every turn of it.
    let endless = false;
    // Set while a result is read: what a function sends is its value as JSON, so a date is sent as the text of one.
    let sending = false;
    // A type is read once, however many members have it.
    const read = new Map<string, Schema>();
    function schemaOf(type: Any, where: string, depth = 0, member = false): Schema {
      if (endless) return {};
      const known = `${type.id}:${member}:${sending}`;
      if (read.has(known)) return structuredClone(read.get(known)!);
      const before = refused.length, schema = shapeOf(type, where, depth, member);
      // Only what was read without a refusal is kept, so that every place a refused type stands is named.
      if (refused.length === before && !endless) read.set(known, structuredClone(schema));
      return schema;
    }
    function shapeOf(type: Any, where: string, depth: number, member: boolean): Schema {
      if (depth > 16) return (endless = true), refuse(where, "is nested too deeply, or contains itself, which is not supported yet");
      const flags: number = type.flags;
      if (flags & TypeFlags.Any) return refuse(where, "any says nothing; name the type (an import that does not resolve is read as any too)");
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
        const kinds = new Set(literals.map(value => typeof value));
        const named = { ...(kinds.size === 1 && { type: [...kinds][0] }), enum: literals };
        const merged = [...(boolean ? [{ type: "boolean" }] : []), ...(literals.length > 1 ? [named] : literals.map(value => ({ const: value }))), ...members.filter(schema => !("const" in schema))];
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
        if (sending && name === "Date" && properties.some(property => property.name === "toISOString")) return { type: "string", format: "date-time" };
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
          else if (property.name === "__proto__") refuse(at, "__proto__ is not a name a member can have in JSON that is safe to read");
          else if (property.flags & SymbolFlags.Accessor) refuse(at, "a getter is in the type and may not be in the JSON; use a plain member");
          else {
            const propertyType = checker.getTypeOfSymbol(property);
            if (depth === 0) endless = false;
            const schema = schemaOf(propertyType, at, depth + 1, true);
            const declaration = resolved(property.valueDeclaration ?? property.declarations?.[0]);
            const doc = docOf(declaration, at);
            // A type with a name of its own may carry its constraints there. A name for a string or a number leaves no
            // trace in the type, so it is found where the member is written.
            const written = declaration?.type && ast.isTypeReferenceNode(declaration.type) ? checker.getSymbolAtLocation(declaration.type.typeName) : undefined;
            const target = written && written.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(written) : written;
            const alias = [resolved(target?.declarations?.[0]), resolved(propertyType.aliasSymbol?.declarations?.[0])].find(node => node && ast.isTypeAliasDeclaration(node));
            const named = alias && docOf(alias, at);
            if (named) constrain(schema, named, at);
            if (doc) constrain(schema, doc, at);
            ordered(schema, [declaration, alias].filter(Boolean).map(node => node.getText() as string));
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

    const source = program.getSourceFile(file);
    if (!source) throw new Error(`${shown} is not among the files of ${settings}, so the types of its functions cannot be read`);
    // Where a declaration stands, which is what tells one from another of its name.
    const placed = (node: Any): string | undefined => (node ? `${node.getSourceFile().fileName}:${node.pos}` : undefined);
    const declarationOf = (symbol: Any): Any => resolved(symbol?.valueDeclaration ?? symbol?.declarations?.[0]);
    // What this file imports from holon-sh/app, and what that module exports under the names read here.
    const locals = new Set<string>(), namespaces = new Set<string>(), exported = new Map<string, string>();
    let contextType: Any;
    const contextMembers = new Set<string>();
    for (const statement of source.statements) {
      if (!ast.isImportDeclaration(statement) || statement.moduleSpecifier.text !== home) continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ast.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else for (const element of bindings?.elements ?? []) if (offered.includes((element.propertyName ?? element.name).text)) locals.add(element.name.text);
      const module = checker.getSymbolAtLocation(statement.moduleSpecifier);
      for (const symbol of (module ? checker.getExportsOfModule(module) : []) as Any[]) {
        const target = symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        if ([...offered, ...effects].includes(symbol.name)) exported.set(placed(declarationOf(target)) ?? "", symbol.name);
        if (symbol.name !== "Context") continue;
        contextType = checker.getDeclaredTypeOfSymbol(target);
        for (const member of checker.getPropertiesOfType(contextType) as Any[]) contextMembers.add(placed(declarationOf(member)) ?? "");
      }
    }
    if (!locals.size && !namespaces.size) throw new Error(`${shown}: import defineApp or addFunctions from "${home}" in the file that calls it, which is the file its functions are read from`);
    // Which of holon-sh/app's own a call is of, whatever name the file gave it.
    const calls = (callee: Any): string | undefined => {
      const symbol = checker.getSymbolAtLocation(ast.isPropertyAccessExpression(callee) ? callee.name : callee);
      return exported.get(placed(declarationOf(symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)) ?? "?");
    };
    const refusedHere = (why: string) => void refused.push(`${shown}: ${why}`);
    const lists: Any[] = [];
    (function visit(node: Any) {
      if (ast.isCallExpression(node)) {
        const callee = node.expression;
        const named = ast.isIdentifier(callee) ? locals.has(callee.text) : ast.isPropertyAccessExpression(callee) && ast.isIdentifier(callee.expression) && namespaces.has(callee.expression.text);
        if (named && offered.includes(calls(callee) ?? "")) {
          // defineApp(import.meta, manifest, functions) and addFunctions(import.meta, server, functions).
          const list = unwrapped(node.arguments[2]);
          if (list && ast.isObjectLiteralExpression(list)) lists.push(list);
          else refusedHere("list the functions in the call itself, each by name, as in { greet, remove }");
        }
      }
      node.forEachChild(visit);
    })(source);
    if (!lists.length && !refused.length) refusedHere("imports defineApp or addFunctions and calls neither: the functions an app offers are read from that call");

    const signatures: Record<string, Signature> = {};
    // Where each function is written, for whoever has to find it.
    const located = new Map<string, string>();
    {
      for (const property of lists.flatMap(list => [...list.properties])) {
        const shorthand = ast.isShorthandPropertyAssignment(property);
        if (!shorthand && !ast.isPropertyAssignment(property)) {
          refusedHere("list each function by name, without spreads or methods");
          continue;
        }
        if (!ast.isIdentifier(property.name) && !ast.isStringLiteral(property.name)) {
          refusedHere("a function's name is written out, not computed");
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
          // A member of an object can be given another function after this one is read; a module's exports cannot.
          if (ast.isPropertyAccessExpression(value)) {
            const holder = ast.isIdentifier(value.expression) ? declarationOf(checker.getSymbolAtLocation(value.expression)) : undefined;
            if (!holder || !ast.isNamespaceImport(holder)) {
              refused.push(`${name}: is a member of an object, which may hold another function by the time it runs; list a function declared with const or function, or one a module exports`);
              continue;
            }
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
        const written = site && ast.isCallExpression(site) && effects.includes(calls(site.expression) ?? "") ? unwrapped(site.arguments[0]) : undefined;
        const stands = inline ? property : declaration;
        if (stands) located.set(name, `${posix(relative(root, stands.getSourceFile().fileName))}:${(stands.getSourceFile().getLineAndCharacterOfPosition(stands.getStart?.() ?? stands.pos).line as number) + 1}`);
        const type = checker.getTypeAtLocation(written ?? value);
        const callable: Any[] = checker.getSignaturesOfType(type, SignatureKind.Call);
        if (callable.length !== 1) {
          refused.push(`${name}: ${callable.length ? "a function with overloads has no one signature" : "is not a function"}`);
          continue;
        }
        const [signature] = callable;
        const doc = docOf(inline ? property : declaredBy(declaration), name);
        if (!doc?.text) refused.push(`${name}: needs a doc comment directly above it, which is what a model reads to choose it`);
        const signed: { description: string; inputSchema?: Schema; outputSchema?: Schema; text?: boolean } = { description: doc?.text ?? "" };
        endless = false;
        const before = refused.length;
        if (signature.parameters.length) {
          const parameter = checker.getParameterType(signature, 0);
          // What Holon gives a function is not what a caller sends: a function with no input takes its context alone.
          const given = (parameter.flags & (TypeFlags.Object | TypeFlags.Intersection) ? (checker.getPropertiesOfType(parameter) as Any[]) : []).filter(member => contextMembers.has(placed(declarationOf(member)) ?? "?"));
          if (contextType && parameter === contextType) {
            // Its context, and no input.
          } else if (given.length) {
            refused.push(`${name} input: ${given.map(member => member.name).join(", ")} ${given.length > 1 ? "are" : "is"} what Holon tells a function, which no caller may send; take the whole Context, first where there is no input and second where there is`);
          } else {
            sending = false;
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
            sending = true;
            const output = schemaOf(returned, `${name} result`);
            sending = false;
            if (output.type === "object") signed.outputSchema = output;
            else if (refused.length === at) refused.push(`${name} result: a function returns an object, text or nothing`);
          }
        }
        if (name in signatures && JSON.stringify(signatures[name]) !== JSON.stringify(signed)) refused.push(`${name}: names two different functions; an app's functions have one name each`);
        signatures[name] = signed;
      }
    }
    if (refused.length) {
      const lines = [...new Set(refused)].map(line => {
        const at = located.get(/^[^\s:]+/.exec(line)?.[0] ?? "");
        return `  ${at ? `${at} ` : ""}${line}`;
      });
      throw new Error(`cannot read these from their types:\n${lines.join("\n")}`);
    }
    return signatures;
  } finally {
    client.close();
  }
}
