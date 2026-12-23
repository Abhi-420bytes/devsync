/**
 * Facts DevSync can verify from the repository itself (§11.1 TRUSTED): what dependency manifests at a commit say.
 * Parsing is pure; the daemon's verifier reads the manifests from git and attaches the commit and file hash.
 */

export interface ManifestFact {
  /** Stable key: one current fact per subject. */
  subjectKey: string;
  /** e.g. "Database", "Web framework". */
  kind: string;
  title: string;
  body: string;
  path: string;
}

export const MANIFEST_NAMES = new Set(['package.json', 'requirements.txt', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'Gemfile', 'composer.json', 'pom.xml', 'tsconfig.json']);

/** What a dependency means for the project. Only dependencies listed here become facts, to keep the set small and useful. */
const KNOWN: Readonly<Record<string, Readonly<Record<string, [string, string]>>>> = {
  npm: {
    pg: ['Database', 'PostgreSQL'], postgres: ['Database', 'PostgreSQL'], '@neondatabase/serverless': ['Database', 'PostgreSQL'], mysql2: ['Database', 'MySQL'], mysql: ['Database', 'MySQL'],
    'better-sqlite3': ['Database', 'SQLite'], sqlite3: ['Database', 'SQLite'], mongodb: ['Database', 'MongoDB'], mongoose: ['Database', 'MongoDB'],
    redis: ['Cache', 'Redis'], ioredis: ['Cache', 'Redis'], prisma: ['ORM', 'Prisma'], '@prisma/client': ['ORM', 'Prisma'], 'drizzle-orm': ['ORM', 'Drizzle'],
    typeorm: ['ORM', 'TypeORM'], sequelize: ['ORM', 'Sequelize'], knex: ['Query builder', 'Knex'],
    express: ['Web framework', 'Express'], fastify: ['Web framework', 'Fastify'], koa: ['Web framework', 'Koa'], hono: ['Web framework', 'Hono'], '@nestjs/core': ['Web framework', 'NestJS'],
    next: ['Frontend framework', 'Next.js'], react: ['UI library', 'React'], vue: ['UI library', 'Vue'], svelte: ['UI library', 'Svelte'], '@angular/core': ['UI library', 'Angular'],
    vitest: ['Test runner', 'Vitest'], jest: ['Test runner', 'Jest'], mocha: ['Test runner', 'Mocha'], '@playwright/test': ['E2E tests', 'Playwright'], cypress: ['E2E tests', 'Cypress'],
    typescript: ['Language', 'TypeScript'], zod: ['Validation', 'Zod'], jsonwebtoken: ['Auth tokens', 'JWT (jsonwebtoken)'], jose: ['Auth tokens', 'JOSE/JWT (jose)'],
    graphql: ['API style', 'GraphQL'], '@trpc/server': ['API style', 'tRPC'], tailwindcss: ['Styling', 'Tailwind CSS'],
  },
  pypi: {
    django: ['Web framework', 'Django'], flask: ['Web framework', 'Flask'], fastapi: ['Web framework', 'FastAPI'], sqlalchemy: ['ORM', 'SQLAlchemy'],
    'psycopg2': ['Database', 'PostgreSQL'], 'psycopg2-binary': ['Database', 'PostgreSQL'], psycopg: ['Database', 'PostgreSQL'], asyncpg: ['Database', 'PostgreSQL'],
    pymysql: ['Database', 'MySQL'], pymongo: ['Database', 'MongoDB'], redis: ['Cache', 'Redis'], pytest: ['Test runner', 'pytest'], pydantic: ['Validation', 'Pydantic'],
  },
  go: {
    'github.com/gin-gonic/gin': ['Web framework', 'Gin'], 'github.com/labstack/echo/v4': ['Web framework', 'Echo'], 'github.com/gofiber/fiber/v2': ['Web framework', 'Fiber'],
    'gorm.io/gorm': ['ORM', 'GORM'], 'github.com/jackc/pgx/v5': ['Database', 'PostgreSQL'], 'github.com/lib/pq': ['Database', 'PostgreSQL'],
    'github.com/go-sql-driver/mysql': ['Database', 'MySQL'], 'go.mongodb.org/mongo-driver': ['Database', 'MongoDB'], 'github.com/redis/go-redis/v9': ['Cache', 'Redis'],
  },
  cargo: {
    tokio: ['Async runtime', 'Tokio'], axum: ['Web framework', 'Axum'], 'actix-web': ['Web framework', 'Actix Web'], rocket: ['Web framework', 'Rocket'],
    diesel: ['ORM', 'Diesel'], sqlx: ['Database access', 'SQLx'], 'tokio-postgres': ['Database', 'PostgreSQL'], redis: ['Cache', 'Redis'], serde: ['Serialization', 'Serde'],
  },
};

// eslint-disable-next-line no-control-regex -- removing control characters from manifest text
const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F`]/g, '').slice(0, 80);

function depFact(eco: string, name: string, version: string | null, path: string, section: string): ManifestFact | null {
  const known = KNOWN[eco]?.[name];
  if (!known) return null;
  const [kind, tech] = known;
  const v = version ? ` ${clean(version)}` : '';
  return {
    subjectKey: `dep:${eco}:${name}@${path}`,
    kind,
    title: `${kind}: ${tech}`,
    body: `${path} lists ${section} \`${clean(name)}\`${v}.`,
    path,
  };
}

