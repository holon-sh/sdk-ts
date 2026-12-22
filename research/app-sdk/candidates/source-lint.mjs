// Spike: findings holon check could print from an app's source. node lint.mjs DIR
import { createRequire } from "node:module"; import { resolve, join, relative } from "node:path";
const root = resolve(process.argv[2]), require = createRequire(join(root, "package.json"));
const { API } = require("typescript/sync"), ast = require("typescript/ast");
const client = new API({ cwd: root }), config = join(root, "tsconfig.json");
const { program } = client.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
const said = [];
for (const file of program.getSourceFileNames()) {
  if (/node_modules|generated|\.test\.ts$/.test(file) || relative(root, file).startsWith("..")) continue;
  const source = program.getSourceFile(file), text = source.text;
  const at = node => { const start = node.getStart(source); return `${relative(root, file)}:${text.slice(0, start).split("\n").length}`; };
  const find = (node, why) => said.push(`${at(node)}: ${why}`);
  (function visit(node) {
    if (ast.isNewExpression(node) && node.expression.getText(source) === "ToolError" && node.arguments?.[0] && /\.(message|stack)\b|^String\((e|err|error)\)$/.test(node.arguments[0].getText(source))) find(node, "a ToolError made from another error's message sends that message to the caller; say what the caller can do, and keep the error as its cause");
    if (ast.isPropertyAssignment(node) && node.name.getText(source) === "authorize" && ast.isArrowFunction(node.initializer) && node.initializer.body.getText(source) === "true") find(node, "authorize allows everyone; leave it out");
    if (ast.isPropertyAssignment(node) && node.name.getText(source) === "confirm" && node.initializer.getText(source) === "false") find(node, "destructive, and asks nobody first");
    if (ast.isAsExpression(node) && /^(never|any|unknown)$/.test(node.type.getText(source))) find(node, `\`as ${node.type.getText(source)}\` turns the type checker off for a value`);
    if (ast.isCallExpression(node) && /^(read|write)$/.test(node.expression.getText(source))) {
      const name = node.parent && ast.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : "", called = node.arguments[0]?.getText(source) ?? "";
      const verb = /^(delete|remove|purge|drop|clear|wipe|cancel|revoke)/i.exec(name) ?? /\.(delete|remove|purge|drop|destroy)\(/.exec(called);
      if (verb) find(node, `${name} is declared ${node.expression.getText(source)} and ${verb[0].replace(/[.(]/g, "")}s something: is it destructive?`);
      const returns = node.arguments[0]?.type?.getText(source) ?? "";
      if (/string/.test(returns) && /JSON\.stringify\(/.test(called)) find(node, `${name} returns JSON as text; return the object, so callers get its type`);
    }
    node.forEachChild(visit);
  })(source);
}
console.log(said.join("\n") || "no findings"); client.close();
