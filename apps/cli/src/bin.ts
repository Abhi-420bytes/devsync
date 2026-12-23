/**
 * The installed `devsync` entry point. It checks the Node version before anything else loads: the SQLite module is
 * native and built for Node 24, and an older Node fails deep inside it with an unhelpful crash (ARCHITECTURE R5).
 */
const MIN_MAJOR = 24;
const major = Number(process.versions.node.split('.')[0]);
if (!Number.isInteger(major) || major < MIN_MAJOR) {
  // A hook must never break a Claude Code session: it exits 0 quietly, like every other hook failure.
  if (process.argv[2] === 'hook') process.exit(0);
  process.stderr.write(`devsync needs Node.js ${MIN_MAJOR} or newer; this is Node ${process.versions.node} (${process.execPath}).\n`);
  process.exit(1);
}
await import('./main.js');
