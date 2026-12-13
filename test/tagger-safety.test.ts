// Regression tests for tagger runs that used to damage the workspace:
// an --output-dir run that wrote back onto the source. Also pins how the CLI
// resolves its config.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { runTagger } from '../src/tagger/tagger.js';
import { DEFAULT_CONFIG } from '../src/tagger/config-loader.js';
import { main as taggerMain } from '../src/tagger/cli.js';

let workDir = '';
const config = { ...DEFAULT_CONFIG, testConfigurationOnly: false, rootDir: 'src' };
const template = `<button type="submit">Send</button>`;

beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'testid-safety-'));
  await fs.mkdir(path.join(workDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(workDir, 'libs'), { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workDir, { recursive: true, force: true });
});

describe('--output-dir', () => {
  it('refuses templates outside rootDir instead of overwriting the source', async () => {
    const source = path.join(workDir, 'libs', 'b.component.html');
    await fs.writeFile(source, template);

    await expect(
      runTagger(config, { cwd: workDir, files: ['libs/b.component.html'], outputDir: 'out' })
    ).rejects.toThrow(/outside rootDir/);
    expect(await fs.readFile(source, 'utf8')).toBe(template);
  });

  it('still mirrors templates inside rootDir into the output dir', async () => {
    const source = path.join(workDir, 'src', 'a.component.html');
    await fs.writeFile(source, template);

    await runTagger(config, { cwd: workDir, outputDir: 'out' });
    expect(await fs.readFile(source, 'utf8')).toBe(template);
    expect(await fs.readFile(path.join(workDir, 'out', 'a.component.html'), 'utf8')).toContain(
      'data-testid='
    );
  });
});

describe('tagger CLI config handling', () => {
  it('warns and falls back to the defaults when the config file is invalid', async () => {
    const source = path.join(workDir, 'src', 'a.component.html');
    await fs.writeFile(source, template);
    await fs.writeFile(
      path.join(workDir, 'testid.config.json'),
      JSON.stringify({ tagger: { attributeName: 'not valid!', testConfigurationOnly: false } })
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const code = await taggerMain([
      'node', 'testid-tagger', '--cwd', workDir, '--configuration', 'test'
    ]);
    expect(code).toBe(0);
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain('Using defaults');
    expect(await fs.readFile(source, 'utf8')).toContain('data-testid=');
  });

  it('discovers testid.config.json inside --cwd', async () => {
    const source = path.join(workDir, 'src', 'a.component.html');
    await fs.writeFile(source, template);
    await fs.writeFile(
      path.join(workDir, 'testid.config.json'),
      JSON.stringify({ tagger: { attributeName: 'data-cy', testConfigurationOnly: false } })
    );
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const code = await taggerMain(['node', 'testid-tagger', '--cwd', workDir]);
    expect(code).toBe(0);
    expect(await fs.readFile(source, 'utf8')).toContain('data-cy=');
  });
});
