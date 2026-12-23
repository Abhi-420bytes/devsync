import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface DaemonPaths {
  home: string;
  socketPath: string;
  controlDb: string;
  projectsDir: string;
  pidFile: string;
  credentials: string;
}

/** Everything lives under ~/.devsync (or $DEVSYNC_HOME). */
export function resolvePaths(home: string = process.env['DEVSYNC_HOME'] ?? join(homedir(), '.devsync')): DaemonPaths {
  const h = resolve(home);
  return {
    home: h,
    socketPath: join(h, 'daemon.sock'),
    controlDb: join(h, 'control.db'),
    projectsDir: join(h, 'projects'),
    pidFile: join(h, 'daemon.pid'),
    credentials: join(h, 'credentials.json'),
  };
}

export function projectDbPath(paths: DaemonPaths, projectId: string): string {
  return join(paths.projectsDir, projectId, 'project.db');
}
