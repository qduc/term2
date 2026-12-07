// Static integrity check for repository agent instructions and skills (AGENTS.md, CONTEXT.md, .agents/skills/**/*.md).
// Enforces mechanical rules from .agents/skills/writing-docs/SKILL.md:
//   - Relative markdown links resolve to existing files.
//   - Backticked repository file paths exist on disk.
//   - No fragile approximate line-number citations (`~line NNN`) that drift silently.
import fs from 'node:fs';
import path from 'node:path';

const REPO_PATH_RE =
  /`((?:src|scripts|docs|tests|\.github|\.agents)\/[A-Za-z0-9._/-]+\.(?:ts|tsx|js|mjs|cjs|mts|cts|md|json|sh|yml))`/g;
const MARKDOWN_LINK_RE = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]+)?\)/g;
const APPROX_LINE_RE = /~line\s+\d+/i;

function walkMd(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMd(full));
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

export function checkAgentDocs(repo, addRule) {
  const report = addRule('agent-docs-integrity');
  const files = [
    path.join(repo, 'AGENTS.md'),
    path.join(repo, 'CONTEXT.md'),
    ...walkMd(path.join(repo, '.agents/skills')),
  ].filter((f) => fs.existsSync(f));

  for (const full of files) {
    const rel = path.relative(repo, full).split(path.sep).join('/');
    const lines = fs.readFileSync(full, 'utf8').split('\n');
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const lineNo = i + 1;

      // 1. Relative markdown links
      for (const match of line.matchAll(MARKDOWN_LINK_RE)) {
        const href = match[1];
        if (/^(?:https?:|mailto:|#)/.test(href)) continue;
        const resolved = path.resolve(path.dirname(full), href);
        if (!fs.existsSync(resolved)) {
          report(`${rel}:${lineNo}: broken relative link '${href}'`);
        }
      }

      // 2. Backticked repo file paths (skip globs / placeholders)
      for (const match of line.matchAll(REPO_PATH_RE)) {
        const target = match[1];
        if (target.includes('*') || target.includes('<') || target.includes('>')) continue;
        if (!fs.existsSync(path.join(repo, target))) {
          report(`${rel}:${lineNo}: backticked path '${target}' does not exist`);
        }
      }

      // 3. Approximate line-number anchors (drifting citations)
      if (rel !== '.agents/skills/writing-docs/SKILL.md' && APPROX_LINE_RE.test(line)) {
        report(
          `${rel}:${lineNo}: approximate line-number anchor ('${
            line.match(APPROX_LINE_RE)[0]
          }'); cite a symbol name instead`,
        );
      }
    }
  }
}
