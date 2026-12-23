// Bundles the extension into one CommonJS file for the VS Code extension host. Only Node built-ins and the
// daemon's socket client go in; `vscode` is provided by the host. The build fails if SQLite would be bundled.
import { build } from 'esbuild';

const result = await build({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: 'dist/extension.cjs',
  external: ['vscode'],
  sourcemap: true,
  metafile: true,
  logLevel: 'warning',
});

const inputs = Object.keys(result.metafile.inputs);
const forbidden = inputs.filter((f) => /better-sqlite3|db-local|\.node$/.test(f));
if (forbidden.length) {
  console.error(`The extension bundle must not contain native or database modules:\n${forbidden.join('\n')}`);
  process.exit(1);
}
const bytes = result.metafile.outputs['dist/extension.cjs']?.bytes ?? 0;
console.log(`dist/extension.cjs: ${(bytes / 1024).toFixed(1)} KiB from ${inputs.length} files`);
