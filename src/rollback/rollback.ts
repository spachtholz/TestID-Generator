// Undo the last tagger run by replaying the newest backup.v{N}/manifest.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { BackupManifest } from './backup.js';

const VERSIONED_BACKUP_PATTERN = /^backup\.v(\d+)$/;
const VERSIONED_REGISTRY_PATTERN = /^testids\.v(\d+)\.json$/;

export interface RollbackOptions {
  registryDir: string;
  /**
   * Project root. Files are only restored to paths inside this directory;
   * manifest entries pointing elsewhere are reported as failed.
   * Default: process.cwd().
   */
  cwd?: string;
  /** dry run: plan but don't touch disk */
  dryRun?: boolean;
}

export interface RollbackResult {
  /** The version that was rolled back. `null` when no backup existed. */
  rolledBackVersion: number | null;
  /** The version now recorded in `testids.latest.json`, or `null` if deleted. */
  restoredToVersion: number | null;
  /** Absolute paths of every template restored to its original location. */
  restoredFiles: string[];
  /** Paths that were planned to restore but failed (source missing / permission). */
  failedFiles: string[];
  dryRun: boolean;
}

export async function rollbackLatestRun(
  options: RollbackOptions
): Promise<RollbackResult> {
  const dryRun = options.dryRun ?? false;
  const backup = await findLatestBackup(options.registryDir);
  if (!backup) {
    return emptyResult(dryRun);
  }

  // The backup must belong to the newest registry version. Otherwise the
  // latest run left no backup (writeBackups off, --output-dir, or written by
  // an older tool version) and replaying an older backup would undo the
  // wrong run and leave the registry inconsistent.
  const latestVersion = await readLatestVersion(options.registryDir);
  if (latestVersion !== backup.version) {
    throw new Error(
      `Newest backup is backup.v${backup.version}, but testids.latest.json is at ` +
        `${latestVersion === null ? 'no version' : `v${latestVersion}`}. The last tagger run ` +
        `wrote no backup, so it cannot be rolled back automatically.`
    );
  }

  const manifest = await readManifest(backup.manifestPath);
  const restoredFiles: string[] = [];
  const failedFiles: string[] = [];
  // The manifest lives in the (often committed) registry folder, so its
  // paths are untrusted: every restore source must stay inside the backup
  // folder and every restore target inside the project root. Without this a
  // crafted manifest could read or overwrite arbitrary files on disk.
  const allowedRoot = path.resolve(options.cwd ?? process.cwd());
  const backupRoot = path.resolve(backup.dir);

  for (const entry of manifest.entries) {
    const source = path.resolve(backupRoot, entry.backup);
    const nativeOriginal = path.resolve(allowedRoot, path.normalize(entry.original));
    if (
      !isStrictlyInside(backupRoot, source) ||
      !isStrictlyInside(allowedRoot, nativeOriginal) ||
      !(await isRegularFile(source))
    ) {
      failedFiles.push(nativeOriginal);
      continue;
    }
    try {
      if (!dryRun) {
        await fs.mkdir(path.dirname(nativeOriginal), { recursive: true });
        await fs.copyFile(source, nativeOriginal);
      }
      restoredFiles.push(nativeOriginal);
    } catch {
      failedFiles.push(nativeOriginal);
    }
  }

  if (!dryRun) {
    await removeRegistryVersion(options.registryDir, backup.version);
    await updateLatestPointer(options.registryDir, backup.version);
    await fs.rm(backup.dir, { recursive: true, force: true });
  }

  return {
    rolledBackVersion: backup.version,
    restoredToVersion: await previousVersion(options.registryDir, backup.version, dryRun),
    restoredFiles,
    failedFiles,
    dryRun
  };
}

interface BackupLocation {
  version: number;
  dir: string;
  manifestPath: string;
}

async function findLatestBackup(registryDir: string): Promise<BackupLocation | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(registryDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  let newest: BackupLocation | null = null;
  for (const name of entries) {
    const match = VERSIONED_BACKUP_PATTERN.exec(name);
    if (!match?.[1]) continue;
    const version = Number.parseInt(match[1], 10);
    if (!Number.isFinite(version)) continue;
    const dir = path.join(registryDir, name);
    const manifestPath = path.join(dir, 'manifest.json');
    try {
      await fs.access(manifestPath);
    } catch {
      continue; // malformed backup folder without manifest
    }
    if (!newest || version > newest.version) {
      newest = { version, dir, manifestPath };
    }
  }
  return newest;
}

async function readLatestVersion(registryDir: string): Promise<number | null> {
  try {
    const raw = await fs.readFile(path.join(registryDir, 'testids.latest.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'number' && Number.isInteger(parsed.version)
      ? parsed.version
      : null;
  } catch {
    return null;
  }
}

async function readManifest(manifestPath: string): Promise<BackupManifest> {
  const raw = await fs.readFile(manifestPath, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!isManifest(parsed)) {
    throw new Error(`Invalid backup manifest: ${manifestPath}`);
  }
  return parsed;
}

function isManifest(value: unknown): value is BackupManifest {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  if (!Array.isArray(m.entries)) return false;
  return m.entries.every(
    (e) =>
      !!e &&
      typeof e === 'object' &&
      typeof (e as Record<string, unknown>).original === 'string' &&
      typeof (e as Record<string, unknown>).backup === 'string' &&
      ((e as Record<string, unknown>).original as string).length > 0 &&
      ((e as Record<string, unknown>).backup as string).length > 0 &&
      !((e as Record<string, unknown>).original as string).includes('\0') &&
      !((e as Record<string, unknown>).backup as string).includes('\0')
  );
}

/** True when `target` is a descendant of `root` (not `root` itself). */
function isStrictlyInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Refuse symlinks and directories as restore sources. */
async function isRegularFile(p: string): Promise<boolean> {
  try {
    const st = await fs.lstat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

async function removeRegistryVersion(registryDir: string, version: number): Promise<void> {
  const target = path.join(registryDir, `testids.v${version}.json`);
  try {
    await fs.unlink(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

async function updateLatestPointer(registryDir: string, removedVersion: number): Promise<void> {
  const previous = await previousVersion(registryDir, removedVersion, false);
  const latestPath = path.join(registryDir, 'testids.latest.json');
  if (previous === null) {
    try {
      await fs.unlink(latestPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return;
  }
  const previousPath = path.join(registryDir, `testids.v${previous}.json`);
  await fs.copyFile(previousPath, latestPath);
}

async function previousVersion(
  registryDir: string,
  removedVersion: number,
  dryRun: boolean
): Promise<number | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(registryDir);
  } catch {
    return null;
  }
  let best: number | null = null;
  for (const name of entries) {
    const match = VERSIONED_REGISTRY_PATTERN.exec(name);
    if (!match?.[1]) continue;
    const version = Number.parseInt(match[1], 10);
    if (!Number.isFinite(version)) continue;
    // During a real rollback the current version's file is deleted before we
    // look - but in dry-run mode it still exists, so exclude it explicitly.
    if (dryRun && version === removedVersion) continue;
    if (version < removedVersion && (best === null || version > best)) {
      best = version;
    }
  }
  return best;
}

function emptyResult(dryRun: boolean): RollbackResult {
  return {
    rolledBackVersion: null,
    restoredToVersion: null,
    restoredFiles: [],
    failedFiles: [],
    dryRun
  };
}
