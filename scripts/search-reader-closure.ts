import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

export const SEARCH_READER_ROOTS = ['src/host/v2/search-reader-worker.ts'] as const;
export const SEARCH_READER_ADAPTER = 'src/host/v2/search-reader.ts';
export const SEARCH_READER_IDENTITY = 'src/host/v2/search-reader-identity.ts';
const ALLOWED_EXTERNAL = new Set(['bun:sqlite', 'node:crypto', 'node:fs', 'node:os', 'node:path', 'node:url', 'sqlite-vec']);
// These are policy/identity data only. No producer, transport, client, or launcher.
const PURE_BROKER = /^(?:binding-admissions\.ts|llama-sentinels\.ts|llama-sentinels(?:-4b|-06b)?-data\.json)$/;
const FORBIDDEN = /^src\/(?:write\/|host\/v2\/(?!search-reader-(?:worker|identity)\.ts$)|plugin\/index\.ts$|session\/session-embeddings\.ts$|core\/(?:schema|migrations)\.ts$|embedding\/(?:query|space-query)\.ts$)/;
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

function valueImports(path: string, bytes: Buffer) {
  const file = ts.createSourceFile(path, bytes.toString('utf8'), ts.ScriptTarget.Latest, true);
  const edges: string[] = [];
  const add = (node?: ts.Node) => {
    if (!node || !ts.isStringLiteralLike(node)) throw new Error(`${path}: unresolved runtime import`);
    edges.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    // Bun's alternate env bindings and Bun.plugin cannot be wrapped by the import actor.
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const object = node.expression.getText(file);
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : node.argumentExpression.getText(file).replace(/^['"]|['"]$/g, '');
      if (key === 'env' && (object === 'Bun' || object === 'import.meta') || key === 'plugin' && object === 'Bun') {
        throw new Error(`${path}: uninstrumentable search reader API ${object}.${key}`);
      }
    }
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause, named = clause?.namedBindings;
      if (!clause?.isTypeOnly && (clause?.name || !named || !ts.isNamedImports(named)
        || !named.elements.length || named.elements.some(element => !element.isTypeOnly))) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
      const named = node.exportClause;
      if (!named || !ts.isNamedExports(named) || !named.elements.length || named.elements.some(element => !element.isTypeOnly)) add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(callee) && callee.text === 'require'
        || ts.isPropertyAccessExpression(callee) && callee.name.text === 'require') add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return edges;
}

export function searchReaderClosure(root: string) {
  const files = new Map<string, string>(), external = new Set<string>();
  function localImport(path: string, name: string): string {
    const target = resolve(dirname(resolve(root, path)), name);
    const match = [target, target.replace(/\.js$/, '.ts'), `${target}.ts`].find(existsSync);
    const child = match && relative(root, match).replaceAll('\\', '/');
    if (!child?.startsWith('src/') || !/\.(?:ts|js|json)$/.test(child)) throw new Error(`${path}: unresolved runtime import ${name}`);
    return child;
  }
  function walk(path: string) {
    if (files.has(path)) return;
    const policyPath = path.toLowerCase(), broker = 'src/embedding/broker/';
    if (FORBIDDEN.test(policyPath) || policyPath.startsWith(broker) && !PURE_BROKER.test(policyPath.slice(broker.length))) {
      throw new Error(`Forbidden search reader dependency: ${path}`);
    }
    const absolute = resolve(root, path), bytes = readFileSync(absolute);
    files.set(path, sha256(bytes));
    if (path.endsWith('.json')) return;
    for (const name of valueImports(path, bytes)) {
      if (!name.startsWith('./') && !name.startsWith('../')) {
        if (!ALLOWED_EXTERNAL.has(name)) throw new Error(`${path}: forbidden external dependency ${name}`);
        external.add(name);
        continue;
      }
      walk(localImport(path, name));
    }
  }
  for (const path of SEARCH_READER_ROOTS) walk(path);
  const paths = [...files.keys()].sort();
  // The incumbent main adapter implements the other side of the shared protocol.
  // Hash its bytes, without admitting it to the Worker's value-import closure.
  const adapter = readFileSync(resolve(root, SEARCH_READER_ADAPTER));
  for (const name of valueImports(SEARCH_READER_ADAPTER, adapter)) {
    if (!name.startsWith('.') || !files.has(localImport(SEARCH_READER_ADAPTER, name)))
      throw new Error(`Uncovered search reader adapter dependency: ${name}`);
  }
  files.set(SEARCH_READER_ADAPTER, sha256(adapter));
  const identityPaths = [...files.keys()].filter(path => path !== SEARCH_READER_IDENTITY).sort();
  const digest = sha256(identityPaths.map(path => `${path}\t${files.get(path)}\n`).join(''));
  return { digest, paths, identityPaths, external: [...external].sort() };
}

const identitySource = (digest: string) => `// Generated by scripts/search-reader-closure.ts --write.\nexport const SEARCH_READER_CLOSURE = '${digest}';\n`;
export function verifySearchReaderClosure(root: string) {
  const closure = searchReaderClosure(root);
  if (readFileSync(resolve(root, SEARCH_READER_IDENTITY), 'utf8') !== identitySource(closure.digest)) {
    throw new Error('Search reader closure digest drift; regenerate the identity from the reviewed source');
  }
  return closure;
}

if (import.meta.main) {
  const args = process.argv.slice(2), root = resolve(args[0] === '--write' ? process.cwd() : args[0] ?? process.cwd());
  if (args[0] === '--write') writeFileSync(resolve(root, SEARCH_READER_IDENTITY), identitySource(searchReaderClosure(root).digest));
  else console.log(JSON.stringify(verifySearchReaderClosure(root), null, 2));
}
