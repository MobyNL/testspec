# Test spec standard (v0.1, draft)

One small YAML file per ticket that answers four questions:

1. **What could go wrong?** (risks, acceptance criteria)
2. **What do we check?** (scenarios: automated and manual, kept or one-off)
3. **What came out of it?** (runs and their results)
4. **What did we find along the way?** (findings from exploratory testing)

The file is the source of truth. A viewer turns it into a readable report; nobody edits HTML. The
format is meant for anyone on the team, developer or not, and holds no project-specific fields.

Status: draft.

## Where the files live

```
testspecs/
  PROJ-101.yaml           # one file per ticket, named after the ticket key
  features/
    login.yaml           # one file per feature, see "Feature files"
```

The rules the files must follow (JSON Schema) ship with the testspec tool, a separate repository
(`github.com/MobyNL/testspec`): `schema/schema.json` for a ticket file and `schema/feature.schema.json` for a
feature file.

The files are committed. Videos, screenshots and logs are not: a file only points at them.

Put this first line in each file so editors (VS Code with the YAML extension) check it while typing:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/MobyNL/testspec/main/schema/schema.json
```

## A file at a glance

```yaml
standard: testspec/v0.1
ticket: PROJ-1234
title: What the ticket changes, in one line
summary: >- # what changes and what we test, a few sentences in plain words
  People lose the typed email when they switch the login method. We test that it stays.
