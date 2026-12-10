# testspec

CLI and local viewer for testspec YAML files: one file per ticket with its scenarios, runs and
findings, plus feature files with requirements. Every write is checked against the schema first, so an
invalid file never lands on disk.

The specs live in the project that uses the tool (default `testspecs/`), not here.

## Install

```bash
yarn add -D git+https://github.com/MobyNL/testspec.git
```

Needs Node 22 or newer. The install builds `dist/` with `tsc`.

## Use

Run from the root of the project that holds the specs, through your package manager (`yarn testspec ...`,
`npx testspec ...`).

```bash
testspec new <ticket> --title "<title>"
testspec new features/<feature> --code <CODE> --title "<title>"
testspec check [<ticket|file> ...] [--inventory <file>] [--unannotated]
testspec get <ticket> [<path>]
testspec add <ticket> <path> <value|->
testspec set <ticket> <path> <value|->
testspec questions <ticket>
testspec answer <ticket> <n> <answer|->
testspec reopen <ticket> <n>
testspec archive <ticket>
testspec retire features/<feature>
testspec inventory [--out <file>] [--config <playwright config>]
testspec ui [--port 4400] [--results <playwright json report>] [--inventory <file>]
```

`<path>` is dot-separated; list items are picked by id (`scenarios.S3.status`). `<value>` is YAML;
`-` reads it from stdin.

## Environment

| Variable                 | Default                     | Meaning                                   |
| ------------------------ | --------------------------- | ----------------------------------------- |
| `TESTSPEC_DIR`           | `testspecs`                 | Folder with the spec files                |
| `TESTSPEC_INVENTORY`     | none                        | Test inventory file for annotation checks |
| `TESTSPEC_RESULTS`       | `test-results/results.json` | Playwright JSON report for the viewer     |
| `TESTSPEC_OPENSPEC_ROOT` | none                        | Checkout that holds the OpenSpec specs    |
| `TESTSPEC_PENDING_DIR`   | `tests/_pending`            | Folder with tests not in the suite yet    |

## Format

[docs/STANDARD.md](docs/STANDARD.md) describes the files.

## Schemas

`schema/schema.json` (ticket files) and `schema/feature.schema.json` (feature files). New files get a
`yaml-language-server` header that points at them in `node_modules/testspec/schema/`.

## Develop

```bash
yarn install
yarn build
node dist/cli.js check
```
