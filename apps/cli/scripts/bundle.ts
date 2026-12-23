/**
 * Builds the installable CLI into apps/cli/dist (`pnpm build:cli`):
 * - devsync.mjs: the CLI, daemon and MCP server in one file (Node 24, ESM)
 * - hook.mjs: the hook entry point, Node built-ins only, so each hook starts fast
 * - web/: the dashboard export, when it has been built
 * - package.json: the two dependencies that can't be bundled (the native SQLite module, and TypeScript, whose compiler
 *   API the conflict engine uses), for `npm install` where it is deployed
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const cli = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(cli, '..', '..');
const dist = process.env['DEVSYNC_BUNDLE_OUT'] ?? join(cli, 'dist');
const EXTERNAL = ['better-sqlite3', 'typescript'];

const versionOf = (pkg: string, from: string): string => {
  const req = createRequire(join(root, from, 'package.json'));
  return (JSON.parse(readFileSync(req.resolve(`${pkg}/package.json`), 'utf8')) as { version: string }).version;
};

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const common = {
  bundle: true, platform: 'node', format: 'esm', target: 'node24', sourcemap: false, legalComments: 'none', logLevel: 'warning',
  // CommonJS dependencies inside an ES module bundle still call require().
  banner: { js: "import { createRequire as __devsyncRequire } from 'node:module'; const require = __devsyncRequire(import.meta.url);" },
} as const;

await build({ ...common, entryPoints: [join(cli, 'src', 'bin.ts')], outfile: join(dist, 'devsync.mjs'), external: EXTERNAL });
await build({ ...common, entryPoints: [join(cli, 'src', 'hook.ts')], outfile: join(dist, 'hook.mjs'), external: [] });

const web = join(root, 'apps', 'web', 'out');
if (existsSync(join(web, 'index.html'))) cpSync(web, join(dist, 'web'), { recursive: true });
else process.stderr.write('note: apps/web/out not built (pnpm build:web); the bundle has no dashboard pages\n');

const own = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8')) as { version: string };
writeFileSync(join(dist, 'package.json'), `${JSON.stringify({
  name: 'devsync',
  version: own.version,
  private: true,
  type: 'module',
  bin: { devsync: './devsync.mjs' },
  engines: { node: '>=24' },
  dependencies: { 'better-sqlite3': versionOf('better-sqlite3', 'packages/db-local'), typescript: versionOf('typescript', 'packages/conflict-engine') },
}, null, 2)}\n`);
process.stdout.write(`built ${dist}\n`);