status: active # draft | active | done
links:
  - { label: Ticket, url: https://… }
context: # free facts: app, area, base commit, suite
  app: web

criteria: [...] # acceptance criteria from the ticket
risks: [...] # what could go wrong
questions: [...] # open points, optionally with an answer
scenarios: [...] # what we check
runs: [...] # each time someone or something ran scenarios
findings: [...] # things found that were not a scenario result
```

Only `standard`, `ticket`, `title`, `status` and `scenarios` are required. Everything else is
added when there is something to say.

Write `summary` for someone who has not read the ticket: what was wrong or missing, what changes,
and what the tests check. It is the first thing the viewer shows.

## Scenarios

A scenario is one thing we check. Two independent choices describe it:

|                       | `keep: regression` (every release) | `keep: one-off` (once, for this ticket)     |
| --------------------- | ---------------------------------- | ------------------------------------------- |
| **`kind: automated`** | Playwright test in the suite       | Throwaway test, deleted after it passed     |
| **`kind: manual`**    | Manual check repeated each release | Manual or exploratory check for this ticket |

`status` says where it stands:

- `planned`: designed, not built yet.
- `ready`: the test exists, or the manual steps are written down.
- `dropped`: not done. `reason` says why.

```yaml
- id: S1
  title: The email stays when the login method changes
  kind: automated
  keep: regression
  status: ready
  reason: Core behavior of the ticket; stable. # why it is kept, or why dropped
  priority: P0 # P0 | P1 | P2
  technique: State transition
  criteria: [AC1]
  risks: [R1]
  requirements: [LOG-3] # feature requirements it checks, see "Feature files"
  preconditions: [An account with a password]
  steps: # what a person does, plain words
    - Open the login page and type the email
    - Switch to single sign-on and back
  expected:
    - The email field still shows the typed email
  automation: # only for automated scenarios
    file: tests/ui/login/login-method.spec.ts
    test: LOGIN-1 # text that finds the test in that file
    steps: [Seed the account in the DB] # optional technical view
    needs: [logged-out storage state]
```

`area` is deprecated: link the scenario to feature requirements with `requirements` instead, and
drop `area` once it has them. Files that still have `area` stay valid; `check` warns once per file.

`steps` are always written so a person can follow them without reading code. Code names
(fixtures, page objects, API calls) go in `automation.steps`.

`automation.test` is how the viewer finds the test: an id in the test title, or the title itself. It
is not the same as the scenario `id`: a test id may change, scenario ids never do.

## Runs and results

A run is one moment someone or something ran scenarios. Results are kept per run, so the history
stays visible: the same scenario can pass on test and fail on acc.

```yaml
runs:
  - id: run-2026-10-30-acc
    date: 2026-10-30
    kind: manual # automated | manual | exploratory
    env: acc
    build: web 4.12.0 # what was tested: commit, branch, release
    by: Ana
    results:
      - scenario: S9
        outcome: pass # pass | fail | partial | skip | blocked
        note: Checked the export in Excel
        evidence: [https://…/screenshot.png]
```

(Illustrative example, not real data.)

`partial` means only part of the check was done, or it was done in a weaker way than the steps say.
It does not count as a pass; the `note` says what was left out.

`skip` means it did not run this time. It never replaces an older real outcome: the viewer keeps
counting the last pass, fail, partial or blocked result and says the last run skipped it. A scenario
with only skips counts as never run. The same holds for a test skipped in a Playwright report.

Always fill `build`. Without it nobody can tell later what a result applies to.

`evidence` holds paths from the repo root or URLs. They may point at files outside git, like
Playwright videos.

## Findings

A finding is something noticed that is not simply a scenario result: a bug found while exploring, a
UX nit, an open question for product.

```yaml
findings:
  - id: F1
    run: run-2026-10-30-acc # optional: the run it came from
    scenario: S9 # optional: the scenario it came from
    area: Login page
    severity: bug # bug | ux | visual | question
    summary: Focus jumps to the top after a login method change
    steps: [...]
    expected: Focus stays in the email field
    actual: Focus moves to the method select
    evidence: [...]
    ticket: PROJ-150 # once filed
    status: filed # open | accepted | filed | fixed
```

`status` says where a finding stands: `open` (still to decide), `accepted` (known, left as is),
`filed` (a ticket exists) or `fixed`. Left empty it is `open`, or `filed` when `ticket` is set. A bug
that is `accepted` or `fixed` no longer counts as unfiled.

## Questions

A question is a string, or `{text, answer}` once it is answered. Only questions without an answer
are open. Write a decision as the `answer` of the question it settles; a string that starts with
"Decided" is also read as a decision.

## Ids and links

- Ids are unique within their list in the file: `AC1`, `R1`, `S1`, `F1`, `run-<date>[-<env>]`.
- Never renumber an id once something points at it. Add new ones at the end.
- Links are written in one direction only: a scenario lists its `criteria` and `risks`, a risk lists
  its `criteria`, a result names its `scenario`, a finding names its `run`. The viewer works out the
  reverse ("which scenarios cover AC2?", "AC3 has no scenario").

## Checks

A file is valid when:

1. it follows the tool's `schema.json`, and
2. every id it points at exists in the same file, and every `automation.file` exists and contains
   `automation.test`.

```bash
testspec check              # every file in testspecs/
testspec check PROJ-101      # one file
```

Errors name items by id, in the same dot path `set` takes: `runs.run-2026-11-02-test.results.S5.outcome`.

Warnings don't fail the check; the file stays valid and writable. They flag:

- a dropped scenario without a reason, and a ready automated scenario without a test;
- text lost to a comment: in an unquoted value ` #` starts a YAML comment, so `Fixed in #1137`
  is read as `Fixed in`. Put such values in quotes;
- a `planned` scenario that already has results (set it to `ready`);
- an open bug without a `ticket`;
- a finding whose `run` has no result for its `scenario`;
- a run without `build`;
- an `evidence` path that does not exist, and an `evidence` path or `automation.file` that git
  ignores (it exists only on the machine that made it).

## Viewer

```bash
testspec ui                                  # http://localhost:4400
testspec ui --port 4500 --results path/to/playwright-report.json
```

A local page that reads every file in `testspecs/`. It is read-only and reloads by itself when a file
changes.

- **Overview:** totals, and per ticket a verdict (Ready / Needs a look / Not ready), the `summary`, a
  bar with the latest result per scenario and the reasons behind the verdict.
- **Archive:** the archived tickets, each marked Done, and the retired features. An archived ticket
  opens with Done in place of its verdict.
- **Ticket:** the summary and verdict, then tabs: _Needs a look_ (failing, unstable or partial
  checks, checks that passed after earlier fails, unchecked criteria and risks, checks never run,
  unfiled bugs, file warnings), _Coverage_ (criteria and risks against scenarios; click a scenario for
  steps, expected results and evidence), _History_ (runs with env and build, and findings in date
  order) and _Questions_ (open, then decided). A ticket always opens on _Needs a look_. A scenario
  there opens it in _Coverage_; a finding opens in place with all its fields.

The verdict is "Not ready" when a check fails or the file has errors, and "Needs a look" when a
criterion or high risk has no active scenario, a check is flaky, blocked or partial or has never run,
or a bug is `open` without a ticket. The verdict line also says which env the latest results come
from, which checks passed after earlier fails (this does not change the verdict) and which automated
checks were last checked by hand rather than by their test (they still count as a pass).

For automated scenarios it also shows the outcome of the last Playwright run. It reads a report
from Playwright's `json` reporter: `--results`, else `TESTSPEC_RESULTS`, else
`test-results/results.json`. A scenario is matched on `automation.file` plus `automation.test`
in the test title.

## Changing a file from the command line

Skills and scripts never rewrite the whole file. They change one field or add one item. Every change
is checked first; an invalid file is not written. Comments and layout survive.

```bash
testspec new PROJ-1234 --title "What the ticket changes"
testspec get PROJ-1234 scenarios.S3
testspec set PROJ-1234 scenarios.S3.status ready
testspec add PROJ-1234 scenarios '{title: Export shows the date, kind: manual, keep: one-off, status: planned}'
testspec add PROJ-1234 runs '{date: 2026-11-02, kind: manual, env: acc}'
testspec add PROJ-1234 runs.run-2026-11-02-acc.results '{scenario: S3, outcome: pass}'
```

- A path is dot-separated. List items are picked by `id`, results by `scenario`.
- `add` gives the item the next free id (`S4`, `R2`, `run-<date>-<env>`) when it has none, and
  prints it.
- A value is YAML. Plain text on one line is taken as typed, even with `: ` or ` #` in it; a list or map
  on one line needs `[…]` or `{…}`. Inside those, quote text that contains
  ` #`, or YAML reads the rest as a comment.
- A number or `true`/`false` is kept as the text that was typed: no field holds anything but text.
  A date is written in quotes, so every YAML reader sees text.
- `-` reads the value from stdin, for longer items.

Questions have no id, so they have their own commands, which pick a question by its number:

```bash
testspec questions PROJ-1234                 # numbered, each marked open or answered
testspec answer PROJ-1234 3 "Decided (Ana, 2026-11-10): keep the email"
testspec reopen PROJ-1234 3                  # drops the answer; the question is open again
```

`answer` on an answered question replaces its answer. The answer is taken as typed, never as YAML.

A finished ticket is archived:

```bash
testspec archive PROJ-1234                   # status done, file moves to testspecs/archive/
```

`get`, `set` and the other commands still find an archived ticket by its key. `check` without
arguments skips the archive; name the ticket to check it. Its scenarios still count for feature
coverage.

## Feature files

A ticket file describes what a ticket changes. A feature file describes what one part of the app
should do now, and which regression guards it. A feature is what a user calls a part of the app:
"login" and "search" are two features.

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/MobyNL/testspec/main/schema/feature.schema.json
standard: testspec-feature/v0.1
feature: login # the file name
code: LOG # prefix of its ids, unique in the repo
title: Login
summary: >- # what the feature does for its user
  People log in with email and password or with single sign-on.
context: { app: web }
sources: # optional outside descriptions
  - { kind: openspec, ref: web/login }
requirements:
  - id: LOG-3
    title: The Log in button says why it is disabled # behavior, not code
    status: active # active | planned | retired
    tickets: [PROJ-102]
    source: "openspec:web/login#The Log in button says why it is disabled"
manual: # regression that stays manual on purpose
  - {
      id: LOG-M1,
      requirement: LOG-3,
      title: A screen reader announces the reason,
    }
runs: [] # results of the manual checks; a result's scenario is the check id
```

- `planned` means the tests are not in the suite yet (for example still in the pending folder, `tests/_pending/` unless `TESTSPEC_PENDING_DIR` names another).
- A requirement is never deleted or renumbered. When it no longer holds, set it to `retired`.
- The file holds no list of tests and no automated results: those come from the tests and the
  Playwright report.

### Links

| From            | To          | How                                                                                                 |
| --------------- | ----------- | --------------------------------------------------------------------------------------------------- |
| Playwright test | requirement | `test("…", { annotation: { type: "requirement", description: "LOG-3" } }, …)`. Several are allowed. |
| Ticket scenario | requirement | `requirements: [LOG-3]` on the scenario.                                                            |
| Requirement     | ticket      | `tickets:` on the requirement.                                                                      |
| Requirement     | OpenSpec    | Optional `source: "openspec:<app>/<capability>#<requirement title>"`.                               |

An automated scenario does not need `requirements` when its test carries the annotation; the viewer
follows `automation.file` and `automation.test` to the test. Planned and manual scenarios need it.

### Commands

The same commands work on a feature file; name it `features/<feature>`:

```bash
testspec new features/login --code LOG --title "Login"
testspec add features/login requirements '{title: Log in says why it is disabled, status: active}'
testspec add features/login manual '{requirement: LOG-3, title: A screen reader announces the reason}'
testspec set features/login requirements.LOG-3.status retired
testspec retire features/login               # the whole feature: every requirement retired, file to testspecs/archive/features/
```

`add` gives a requirement the next `<CODE>-<n>` and a manual check the next `<CODE>-M<n>`.

A retired feature's ids and code stay taken. A test annotation that still names one gets the usual
warning for a retired requirement. `check` without arguments skips it; name it to check it.

### Checks

`check` reads the feature files too. Errors:

- a scenario `requirements` or a test annotation names an id that no feature file has;
- two feature files use the same `code`;
- a manual check or a run result names an id the file does not have.

Warnings:

- a ticket that links a scenario to a requirement but is not in its `tickets`;
- a `source` that does not exist. Only `openspec:` sources are checked, and only when
  `TESTSPEC_OPENSPEC_ROOT` points at a checkout with one folder per app, each holding
  `<app>/openspec/specs/<capability>/spec.md`. A checkout with `openspec/` at its root does not match;
- an `active` requirement without an automated test and without a manual check. A disabled test
  (`test.fixme` / `test.skip`) does not count, and the warning says when a requirement's only tests
  are disabled;
- a test annotation that points at a `retired` requirement;
- with `--unannotated`: per spec file, the regression tests without a requirement annotation.

The annotation checks need the list of tests. Listing runs no test, but it loads the Playwright
config and its secrets and takes a few seconds, so it is made once and read from a file:

```bash
testspec inventory                                   # writes test-results/inventory.json
testspec check --inventory test-results/inventory.json [--unannotated]
testspec ui --inventory test-results/inventory.json
```

Without `--inventory` (or `TESTSPEC_INVENTORY`) these checks are skipped, and `check` says so.

The viewer's **Features** tab shows per feature how many active requirements have a test or manual
check, how many have all their tests passing in the latest run, the tests and their latest outcome,
and per requirement its tests, manual checks, tickets and what is still in the pending folder. A requirement
whose tests are all disabled does not count and is marked "only disabled tests". A test disabled in
the code shows as "disabled"; "skip" means it was skipped in the run. Without an inventory the tab
says coverage is unknown instead of showing numbers. Tests in the same spec files without a
requirement are listed apart. On a ticket, _Coverage_ lists the scenarios' requirements, each linking
to it in its feature.

## Not in the format

- **Which files changed.** Git already has that.
- **Keep-or-drop decisions in the browser.** The decision is written as the scenario's `keep` and
  `reason`.
- **Attempt-by-attempt detail.** A result keeps the final outcome; attempts and healing go in its
  `note`.
