// Ship vendored agent-wire and the patched sandbox runtime beside their consumers.
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

for (const name of ['@qduc/agent-wire']) {
  const destination = resolve('dist/node_modules', name);
  await mkdir(destination, { recursive: true });
  await cp(dirname(fileURLToPath(import.meta.resolve(name))), destination, { recursive: true });
  await writeFile(
    resolve(destination, 'package.json'),
    JSON.stringify({ name, type: 'module', exports: './index.js' }) + '\n',
  );
}

// Package-manager patches apply in this checkout, not in a downstream npm install.
// Keep the runtime's JS, native helpers, license, and its private dependency versions together.
async function installedPackage(name, requireFrom) {
  let directory = dirname(requireFrom.resolve(name));
  for (;;) {
    const manifest = await readFile(resolve(directory, 'package.json'), 'utf8').then(JSON.parse, (error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (manifest?.name === name) return { directory, manifest };
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot find installed package directory for ${name}`);
    directory = parent;
  }
}

const sandboxName = '@anthropic-ai/sandbox-runtime';
const sandbox = await installedPackage(sandboxName, createRequire(import.meta.url));
const sandboxDestination = resolve('dist/node_modules', sandboxName);
await cp(sandbox.directory, sandboxDestination, { recursive: true });
const sandboxRequire = createRequire(resolve(sandbox.directory, 'package.json'));
for (const name of Object.keys(sandbox.manifest.dependencies)) {
  const dependency = await installedPackage(name, sandboxRequire);
  if (Object.keys(dependency.manifest.dependencies ?? {}).length || dependency.manifest.optionalDependencies) {
    throw new Error(`Vendored sandbox dependency ${name} now has its own dependencies; update the embed step`);
  }
  await cp(dependency.directory, resolve(sandboxDestination, 'node_modules', name), { recursive: true });
}
