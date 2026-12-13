# Changelog

## 0.8.0 - unreleased

Security and data-safety release. Minor bump because some runs that used to
continue silently now stop with an error.

### Behaviour changes

- `testid tag --cwd <dir>` now finds `testid.config.*` inside `<dir>`. A relative `--config` path is resolved against `--cwd` as well.
- `testid tag --output-dir` refuses templates outside `rootDir`. It used to overwrite the source file without a backup.
- `testid rollback` only undoes the newest run. If that run wrote no backup, it exits with code `2` instead of replaying an older one.
- `testid rollback` only restores files inside `--cwd`. Library callers of `rollbackLatestRun()` can pass `cwd` (default: `process.cwd()`).
- Every in-place run writes a `backup.v{N}/` folder, even when no template changed.
- `testid gen-locators` skips testids that contain quotes, backslashes or control characters and lists them on stderr.
- A `locator_name` that is not a valid Python identifier is ignored and derived again. Derived names that are Python keywords get a trailing `_`.

### Security

- Registry and template content can no longer inject Python code into generated locator files.
- A crafted backup manifest can no longer read or overwrite files outside the project.
- Tags named like `Object.prototype` members (e.g. `<constructor>`) no longer crash the tagger.
- Updated dependencies with known advisories, including `@angular/compiler` and `zod` (now v4). Removed the unused `fast-glob`.
- GitHub Actions are pinned to commit SHAs, and the publish job uses a fixed npm version.

### Internal

- New CI workflow: build and test on Node 20, 22 and 24 for every pull request and push to `main`.
- Dependabot configuration for npm and GitHub Actions.

Earlier versions: see the [releases](https://github.com/spachtholz/TestID-Generator/releases).
