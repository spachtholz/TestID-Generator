# Exit Codes

| Tool | Code | Meaning |
|---|---|---|
| `testid tag` | `0` | Success (including no-op runs and runs that fell back to the default config). |
|  | `2` | Tagging failed, e.g. a template or I/O error. |
| `testid diff` | `0` | No changes, or only `added` / `regenerated` entries. |
|  | `1` | At least one `removed`, `renamed`, or `modified` entry. |
|  | `2` | Failed to load one of the registry files. |
| `testid gen-locators` | `0` | Locator files written. |
|  | `2` | Registry load or I/O error. |
| `testid rollback` | `0` | Rollback completed (or no backup found). |
|  | `1` | At least one file could not be restored (e.g. its path lies outside `--cwd`). |
|  | `2` | Invalid backup manifest, or the newest backup does not match `testids.latest.json` (the last run wrote no backup). |

## CI usage

Treat exit code `1` from `testid diff` as a review gate rather than a hard failure - block the merge but allow explicit sign-off once the diff has been reviewed. Exit code `2` always indicates an execution failure and should fail the pipeline.
