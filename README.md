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

Run from the root of the project that holds the specs.

```bash
yarn testspec new <ticket> --title "<title>"
yarn testspec new features/<feature> --code <CODE> --title "<title>"
yarn testspec check [<ticket|file> ...] [--inventory <file>] [--unannotated]
yarn testspec get <ticket> [<path>]
yarn testspec add <ticket> <path> <value|->
yarn testspec set <ticket> <path> <value|->
yarn testspec questions <ticket>
yarn testspec answer <ticket> <n> <answer|->
yarn testspec reopen <ticket> <n>
yarn testspec inventory [--out <file>] [--config <playwright config>]
yarn testspec ui [--port 4400] [--results <playwright json report>] [--inventory <file>]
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

## Schemas

`schema/schema.json` (ticket files) and `schema/feature.schema.json` (feature files). New files get a
`yaml-language-server` header that points at them in `node_modules/testspec/schema/`.

## Develop

```bash
yarn install
yarn build
node dist/cli.js check
```
