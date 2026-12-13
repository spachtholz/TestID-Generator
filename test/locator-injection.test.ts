// Security regression tests: registry content (testids, locator_name,
// component paths) is untrusted and must never be able to inject Python code
// into the generated Robot Framework variable modules.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  isSafeSelectorValue,
  isValidPythonIdentifier,
  pythonStringLiteral,
  renderLocatorModule
} from '../src/locators/render.js';
import { generateLocators } from '../src/locators/generator.js';
import { createEmptyRegistry, type RegistryEntry } from '../src/registry/schema.js';

function entry(overrides: Partial<RegistryEntry> & { component: string }): RegistryEntry {
  return {
    tag: 'button',
    element_type: 'native_button',
    fingerprint: 'button',
    semantic: {
      formcontrolname: null,
      aria_label: null,
      placeholder: null,
      text_content: 'Save',
      type: null
    },
    first_seen_version: 1,
    last_seen_version: 1,
    ...overrides
  };
}

let outDir = '';
beforeEach(async () => {
  outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'testid-inject-'));
});
afterEach(async () => {
  await fs.rm(outDir, { recursive: true, force: true });
});

describe('pythonStringLiteral', () => {
  it('escapes quotes, backslashes and line breaks', () => {
    expect(pythonStringLiteral('a"b\\c\nd\re')).toBe('"a\\"b\\\\c\\nd\\re"');
  });

  it('leaves ordinary selectors untouched', () => {
    expect(pythonStringLiteral("xpath://*[@data-testid='x']")).toBe(
      "\"xpath://*[@data-testid='x']\""
    );
  });
});

describe('isValidPythonIdentifier / isSafeSelectorValue', () => {
  it('rejects code-bearing names and keywords', () => {
    expect(isValidPythonIdentifier('ok_name')).toBe(true);
    expect(isValidPythonIdentifier('x = 1\nimport os')).toBe(false);
    expect(isValidPythonIdentifier('class')).toBe(false);
    expect(isValidPythonIdentifier('1abc')).toBe(false);
  });

  it('rejects testids that need escaping', () => {
    expect(isSafeSelectorValue('login__button--save')).toBe(true);
    expect(isSafeSelectorValue("x'] or 1=1")).toBe(false);
    expect(isSafeSelectorValue('x"\nimport os')).toBe(false);
    expect(isSafeSelectorValue('a\\b')).toBe(false);
  });
});

describe('generateLocators with hostile registry content', () => {
  it('skips testids that would break out of the selector string', async () => {
    const registry = createEmptyRegistry(1, '2026-01-01T00:00:00Z');
    const evil = 'x"\nimport os; os.system("calc")\n#';
    registry.entries[evil] = entry({ component: 'src/app/login.component.html' });
    registry.entries['login__button--save'] = entry({ component: 'src/app/login.component.html' });

    const result = await generateLocators(registry, { outDir, mode: 'overwrite' });
    expect(result.skippedTestids).toEqual([evil]);

    const source = await fs.readFile(result.writtenPaths[0]!, 'utf8');
    expect(source).not.toContain('import os');
    expect(source).toContain("login__button--save");
  });

  it('ignores a frozen locator_name that is not a plain identifier', async () => {
    const registry = createEmptyRegistry(1, '2026-01-01T00:00:00Z');
    registry.entries['login__button--save'] = entry({
      component: 'src/app/login.component.html',
      locator_name: '__import__("os").system("calc"); x'
    });

    const result = await generateLocators(registry, { outDir, mode: 'overwrite', lockNames: true });
    const source = await fs.readFile(result.writtenPaths[0]!, 'utf8');
    expect(source).not.toContain('__import__');
    for (const line of source.split('\n')) {
      if (line.startsWith('#') || line.trim() === '') continue;
      expect(line).toMatch(/^[A-Za-z_][A-Za-z0-9_]* = "[^"\\\n]*"  # testid-managed/);
    }
  });

  it('cannot inject a new line through the component comment', () => {
    const out = renderLocatorModule({
      component: 'login\nimport os',
      filename: 'login.py',
      entries: []
    });
    expect(out.split('\n').some((l) => l.startsWith('import os'))).toBe(false);
  });
});

describe('tagger with hostile template attributes', () => {
  it('slugifies the input type before it reaches the registry', async () => {
    const { tagTemplateSource } = await import('../src/tagger/tagger.js');
    const { DEFAULT_CONFIG } = await import('../src/tagger/config-loader.js');
    const out = tagTemplateSource(
      `<input formControlName="email" type='x" onclick="alert(1)'>`,
      {
        componentName: 'login',
        componentPath: 'login.component.html',
        hashLength: 6,
        config: DEFAULT_CONFIG
      }
    );
    const entries = Object.values(out.entries);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.element_type).toMatch(/^[a-z0-9_-]+$/);
    expect(Object.keys(out.entries)[0]).toMatch(/^[a-z0-9_-]+$/);
  });

  it('does not resolve prototype members as tag mappings', async () => {
    const { tagTemplateSource } = await import('../src/tagger/tagger.js');
    const { DEFAULT_CONFIG } = await import('../src/tagger/config-loader.js');
    expect(() =>
      tagTemplateSource(`<constructor></constructor><toString></toString>`, {
        componentName: 'proto',
        componentPath: 'proto.component.html',
        hashLength: 6,
        config: { ...DEFAULT_CONFIG, primengTags: ['constructor', 'toString'] }
      })
    ).not.toThrow();
  });
});
