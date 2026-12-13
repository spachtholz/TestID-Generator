import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { runTagger } from '../src/tagger/tagger.js';
import { DEFAULT_CONFIG } from '../src/tagger/config-loader.js';
import { rollbackLatestRun } from '../src/rollback/rollback.js';
import { loadLatestRegistry } from '../src/registry/loader.js';

let workDir = '';
const config = { ...DEFAULT_CONFIG, testConfigurationOnly: false, rootDir: 'src' };

beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'testid-rollback-'));
  await fs.mkdir(path.join(workDir, 'src'), { recursive: true });
});

afterEach(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

describe('rollbackLatestRun', () => {
  const templatePath = () => path.join(workDir, 'src', 'hello.component.html');
  const registryDir = () => path.join(workDir, 'test-artifacts/testids');

  it('reports nothing to undo when no backup exists', async () => {
    const result = await rollbackLatestRun({ registryDir: registryDir(), cwd: workDir });
    expect(result.rolledBackVersion).toBeNull();
    expect(result.restoredFiles).toEqual([]);
  });

  it('restores the template, deletes the new registry version and removes latest.json after the first run', async () => {
    const originalContent = `<button type="submit">Send</button>`;
    await fs.writeFile(templatePath(), originalContent);

    await runTagger(config, { cwd: workDir });
    const tagged = await fs.readFile(templatePath(), 'utf8');
    expect(tagged).toContain('data-testid=');
    expect(tagged).not.toBe(originalContent);

    const result = await rollbackLatestRun({ registryDir: registryDir(), cwd: workDir });
    expect(result.rolledBackVersion).toBe(1);
    expect(result.restoredFiles).toEqual([templatePath()]);
    expect(result.restoredToVersion).toBeNull();

    const restored = await fs.readFile(templatePath(), 'utf8');
    expect(restored).toBe(originalContent);

    // v1 registry + latest.json must be gone; the backup folder as well.
    await expect(fs.access(path.join(registryDir(), 'testids.v1.json'))).rejects.toThrow();
    await expect(fs.access(path.join(registryDir(), 'testids.latest.json'))).rejects.toThrow();
    await expect(fs.access(path.join(registryDir(), 'backup.v1'))).rejects.toThrow();
  });

  it('rewinds latest.json to v(N-1) after rolling back a second run', async () => {
    await fs.writeFile(templatePath(), `<button type="submit">Send</button>`);
    await runTagger(config, { cwd: workDir });

    // Modify the template so the second run actually produces a new version.
    await fs.writeFile(templatePath(), `<button type="submit">Send now</button>`);
    await runTagger(config, { cwd: workDir });

    const beforeRollback = await loadLatestRegistry(registryDir());
    expect(beforeRollback?.version).toBe(2);

    const result = await rollbackLatestRun({ registryDir: registryDir(), cwd: workDir });
    expect(result.rolledBackVersion).toBe(2);
    expect(result.restoredToVersion).toBe(1);

    const afterRollback = await loadLatestRegistry(registryDir());
    expect(afterRollback?.version).toBe(1);
  });

  it('leaves everything unchanged on dry-run', async () => {
    await fs.writeFile(templatePath(), `<button type="submit">Send</button>`);
    await runTagger(config, { cwd: workDir });
    const taggedContent = await fs.readFile(templatePath(), 'utf8');

    const result = await rollbackLatestRun({ registryDir: registryDir(), cwd: workDir, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.rolledBackVersion).toBe(1);
    expect(await fs.readFile(templatePath(), 'utf8')).toBe(taggedContent);
    await expect(fs.access(path.join(registryDir(), 'testids.v1.json'))).resolves.toBeUndefined();
  });

  it('refuses manifest entries that point outside the project or the backup folder', async () => {
    const backupDir = path.join(registryDir(), 'backup.v1');
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(registryDir(), 'testids.latest.json'), JSON.stringify({ version: 1 }));
    await fs.writeFile(path.join(backupDir, 'payload.txt'), 'pwned');

    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'testid-outside-'));
    const outsideTarget = path.join(outsideDir, 'victim.txt');
    const secretSource = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideTarget, 'original');
    await fs.writeFile(secretSource, 'secret');
    try {
      const manifest = {
        version: 1,
        generatedAt: new Date().toISOString(),
        cwd: workDir,
        entries: [
          // write outside the project root
          { original: outsideTarget, backup: 'payload.txt' },
          // read from outside the backup folder into the project
          { original: path.join(workDir, 'src', 'leak.txt'), backup: path.relative(backupDir, secretSource) },
          // relative traversal on the target side
          { original: '../escape.txt', backup: 'payload.txt' }
        ]
      };
      await fs.writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest));

      const result = await rollbackLatestRun({ registryDir: registryDir(), cwd: workDir });
      expect(result.restoredFiles).toEqual([]);
      expect(result.failedFiles).toHaveLength(3);
      expect(await fs.readFile(outsideTarget, 'utf8')).toBe('original');
      await expect(fs.access(path.join(workDir, 'src', 'leak.txt'))).rejects.toThrow();
      await expect(fs.access(path.join(path.dirname(workDir), 'escape.txt'))).rejects.toThrow();
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects a structurally invalid manifest', async () => {
    const backupDir = path.join(registryDir(), 'backup.v1');
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(registryDir(), 'testids.latest.json'), JSON.stringify({ version: 1 }));
    await fs.writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify({ entries: [{ original: 1 }] }));
    await expect(rollbackLatestRun({ registryDir: registryDir(), cwd: workDir })).rejects.toThrow(
      /Invalid backup manifest/
    );
  });

  it('rolls back only the newest run when that run changed no template', async () => {
    const original = `<button type="submit">Send</button>`;
    await fs.writeFile(templatePath(), original);
    await runTagger(config, { cwd: workDir });
    const tagged = await fs.readFile(templatePath(), 'utf8');
    await runTagger(config, { cwd: workDir }); // no-op run, still creates v2

    const result = await rollbackLatestRun({ registryDir: registryDir(), cwd: workDir });
    expect(result.rolledBackVersion).toBe(2);
    expect(result.restoredToVersion).toBe(1);
    expect(result.restoredFiles).toEqual([]);
    // run 1's tagging must survive, v1 must stay the latest version
    expect(await fs.readFile(templatePath(), 'utf8')).toBe(tagged);
    expect((await loadLatestRegistry(registryDir()))?.version).toBe(1);
    await expect(fs.access(path.join(registryDir(), 'testids.v2.json'))).rejects.toThrow();
  });

  it('refuses to replay an older backup when the newest run wrote none', async () => {
    await fs.writeFile(templatePath(), `<button type="submit">Send</button>`);
    await runTagger(config, { cwd: workDir });
    await fs.writeFile(templatePath(), `<button type="submit">Send now</button>`);
    await runTagger({ ...config, writeBackups: false }, { cwd: workDir });
    const before = await fs.readFile(templatePath(), 'utf8');

    await expect(rollbackLatestRun({ registryDir: registryDir(), cwd: workDir })).rejects.toThrow(
      /wrote no backup/
    );
    expect(await fs.readFile(templatePath(), 'utf8')).toBe(before);
    expect((await loadLatestRegistry(registryDir()))?.version).toBe(2);
  });

  it('skips backup writes when writeBackups is disabled', async () => {
    await fs.writeFile(templatePath(), `<button type="submit">Send</button>`);
    await runTagger({ ...config, writeBackups: false }, { cwd: workDir });

    await expect(fs.access(path.join(registryDir(), 'backup.v1'))).rejects.toThrow();
    const result = await rollbackLatestRun({ registryDir: registryDir(), cwd: workDir });
    expect(result.rolledBackVersion).toBeNull();
  });
});
