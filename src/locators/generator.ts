// Robot-Framework locator generator: registry in, one .py per component out.
// TODO: ontology-aware locator mode (skip purely-structural testids)

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { Registry, RegistryEntry } from '../registry/index.js';
import { serializeRegistry } from '../registry/index.js';
import {
  buildLocatorEntry,
  camelCaseDiscriminator,
  componentSlug,
  DEFAULT_VARIABLE_FORMAT,
  filenameForComponent,
  findLocatorDiscriminator,
  isSafeSelectorValue,
  renderLocatorModule,
  renderVariableName
} from './render.js';
import { mergeLocatorModule } from './merge.js';
import { resolveComponentNames, type ComponentNamingMode } from './component-naming.js';
import type {
  CrossFileCollision,
  GenerateLocatorsOptions,
  GenerateLocatorsResult,
  LocatorEntry,
  LocatorModule,
  MigrationReport,
  MigrationReportEntry
} from './types.js';

function resolveMode(
  options: GenerateLocatorsOptions
): 'merge' | 'overwrite' | 'refuse' {
  if (options.mode) return options.mode;
  if (options.overwrite === true) return 'overwrite';
  if (options.overwrite === false) return 'refuse';
  return 'merge';
}

export async function generateLocators(
  registry: Registry,
  options: GenerateLocatorsOptions
): Promise<GenerateLocatorsResult> {
  const attributeName = options.attributeName ?? 'data-testid';
  const xpathPrefix = options.xpathPrefix ?? 'xpath:';
  const cssPrefix = options.cssPrefix ?? 'css=';
  const selectorEngine = options.selectorEngine ?? 'xpath';
  const variableFormat = options.variableFormat ?? DEFAULT_VARIABLE_FORMAT;
  const mode = resolveMode(options);
  const naming: ComponentNamingMode = options.componentNaming ?? 'basename';
  const lockNames = options.lockNames === true;
  const regenerateNames = options.regenerateNames === true;
  const includeGeneratedDate = options.includeGeneratedDate === true;
  const collisionSuffix = options.collisionSuffix ?? 'numeric';

  const componentPaths = uniqueComponentPaths(registry);
  const { labels } = resolveComponentNames(componentPaths, naming);

  let registryMutated = false;
  if (lockNames && regenerateNames) {
    if (regenerateLocatorNames(registry, variableFormat, labels)) {
      registryMutated = true;
    }
  }

  const skippedTestids: string[] = [];
  const modules = buildModules({
    skipped: skippedTestids,
    registry,
    attributeName,
    xpathPrefix,
    cssPrefix,
    selectorEngine,
    variableFormat,
    labels,
    lockNames,
    includeGeneratedDate,
    collisionSuffix
  });

  if (lockNames) {
    if (writebackResolvedLocatorNames(registry, modules)) {
      registryMutated = true;
    }
  }

  await fs.mkdir(options.outDir, { recursive: true });
  const writtenPaths: string[] = [];
  for (const mod of modules) {
    const target = path.join(options.outDir, mod.filename);
    await writeModule({ target, mod, mode, attributeName });
    writtenPaths.push(target);
  }

  if (registryMutated && options.registryPath) {
    await fs.writeFile(options.registryPath, serializeRegistry(registry), 'utf8');
  }

  const crossFileCollisions = detectCrossFileCollisions(modules);
  const result: GenerateLocatorsResult = {
    modules,
    writtenPaths,
    registryWritten: registryMutated && !!options.registryPath,
    crossFileCollisions,
    skippedTestids: skippedTestids.sort()
  };
  if (options.migrationReport) {
    result.migrationReport = await buildMigrationReport({
      registry,
      variableFormat,
      currentLabels: labels,
      modules,
      outDir: options.outDir
    });
  }
  return result;
}

/**
 * Group every emitted variable name by its (variable, component) tuple
 * across all modules. Any variable that lives in 2+ components becomes a
 * collision - Robot's `Variables` import resolves by Python name only, so
 * the second import silently overrides the first when both are present in
 * a suite. Surfacing the list lets the CLI warn (and CI break, if desired).
 */
