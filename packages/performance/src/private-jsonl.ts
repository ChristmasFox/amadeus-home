import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export type PrivateJsonlPurpose = 'trace' | 'model_audit';

function failure(purpose: PrivateJsonlPurpose, reason: string): Error {
  return new Error(`performance_${purpose}_${reason}`);
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

export function createPrivateJsonlWriter<T>(path: string, purpose: PrivateJsonlPurpose): {
  write: (event: T) => void;
  close: () => void;
} {
  if (!isAbsolute(path)) throw failure(purpose, 'path_must_be_absolute');
  const requestedPath = resolve(path);
  const requestedDirectory = dirname(requestedPath);
  mkdirSync(requestedDirectory, { recursive: true, mode: 0o700 });
  const actualDirectory = realpathSync(requestedDirectory);
  if (inside(process.cwd(), actualDirectory)) throw failure(purpose, 'path_must_be_outside_working_tree');

  const directoryStat = lstatSync(actualDirectory);
  if (!directoryStat.isDirectory() || (Number(directoryStat.mode) & 0o077) !== 0
    || (typeof process.getuid === 'function' && directoryStat.uid !== process.getuid())) {
    throw failure(purpose, 'directory_permissions_invalid');
  }

  const actualPath = resolve(actualDirectory, basename(requestedPath));
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(actualPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code !== 'ENOENT') throw error;
  }
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || (Number(existing.mode) & 0o077) !== 0
    || (typeof process.getuid === 'function' && existing.uid !== process.getuid()))) {
    throw failure(purpose, 'file_permissions_invalid');
  }

  const fd = openSync(actualPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0), 0o600);
  const fileStat = fstatSync(fd);
  if (!fileStat.isFile() || (Number(fileStat.mode) & 0o077) !== 0
    || (typeof process.getuid === 'function' && fileStat.uid !== process.getuid())) {
    closeSync(fd);
    throw failure(purpose, 'file_permissions_invalid');
  }

  let closed = false;
  return {
    write: event => {
      if (closed) throw failure(purpose, 'writer_closed');
      writeSync(fd, JSON.stringify(event) + '\n');
    },
    close: () => {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}