function parsePackageJson(text: string, path: string): ManifestFact[] {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  if (j === null || typeof j !== 'object') return [];
  const o = j as Record<string, unknown>;
  const out: ManifestFact[] = [];
  for (const [section, label] of [['dependencies', 'dependency'], ['devDependencies', 'dev dependency'], ['peerDependencies', 'peer dependency']] as const) {
    const deps = o[section];
    if (deps === null || typeof deps !== 'object') continue;
    for (const [name, ver] of Object.entries(deps as Record<string, unknown>)) {
      const f = depFact('npm', name, typeof ver === 'string' ? ver : null, path, label);
      if (f && !out.some((x) => x.subjectKey === f.subjectKey)) out.push(f);
    }
  }
  if (typeof o['packageManager'] === 'string') {
    out.push({ subjectKey: `pm@${path}`, kind: 'Package manager', title: `Package manager: ${clean(o['packageManager'])}`, body: `${path} sets packageManager.`, path });
  }
  const engines = o['engines'];
  if (engines && typeof engines === 'object' && typeof (engines as Record<string, unknown>)['node'] === 'string') {
    const node = (engines as Record<string, string>)['node'] ?? '';
    out.push({ subjectKey: `engine:node@${path}`, kind: 'Runtime', title: `Runtime: Node.js ${clean(node)}`, body: `${path} requires node ${clean(node)}.`, path });
  }
  return out;
}

function parseRequirements(text: string, path: string): ManifestFact[] {
  const out: ManifestFact[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Za-z0-9_.-]+)(\[[^\]]*\])?\s*([<>=!~]=?\s*[^\s;#]+)?/.exec(line);
    if (!m?.[1] || line.trim().startsWith('#') || line.trim().startsWith('-')) continue;
    const f = depFact('pypi', m[1].toLowerCase(), m[3] ?? null, path, 'requirement');
    if (f) out.push(f);
  }
  return out;
}

function parsePyproject(text: string, path: string): ManifestFact[] {
  const out: ManifestFact[] = [];
  // PEP 621 dependencies = ["fastapi>=0.110", ...] and Poetry [tool.poetry.dependencies] name = "...".
  for (const m of text.matchAll(/["']([A-Za-z0-9_.-]+)(\[[^\]]*\])?\s*([<>=!~]=?[^"';]*)?["']/g)) {
    const f = depFact('pypi', (m[1] ?? '').toLowerCase(), m[3]?.trim() || null, path, 'dependency');
    if (f && !out.some((x) => x.subjectKey === f.subjectKey)) out.push(f);
  }
  for (const m of text.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=\s*["{]/gm)) {
    const f = depFact('pypi', (m[1] ?? '').toLowerCase(), null, path, 'dependency');
    if (f && !out.some((x) => x.subjectKey === f.subjectKey)) out.push(f);
  }
  return out;
}

function parseGoMod(text: string, path: string): ManifestFact[] {
  const out: ManifestFact[] = [];
  const goVer = /^go\s+(\S+)/m.exec(text)?.[1];
  if (goVer) out.push({ subjectKey: `lang:go@${path}`, kind: 'Language', title: `Language: Go ${clean(goVer)}`, body: `${path} declares go ${clean(goVer)}.`, path });
  for (const m of text.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]+\/[^\s]+)\s+(v[^\s]+)/gm)) {
    const f = depFact('go', m[1] ?? '', m[2] ?? null, path, 'module');
    if (f) out.push(f);
  }
  return out;
}

function parseCargo(text: string, path: string): ManifestFact[] {
  const out: ManifestFact[] = [];
  let inDeps = false;
  for (const line of text.split('\n')) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) {
      inDeps = /(^|\.)(dev-)?dependencies$/.test(header[1] ?? '');
      continue;
    }
    if (!inDeps) continue;
    const m = /^\s*([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")?/.exec(line);
    const f = m?.[1] ? depFact('cargo', m[1], m[2] ?? m[3] ?? null, path, 'crate') : null;
    if (f) out.push(f);
  }
  return out;
}

/** Facts from one manifest file. Unknown or malformed manifests give no facts, never an error. */
export function factsFromManifest(path: string, text: string): ManifestFact[] {
  const base = path.split('/').pop() ?? path;
  switch (base) {
    case 'package.json':
      return parsePackageJson(text, path);
    case 'requirements.txt':
      return parseRequirements(text, path);
    case 'pyproject.toml':
      return parsePyproject(text, path);
    case 'go.mod':
      return parseGoMod(text, path);
    case 'Cargo.toml':
      return parseCargo(text, path);
    case 'tsconfig.json':
      return [{ subjectKey: `lang:typescript@${path}`, kind: 'Language', title: 'Language: TypeScript', body: `${path} configures the TypeScript compiler.`, path }];
    default:
      return [];
  }
}

/** Which committed files to read: manifests at most three folders deep, outside vendored and build folders. */
export function isManifestPath(path: string): boolean {
  const parts = path.split('/');
  if (parts.length > 4) return false;
  if (parts.some((p) => p === 'node_modules' || p === 'vendor' || p === 'dist' || p === 'build' || p === 'target' || p.startsWith('.'))) return false;
  return MANIFEST_NAMES.has(parts[parts.length - 1] ?? '');
}