function detectCrossFileCollisions(
  modules: readonly LocatorModule[]
): CrossFileCollision[] {
  const byName = new Map<string, Set<string>>();
  for (const mod of modules) {
    for (const entry of mod.entries) {
      const set = byName.get(entry.variable) ?? new Set<string>();
      set.add(mod.component);
      byName.set(entry.variable, set);
    }
  }
  const out: CrossFileCollision[] = [];
  for (const [variable, components] of byName) {
    if (components.size < 2) continue;
    out.push({ variable, components: [...components].sort() });
  }
  out.sort((a, b) => a.variable.localeCompare(b.variable));
  return out;
}

function regenerateLocatorNames(
  registry: Registry,
  variableFormat: string,
  labels: Map<string, string>
): boolean {
  let changed = false;
  for (const [testid, entry] of Object.entries(registry.entries)) {
    const componentLabel = labels.get(entry.component);
    const expected = renderVariableName(entry, testid, variableFormat, componentLabel);
    if (entry.locator_name !== expected) {
      entry.locator_name = expected;
      changed = true;
    }
  }
  return changed;
}

/**
 * Persists the disambiguated variable as `locator_name` so the next run sees
 * the resolved form (`save_2`) as frozen, not the bare collidable form.
 */
function writebackResolvedLocatorNames(
  registry: Registry,
  modules: readonly LocatorModule[]
): boolean {
  let changed = false;
  for (const mod of modules) {
    for (const entry of mod.entries) {
      const reg = registry.entries[entry.testid];
      if (!reg) continue;
      if (reg.locator_name !== entry.variable) {
        reg.locator_name = entry.variable;
        changed = true;
      }
    }
  }
  return changed;
}

