// Static checks for mechanically enforceable test-hygiene rules from .agents/skills/testing/SKILL.md
// and .agents/skills/provider-testing/SKILL.md. Parse-only, zero runtime cost.
//   - harness-waits-import: tests must import waitForHarnessIdleGeneration / waitForHarnessComposerValue
//     from tests/helpers/harness-waits.ts (which fails fast), not from src/shared/lib/harness-input-idle.ts.
//   - no-async-dist-copy: tests must copy dist/ with copyBuiltCli(), not fs.promises.cp() (10x slower under load).
//   - provider-contract-registry: provider-contract.test.ts must obtain models via src/model/providers/registry.ts,
//     not by importing concrete transport model classes directly.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ALLOWED_RAW_HARNESS_IMPORTERS = new Set(['tests/helpers/fail-fast.ts', 'tests/helpers/harness-waits.ts']);

const FAIL_FAST_HARNESS_EXPORTS = new Set(['waitForHarnessIdleGeneration', 'waitForHarnessComposerValue']);

const DIRECT_TRANSPORT_MODULE =
  /src\/model\/providers\/(?:ai-sdk-streamed-model|codex-responses-model|openai-responses-model|anthropic-streamed-model|google-streamed-model)(?:\.[cm]?[jt]s)?$/;

function walkTs(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

export function checkTestHygiene(repo, addRule) {
  const harnessWaits = addRule('harness-waits-import');
  const asyncDistCopy = addRule('no-async-dist-copy');
  const contractRegistry = addRule('provider-contract-registry');

  const testFiles = [...walkTs(path.join(repo, 'tests')), ...walkTs(path.join(repo, 'scripts/provider-black-box'))];

  for (const full of testFiles) {
    const rel = path.relative(repo, full).split(path.sep).join('/');
    const text = fs.readFileSync(full, 'utf8');
    const needsParse =
      text.includes('harness-input-idle') ||
      text.includes('.cp(') ||
      rel === 'scripts/provider-black-box/provider-contract.test.ts';
    if (!needsParse) continue;

    const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;

        // 1. harness-waits-import
        if (
          !ALLOWED_RAW_HARNESS_IMPORTERS.has(rel) &&
          rel.startsWith('tests/') &&
          spec.includes('harness-input-idle') &&
          node.importClause?.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings)
        ) {
          for (const el of node.importClause.namedBindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (FAIL_FAST_HARNESS_EXPORTS.has(imported)) {
              harnessWaits(
                `${rel}:${lineOf(
                  sf,
                  el,
                )}: imports '${imported}' from '${spec}'; import from tests/helpers/harness-waits.ts instead`,
              );
            }
          }
        }

        // 3. provider-contract-registry
        if (rel === 'scripts/provider-black-box/provider-contract.test.ts' && DIRECT_TRANSPORT_MODULE.test(spec)) {
          contractRegistry(
            `${rel}:${lineOf(
              sf,
              node,
            )}: imports transport module '${spec}' directly; obtain models through src/model/providers/registry.ts`,
          );
        }
      }

      // 2. no-async-dist-copy
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'cp'
      ) {
        const recv = node.expression.expression.getText(sf);
        if (recv === 'fs.promises' || recv === 'promises' || recv === 'fsPromises') {
          asyncDistCopy(
            `${rel}:${lineOf(
              sf,
              node,
            )}: calls ${recv}.cp(); use copyBuiltCli() from tests/helpers/copy-built-cli.ts (or fs.cpSync)`,
          );
        }
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}
