#!/usr/bin/env node
/**
 * testid-gen-locators CLI.
 *
 * Converts a testid registry into per-component Python modules suitable for
 * import from a Robot Framework library. Each module looks like:
 *
 *     orderListThId = "xpath://*[@data-testid='order-list__th--id']"  # testid-managed
 *
 * Usage:
 *   testid-gen-locators <registry.json> --out-dir <dir> [options]
 */

import { promises as fs } from 'node:fs';
import { Command } from 'commander';
import pc from 'picocolors';
import { loadRegistry } from '../registry/index.js';
import { generateLocators } from './generator.js';
import { renderMigrationReport } from './migration-report.js';
import type { ComponentNamingMode } from './component-naming.js';
import { VERSION } from '../version.js';
import { runIfDirect } from '../cli-common.js';
import { loadTestidConfig } from '../config/loader.js';

export async function main(argv: readonly string[] = process.argv): Promise<number> {
  const program = new Command();
  program
    .name('testid-gen-locators')
    .description(
      'Generate Python Robot-Framework locator modules from a testid registry JSON'
    )
    .version(VERSION, '-V, --version', 'print the version and exit')
    .argument('<registry>', 'Path to the registry JSON (e.g. testids.latest.json)')
    .requiredOption('--out-dir <dir>', 'Output directory for per-component .py files')
    .option('--attribute-name <name>', 'Override data-testid attribute name')
    .option(
      '--xpath-prefix <prefix>',
      "XPath prefix (default 'xpath:'). Pass '' to omit."
    )
    .option(
      '--variable-format <template>',
      'Python variable-name template. Placeholders: {component}, {element}, {key}, {tag}, {hash}, {testid}. Default: {component}_{element}_{key}'
    )
    .option(
      '--mode <mode>',
      'Write strategy: merge (default, preserves manual lines), overwrite (rewrite from scratch), refuse (fail if file exists)'
    )
    .option(
      '--lock-names',
      'Persist each emitted variable name onto its registry entry (locator_name) and reuse it on later runs. Makes Python constants stable against semantic drift.'
    )
    .option(
      '--regenerate-names',
      'With --lock-names, force-refresh all persisted names from the current --variable-format. Use once after changing the template.'
    )
    .option(
      '--component-naming <mode>',
      'Component label strategy: basename (default), basename-strict (error on collision), disambiguate (prefix path segments on collision)'
    )
    .option(
      '--migration-report',
      'Print a rename map (basename -> current naming) plus sed snippets and orphan-file list'
    )
    .option('--report-out <path>', 'Write the migration report to a file instead of stdout')
    .option(
      '--include-generated-date',
      'Append the entry\'s last_generated_at date to the # testid-managed comment'
    )
    .option(
      '--collision-suffix <mode>',
      'Last-resort suffix mode when no semantic discriminator works: numeric (default, _2/_3) or hash (4-char fingerprint hash, stable across runs)'
    )
    .option(
      '--selector-engine <engine>',
      "Selector engine: xpath (default, xpath://*[@data-testid='...']) or css (css=[data-testid='...'], faster + Browser-Library-tauglich)"
    )
    .option(
      '--css-prefix <prefix>',
      "Prefix for css selectors. Default 'css='. Pass '' for no prefix."
    )
    .option('--config <path>', 'Path to testid.config.json')
    .option(
      '--no-overwrite',
      'Deprecated alias for --mode refuse.'
    )
    .option('--quiet', 'Suppress normal stdout chatter', false)
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      [
        '',
        'Example:',
        '  $ testid-gen-locators test-artifacts/testids/testids.latest.json \\',
        '      --out-dir tests/locators --xpath-prefix xpath:',
        ''
      ].join('\n')
    )
    .parse(argv.slice());

  const [registryPath] = program.args;
  const opts = program.opts<{
    outDir: string;
    attributeName?: string;
    xpathPrefix?: string;
    variableFormat?: string;
    mode?: string;
    componentNaming?: string;
    migrationReport?: boolean;
    reportOut?: string;
    config?: string;
    overwrite: boolean;
    lockNames?: boolean;
    regenerateNames?: boolean;
    includeGeneratedDate?: boolean;
    collisionSuffix?: string;
    selectorEngine?: string;
    cssPrefix?: string;
    quiet?: boolean;
  }>();

  if (!registryPath) {
    process.stderr.write(pc.red('[testid-gen-locators] Missing <registry> argument.\n'));
    return 2;
  }

  const configResult = await loadTestidConfig(opts.config);
  const locatorsConfig = configResult.config.locators;
  const taggerConfig = configResult.config.tagger;

  let componentNaming: ComponentNamingMode = locatorsConfig.componentNaming;
  if (opts.componentNaming !== undefined) {
    if (
      opts.componentNaming !== 'basename' &&
      opts.componentNaming !== 'basename-strict' &&
      opts.componentNaming !== 'disambiguate'
    ) {
      process.stderr.write(
        pc.red(
          `[testid-gen-locators] Invalid --component-naming "${opts.componentNaming}". Valid: basename, basename-strict, disambiguate.\n`
        )
      );
      return 2;
    }
    componentNaming = opts.componentNaming;
  }

  // Resolve mode: explicit --mode > --no-overwrite (deprecated alias) >
  // config.mode > legacy config.overwrite > default 'merge'.
  let mode: 'merge' | 'overwrite' | 'refuse';
  if (opts.mode !== undefined) {
    if (opts.mode !== 'merge' && opts.mode !== 'overwrite' && opts.mode !== 'refuse') {
      process.stderr.write(
        pc.red(`[testid-gen-locators] Invalid --mode "${opts.mode}". Valid: merge, overwrite, refuse.\n`)
      );
      return 2;
    }
    mode = opts.mode;
  } else if (opts.overwrite === false) {
    // commander exposes --no-overwrite as { overwrite: false }
    process.stderr.write(
      pc.yellow('[testid-gen-locators] --no-overwrite is deprecated; use --mode refuse instead.\n')
    );
    mode = 'refuse';
  } else {
    mode = locatorsConfig.mode;
    if (locatorsConfig.overwrite !== undefined && opts.mode === undefined) {
      // Config has the legacy `overwrite` field; let the generator map it if
      // the newer `mode` wasn't also set in the config.
      // (schema.ts leaves `mode` at its default 'merge' when unset, so we
      // need an explicit check on overwrite to honour legacy configs.)
      if (locatorsConfig.overwrite === true && locatorsConfig.mode === 'merge') {
        mode = 'overwrite';
      } else if (locatorsConfig.overwrite === false && locatorsConfig.mode === 'merge') {
        mode = 'refuse';
      }
    }
  }

  let registry;
  try {
    registry = await loadRegistry(registryPath);
  } catch (err) {
    process.stderr.write(
      pc.red(`[testid-gen-locators] Failed to load registry: ${(err as Error).message}\n`)
    );
    return 2;
  }

  try {
    const lockNames = opts.lockNames ?? locatorsConfig.lockNames;
    const regenerateNames = opts.regenerateNames ?? locatorsConfig.regenerateNames;
    const includeGeneratedDate =
      opts.includeGeneratedDate ?? locatorsConfig.includeGeneratedDate;

    // Profile-Stability-Guard: lockNames depends on `last_locator_name` and
    // `generation_history` surviving across runs. Both fields are stripped
    // by the `minimal` and (history-wise) `standard` registry profiles, so
    // running with one of them while lockNames is on silently degrades the
    // stability promise - every absent-then-restored entry would re-derive
    // its variable name from scratch instead of inheriting the locked one.
    const profile = taggerConfig.registry?.profile ?? 'full';
    if (lockNames && profile !== 'full') {
      process.stderr.write(
        pc.yellow(
          `[testid-gen-locators] WARNING: lockNames is enabled but tagger.registry.profile = "${profile}".\n` +
          `  This profile drops fields (generation_history${profile === 'minimal' ? ', semantic, locator_name' : ''}) that lockNames relies on for stable\n` +
          `  Robot variable names across runs. Recommended: set tagger.registry.profile = "full" or remove\n` +
          `  the lockNames option.\n`
        )
      );
    }

    let collisionSuffix: 'numeric' | 'hash' = locatorsConfig.collisionSuffix;
    if (opts.collisionSuffix !== undefined) {
      if (opts.collisionSuffix !== 'numeric' && opts.collisionSuffix !== 'hash') {
        process.stderr.write(
          pc.red(
            `[testid-gen-locators] Invalid --collision-suffix "${opts.collisionSuffix}". Valid: numeric, hash.\n`
          )
        );
        return 2;
      }
      collisionSuffix = opts.collisionSuffix;
    }
    let selectorEngine: 'xpath' | 'css' = locatorsConfig.selectorEngine;
    if (opts.selectorEngine !== undefined) {
      if (opts.selectorEngine !== 'xpath' && opts.selectorEngine !== 'css') {
        process.stderr.write(
          pc.red(
            `[testid-gen-locators] Invalid --selector-engine "${opts.selectorEngine}". Valid: xpath, css.\n`
          )
        );
        return 2;
      }
      selectorEngine = opts.selectorEngine;
    }
    const cssPrefix = opts.cssPrefix ?? locatorsConfig.cssPrefix;
    const result = await generateLocators(registry, {
      outDir: opts.outDir,
      registryPath,
      attributeName: opts.attributeName ?? locatorsConfig.attributeName ?? taggerConfig.attributeName,
      xpathPrefix: opts.xpathPrefix ?? locatorsConfig.xpathPrefix,
      mode,
      variableFormat: opts.variableFormat ?? locatorsConfig.variableFormat,
      lockNames,
      regenerateNames,
      includeGeneratedDate,
      collisionSuffix,
      selectorEngine,
      cssPrefix,
      componentNaming,
      migrationReport: opts.migrationReport === true || opts.reportOut !== undefined
    });
    if (!opts.quiet) {
      process.stdout.write(
        pc.green(
          `[testid-gen-locators] wrote ${result.writtenPaths.length} module(s) ` +
            `covering ${Object.keys(registry.entries).length} testid(s).\n`
        )
      );
      for (const p of result.writtenPaths) {
        process.stdout.write(pc.gray(`  ${p}\n`));
      }
      if (result.registryWritten) {
        process.stdout.write(
          pc.gray(`  (updated ${registryPath} with locked locator names)\n`)
        );
      }
    }
    // Cross-file variable collisions ARE breaking when the affected modules
    // get imported into the same Robot suite (last import wins, silently).
    // Always warn - even with --quiet - but on stderr so build pipelines
    // can grep the line.
    if (result.crossFileCollisions && result.crossFileCollisions.length > 0) {
      process.stderr.write(
        pc.yellow(
          `[testid-gen-locators] WARNING: ${result.crossFileCollisions.length} variable name(s) collide across components.\n` +
          `  Robot's Variables import is name-keyed - importing two modules with the same\n` +
          `  variable in one suite silently overwrites one with the other. Recommended:\n` +
          `  set componentNaming = "disambiguate" so colliding basenames get distinguishing\n` +
          `  prefixes from their path.\n`
        )
      );
      for (const c of result.crossFileCollisions) {
        process.stderr.write(pc.yellow(`    ${c.variable}: ${c.components.join(', ')}\n`));
      }
    }
    if (result.skippedTestids && result.skippedTestids.length > 0) {
      process.stderr.write(
        pc.yellow(
          `[testid-gen-locators] WARNING: skipped ${result.skippedTestids.length} testid(s) containing ` +
            `quotes, backslashes or control characters - they cannot be used safely in a selector.\n`
        )
      );
      for (const id of result.skippedTestids) {
        process.stderr.write(pc.yellow(`    ${JSON.stringify(id)}\n`));
      }
    }
    if (result.migrationReport) {
      const text = renderMigrationReport(result.migrationReport);
      if (opts.reportOut) {
        await fs.writeFile(opts.reportOut, text, 'utf8');
        if (!opts.quiet) {
          process.stdout.write(pc.gray(`[testid-gen-locators] migration report -> ${opts.reportOut}\n`));
        }
      } else {
        process.stdout.write('\n' + text);
      }
    }
    return 0;
  } catch (err) {
    process.stderr.write(pc.red(`[testid-gen-locators] ${(err as Error).message}\n`));
    return 2;
  }
}

runIfDirect(main, import.meta.url);