async function writeModule(args: {
  target: string;
  mod: LocatorModule;
  mode: 'merge' | 'overwrite' | 'refuse';
  attributeName: string;
}): Promise<void> {
  const { target, mod, mode, attributeName } = args;

  if (mode === 'refuse') {
    try {
      await fs.writeFile(target, renderLocatorModule(mod), { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(
          `Refusing to overwrite existing file ${target} (pass mode: 'merge' or 'overwrite' to proceed)`
        );
      }
      throw err;
    }
    return;
  }

  if (mode === 'overwrite') {
    await fs.writeFile(target, renderLocatorModule(mod), { encoding: 'utf8', flag: 'w' });
    return;
  }

  let existing: string | null;
  try {
    existing = await fs.readFile(target, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    existing = null;
  }
  const output =
    existing === null
      ? renderLocatorModule(mod)
      : mergeLocatorModule({ existingSource: existing, freshModule: mod, attributeName });
  await fs.writeFile(target, output, { encoding: 'utf8', flag: 'w' });
}

function buildModules(args: {
  registry: Registry;
  attributeName: string;
  xpathPrefix: string;
  cssPrefix: string;
  selectorEngine: 'xpath' | 'css';
  variableFormat: string;
  labels: Map<string, string>;
  lockNames: boolean;
  includeGeneratedDate: boolean;
  collisionSuffix: 'numeric' | 'hash';
  skipped: string[];
}): LocatorModule[] {
  const {
    skipped,
    registry,
    attributeName,
    xpathPrefix,
    cssPrefix,
    selectorEngine,
    variableFormat,
    labels,
    lockNames,
    includeGeneratedDate,
    collisionSuffix
  } = args;
  const byComponent = new Map<string, LocatorEntry[]>();
  for (const [testid, entry] of Object.entries(registry.entries)) {
    // Never emit a selector for a testid that would need escaping inside
    // the quoted XPath/CSS attribute value (quotes, backslashes, control
    // characters). Such ids can only come from hand-written templates or a
    // tampered registry; skipping them keeps the generated module valid and
    // free of injected code.
    if (!isSafeSelectorValue(testid)) {
      skipped.push(testid);
      continue;
    }
    const componentLabel = labels.get(entry.component) ?? componentSlug(entry.component);
    const locator = buildLocatorEntry(testid, {
      attributeName,
      xpathPrefix,
      cssPrefix,
      selectorEngine,
      variableFormat,
      entry,
      componentLabel,
      frozenName: lockNames ? entry.locator_name : undefined
    });
    if (includeGeneratedDate && entry.last_generated_at) {
      locator.lastGeneratedDate = isoDateOnly(entry.last_generated_at);
    }
    const list = byComponent.get(componentLabel) ?? [];
    list.push(locator);
    byComponent.set(componentLabel, list);
  }

  const modules: LocatorModule[] = [];
  for (const [component, entries] of byComponent) {
    // Two registry entries may end up with the same Python variable name when
    // the variableFormat doesn't include `{hash}` or `{testid}` and two
    // elements share `{component}/{element}/{key}`. Make the names unique
    // deterministically so neither line silently overwrites the other when
    // Robot reads the module.
    disambiguateVariableNames(entries, lockNames, registry, collisionSuffix);
    entries.sort((a, b) => a.variable.localeCompare(b.variable));
    modules.push({
      component,
      filename: filenameForComponent(component),
      entries
    });
  }
  modules.sort((a, b) => a.component.localeCompare(b.component));
  return modules;
}

function isoDateOnly(timestamp: string): string {
  // Tolerate `2026-05-05T10:00:00Z` and bare `2026-05-05` alike. Anything
  // that doesn't start with a YYYY-MM-DD prefix is dropped silently - better
  // than emitting a malformed comment.
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(timestamp);
  return match ? match[1]! : '';
}

/**
 * With `lockNames` on, frozen entries claim their slots first so a new
 * colliding entry can never steal a locator name that downstream tests
 * already reference. Within each pass, ordering is by testid for cross-run
 * stability.
 */
function disambiguateVariableNames(
  entries: LocatorEntry[],
  lockNames: boolean,
  registry: Registry,
  collisionSuffix: 'numeric' | 'hash'
): void {
  if (entries.length < 2) return;

  const claimed = new Set<string>();

  if (lockNames) {
    const frozen = entries
      .filter((e) => e.frozen)
      .sort((a, b) => a.testid.localeCompare(b.testid));
    claimWithSuffixFallback(frozen, claimed, registry, collisionSuffix);
  }

  const unfrozen = (lockNames ? entries.filter((e) => !e.frozen) : entries)
    .slice()
    .sort((a, b) => a.testid.localeCompare(b.testid));
  claimWithSemanticDiscrimination(unfrozen, claimed, registry, collisionSuffix);
}

/** Frozen-vs-frozen collisions can only come from a manual edit or buggy
 * prior run; the later (by testid) entry takes a numeric suffix so neither
 * row is dropped. No semantic rewriting - the persisted name is the contract. */
function claimWithSuffixFallback(
  entries: readonly LocatorEntry[],
  claimed: Set<string>,
  registry: Registry,
  collisionSuffix: 'numeric' | 'hash'
): void {
  for (const entry of entries) {
    if (claimed.has(entry.variable)) {
      entry.variable = nextFreeSuffix(
        entry.variable,
        claimed,
        registry.entries[entry.testid]?.fingerprint,
        collisionSuffix
      );
    }
    claimed.add(entry.variable);
  }
}

function claimWithSemanticDiscrimination(
  entries: readonly LocatorEntry[],
  claimed: Set<string>,
  registry: Registry,
  collisionSuffix: 'numeric' | 'hash'
): void {
  const groups = new Map<string, LocatorEntry[]>();
  for (const e of entries) {
    let bucket = groups.get(e.variable);
    if (!bucket) {
      bucket = [];
      groups.set(e.variable, bucket);
    }
    bucket.push(e);
  }

  const groupKeys = [...groups.keys()].sort();
  for (const bare of groupKeys) {
    const members = groups.get(bare)!;

    if (members.length === 1 && !claimed.has(bare)) {
      claimed.add(bare);
      continue;
    }

    const discriminator = findLocatorDiscriminator(
      members.map((m) => ({
        testid: m.testid,
        entry: registry.entries[m.testid]!
      }))
    );
    if (discriminator) {
      const candidates = members.map((_, i) => `${bare}_${camelCaseDiscriminator(discriminator[i]!)}`);
      if (candidates.every((c) => !claimed.has(c))) {
        for (let i = 0; i < members.length; i++) {
          members[i]!.variable = candidates[i]!;
          claimed.add(candidates[i]!);
        }
        continue;
      }
    }

    for (const m of members) {
      if (claimed.has(m.variable)) {
        m.variable = nextFreeSuffix(
          m.variable,
          claimed,
          registry.entries[m.testid]?.fingerprint,
          collisionSuffix
        );
      }
      claimed.add(m.variable);
    }
  }
}

/**
 * Compute the last-resort suffix when no semantic field could split the
 * group. `numeric` walks `_2`/`_3`/… and depends on traversal order; `hash`
 * derives a 4-char fingerprint hash that is stable across runs and indep
 * of sibling shuffling. Falls back to numeric for any caller that didn't
 * carry a fingerprint (frozen names without a registry hit, mostly).
 */
function nextFreeSuffix(
  base: string,
  claimed: ReadonlySet<string>,
  fingerprint: string | undefined,
  mode: 'numeric' | 'hash'
): string {
  if (mode === 'hash' && fingerprint) {
    const hash = createHash('sha256').update(fingerprint, 'utf8').digest('hex').slice(0, 4);
    const candidate = `${base}_${hash}`;
    if (!claimed.has(candidate)) return candidate;
    // Hash collision is astronomically unlikely but fall through to numeric
    // disambiguation rather than throwing.
  }
  let n = 2;
  let candidate = `${base}_${n}`;
  while (claimed.has(candidate)) {
    n++;
    candidate = `${base}_${n}`;
  }
  return candidate;
}

function uniqueComponentPaths(registry: Registry): string[] {
  const set = new Set<string>();
  for (const entry of Object.values(registry.entries)) set.add(entry.component);
  return [...set];
}

async function buildMigrationReport(args: {
  registry: Registry;
  variableFormat: string;
  currentLabels: Map<string, string>;
  modules: LocatorModule[];
  outDir: string;
}): Promise<MigrationReport> {
  const { registry, variableFormat, currentLabels, modules, outDir } = args;

  const baselineLabels = new Map<string, string>();
  for (const componentPath of currentLabels.keys()) {
    baselineLabels.set(componentPath, componentSlug(componentPath));
  }

  const entriesByPath = groupEntriesByComponentPath(registry);
  const reportEntries: MigrationReportEntry[] = [];

  for (const [componentPath, registryEntries] of entriesByPath) {
    const oldLabel = baselineLabels.get(componentPath)!;
    const newLabel = currentLabels.get(componentPath)!;
    if (oldLabel === newLabel) continue;

    const variables: MigrationReportEntry['variables'] = [];
    for (const [testid, entry] of registryEntries) {
      const oldVar = renderVariableName(entry, testid, variableFormat, oldLabel);
      const newVar = renderVariableName(entry, testid, variableFormat, newLabel);
      if (oldVar !== newVar) variables.push({ testid, oldVariable: oldVar, newVariable: newVar });
    }

    reportEntries.push({
      componentPath,
      oldComponent: oldLabel,
      newComponent: newLabel,
      oldFilename: filenameForComponent(oldLabel),
      newFilename: filenameForComponent(newLabel),
      variables
    });
  }

  reportEntries.sort((a, b) => a.componentPath.localeCompare(b.componentPath));

  const orphanFiles = await detectOrphans(outDir, modules);
  return { entries: reportEntries, orphanFiles };
}

function groupEntriesByComponentPath(
  registry: Registry
): Map<string, [string, RegistryEntry][]> {
  const map = new Map<string, [string, RegistryEntry][]>();
  for (const [testid, entry] of Object.entries(registry.entries)) {
    const list = map.get(entry.component) ?? [];
    list.push([testid, entry]);
    map.set(entry.component, list);
  }
  return map;
}

const ORPHAN_MARKER = '# Generated by testid-gen-locators';

async function detectOrphans(outDir: string, modules: LocatorModule[]): Promise<string[]> {
  let dirEntries: string[];
  try {
    dirEntries = await fs.readdir(outDir);
  } catch {
    return [];
  }
  const expected = new Set(modules.map((m) => m.filename));
  const orphans: string[] = [];
  for (const name of dirEntries) {
    if (!name.endsWith('.py') || expected.has(name)) continue;
    const full = path.join(outDir, name);
    try {
      const head = await readFileHead(full, ORPHAN_MARKER.length + 32);
      if (head.includes(ORPHAN_MARKER)) orphans.push(full);
    } catch {
      // unreadable -> skip
    }
  }
  return orphans.sort();
}

async function readFileHead(filePath: string, bytes: number): Promise<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}
