// Static check for setting-wiring completeness (replaces the mechanical parts of .agents/skills/setting-wiring/SKILL.md).
// Parse-only, no tsx or build needed:
//   - Every non-hidden key in SETTING_KEYS has an explicit label in SETTING_LABELS.
//   - No HIDDEN_SETTINGS key is also listed in a CATEGORY_KEYS browse tab.
//   - No key is duplicated across CATEGORY_KEYS tabs.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

function parseFile(fullPath) {
  return ts.createSourceFile(fullPath, fs.readFileSync(fullPath, 'utf8'), ts.ScriptTarget.Latest, true);
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

function findVariableInitializer(sf, name) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function unwrapExpr(node) {
  let cur = node;
  while (cur && (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isParenthesizedExpression(cur))) {
    cur = cur.expression;
  }
  return cur;
}

function extractSettingKeyRef(node, keyByValue) {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'SETTING_KEYS'
  ) {
    return expr.name.text;
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return keyByValue.get(expr.text) ?? expr.text;
  }
  return null;
}

export function checkSettingWiring(repo, addRule) {
  const report = addRule('setting-wiring');
  const schemaRel = 'src/config/settings/settings-schema.ts';
  const metadataRel = 'src/config/settings/settings-ui-metadata.ts';
  const completionRel = 'src/app/settings/settings-completion-config.ts';

  const schemaSf = parseFile(path.join(repo, schemaRel));
  const metadataSf = parseFile(path.join(repo, metadataRel));
  const completionSf = parseFile(path.join(repo, completionRel));

  // 1. Collect SETTING_KEYS: constName -> { value, line }
  const keysInit = unwrapExpr(findVariableInitializer(schemaSf, 'SETTING_KEYS'));
  if (!keysInit || !ts.isObjectLiteralExpression(keysInit)) {
    report(`${schemaRel}:1: could not locate SETTING_KEYS object literal`);
    return;
  }
  const settingKeys = new Map();
  const keyByValue = new Map();
  for (const prop of keysInit.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) ? prop.name.text : null;
    const val = unwrapExpr(prop.initializer);
    if (!name || !val || !ts.isStringLiteral(val)) continue;
    settingKeys.set(name, { value: val.text, line: lineOf(schemaSf, prop) });
    keyByValue.set(val.text, name);
  }
  if (settingKeys.size < 20) {
    report(`${schemaRel}:1: unexpectedly small SETTING_KEYS (${settingKeys.size})`);
    return;
  }

  // 2. Collect HIDDEN_SETTINGS
  const hidden = new Set();
  const hiddenInit = unwrapExpr(findVariableInitializer(completionSf, 'HIDDEN_SETTINGS'));
  if (hiddenInit && ts.isNewExpression(hiddenInit) && hiddenInit.arguments?.length) {
    const arg = unwrapExpr(hiddenInit.arguments[0]);
    if (arg && ts.isArrayLiteralExpression(arg)) {
      for (const el of arg.elements) {
        const ref = extractSettingKeyRef(el, keyByValue);
        if (ref) hidden.add(ref);
      }
    }
  }

  // 3. Collect SETTING_LABELS
  const labels = new Set();
  const labelsInit = unwrapExpr(findVariableInitializer(metadataSf, 'SETTING_LABELS'));
  if (!labelsInit || !ts.isObjectLiteralExpression(labelsInit)) {
    report(`${metadataRel}:1: could not locate SETTING_LABELS object literal`);
    return;
  }
  for (const prop of labelsInit.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (ts.isComputedPropertyName(prop.name)) {
      const ref = extractSettingKeyRef(prop.name.expression, keyByValue);
      if (ref) labels.add(ref);
    } else if (ts.isStringLiteral(prop.name)) {
      const ref = keyByValue.get(prop.name.text);
      if (ref) labels.add(ref);
    }
  }

  // 4. Every visible SETTING_KEYS entry must have a label in SETTING_LABELS
  for (const [name, { value, line }] of settingKeys) {
    if (hidden.has(name)) continue;
    if (!labels.has(name)) {
      report(`${schemaRel}:${line}: SETTING_KEYS.${name} ('${value}') has no label in ${metadataRel} SETTING_LABELS`);
    }
  }

  // 5. CATEGORY_KEYS: no duplicates across tabs, and no hidden keys in a browse tab
  const categoryInit = unwrapExpr(findVariableInitializer(completionSf, 'CATEGORY_KEYS'));
  if (categoryInit && ts.isObjectLiteralExpression(categoryInit)) {
    const seenInTabs = new Map();
    for (const prop of categoryInit.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const tab = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : '<unknown>';
      const arr = unwrapExpr(prop.initializer);
      if (!arr || !ts.isArrayLiteralExpression(arr)) continue;
      for (const el of arr.elements) {
        const ref = extractSettingKeyRef(el, keyByValue);
        if (!ref) continue;
        if (hidden.has(ref)) {
          report(
            `${completionRel}:${lineOf(
              completionSf,
              el,
            )}: SETTING_KEYS.${ref} is in both HIDDEN_SETTINGS and CATEGORY_KEYS.${tab}`,
          );
        }
        if (seenInTabs.has(ref)) {
          report(
            `${completionRel}:${lineOf(
              completionSf,
              el,
            )}: SETTING_KEYS.${ref} is listed in both CATEGORY_KEYS.${seenInTabs.get(ref)} and CATEGORY_KEYS.${tab}`,
          );
        } else {
          seenInTabs.set(ref, tab);
        }
      }
    }
  }
}
