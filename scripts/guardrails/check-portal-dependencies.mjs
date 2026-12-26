/**
 * Check literal portal dependencies even when workspace packages are unbuilt.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category guardrail
 * @author AI-Generated
 * @date 2026-12-26
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import ts from "typescript";

// ============================================================================
// Public entrypoints
// ============================================================================
const PUBLIC_ENTRYPOINTS = new Set([
  "@vxture/core-locale",
  "@vxture/core-identity-sdk",
  "@vxture/core-identity-sdk/edge",
  "@vxture/core-utils/phone",
  "@vxture/core-utils/catalog",
  "@vxture/core-utils/governance",
]);
const BACKEND_PACKAGE =
  /^@vxture\/(?:(?:bff|core|service)-|(?:workers|model-runtime-client|ai-sdk)(?:\/|$))/;
const BACKEND_PATH = /^(?:bff|services|packages\/core)\//;
const GENERATED_DIRECTORIES = new Set([
  ".cache",
  ".next",
  ".turbo",
  "coverage",
  "dist",
  "node_modules",
  "out",
]);
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

// ============================================================================
// Source scan
// ============================================================================
function* sourceFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !GENERATED_DIRECTORIES.has(entry.name)) {
      yield* sourceFiles(path);
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
      yield path;
    }
  }
}

function importSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier;
  }
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return node.argument.literal;
  }
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))
  ) {
    return node.arguments[0];
  }
}

function isPrivateDependency(file, specifier) {
  if (PUBLIC_ENTRYPOINTS.has(specifier)) return false;
  if (BACKEND_PACKAGE.test(specifier)) return true;
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const target = normalize(join(dirname(file), specifier))
      .split(sep)
      .join("/");
    return BACKEND_PATH.test(target);
  }
  return false;
}

let violations = 0;
let scanned = 0;
for (const directory of ["portals", "business"]) {
  for (const file of sourceFiles(directory)) {
    scanned += 1;
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
    );
    const visit = (node) => {
      const specifier = importSpecifier(node);
      if (
        specifier &&
        ts.isStringLiteralLike(specifier) &&
        isPrivateDependency(file, specifier.text)
      ) {
        violations += 1;
        const { line } = source.getLineAndCharacterOfPosition(
          specifier.getStart(source),
        );
        process.stderr.write(
          `${file}:${line + 1}: private portal dependency ${specifier.text}\n`,
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
}

if (violations) process.exitCode = 1;
else
  process.stdout.write(
    `Portal dependency check passed for ${scanned} source files.\n`,
  );
