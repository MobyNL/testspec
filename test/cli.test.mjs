import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const CLI = path.join(import.meta.dirname, "..", "dist", "cli.js");
const FIXTURES = path.join(import.meta.dirname, "fixtures");
const NO_INVENTORY =
  "Annotation checks skipped: no test inventory. Make one with `testspec inventory` and pass --inventory test-results/inventory.json.";

// The CLI resolves the spec folder from the working directory when it starts, so every test runs it
// as a process inside its own copy of a fixture project.
function project(t, fixture = "valid") {
  const dir = mkdtempSync(path.join(tmpdir(), "testspec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(path.join(FIXTURES, fixture), dir, { recursive: true });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("TESTSPEC_"),
    ),
  );
  return {
    dir,
    run(args, options = {}) {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd: dir,
        encoding: "utf8",
        input: options.input,
        env: { ...env, ...options.env },
      });
      return {
        code: result.status,
        out: result.stdout,
        err: result.stderr,
      };
    },
    read(file) {
      return readFileSync(path.join(dir, file), "utf8");
    },
    lines(file) {
      return this.read(file).split("\n");
    },
  };
}

function ok(result, out) {
  assert.deepEqual(result, { code: 0, out, err: "" });
}

function failed(result, err, out = "") {
  assert.deepEqual(result, { code: 1, out, err });
}

/** Lines only in `after` and lines only in `before`, so a test can state the whole diff of a write. */
function changes(before, after) {
  return {
    added: after.filter((line) => !before.includes(line)),
    removed: before.filter((line) => !after.includes(line)),
  };
}

const TICKET = "testspecs/T-1.yaml";
const FEATURE = "testspecs/features/login.yaml";

// check

test("check: a valid project has no errors or warnings", (t) => {
  const p = project(t);
  ok(
    p.run(["check"]),
    [
      "testspecs/T-1.yaml: OK",
      "testspecs/features/login.yaml: OK",
      NO_INVENTORY,
      "",
      "2 file(s): 0 error(s), 0 warning(s)",
      "",
    ].join("\n"),
  );
});

test("check: named tickets and feature files only", (t) => {
  const p = project(t);
  ok(
    p.run(["check", "features/login"]),
    `testspecs/features/login.yaml: OK\n${NO_INVENTORY}\n\n1 file(s): 0 error(s), 0 warning(s)\n`,
  );
});

test("check: schema errors", (t) => {
  const p = project(t, "invalid");
  failed(
    p.run(["check", "T-2"]),
    "",
    [
      "testspecs/T-2.yaml: INVALID, 4 error(s)",
      "  ERROR    / must have required property 'title'",
      "  ERROR    / must NOT have additional properties",
      '  ERROR    status must be equal to one of the allowed values: ["draft","active","done"]',
      "  ERROR    scenarios.S1 must have required property 'kind'",
      NO_INVENTORY,
      "",
      "1 file(s): 4 error(s), 0 warning(s)",
      "",
    ].join("\n"),
  );
});

test("check: ids that do not exist, and duplicate ids", (t) => {
  const p = project(t, "invalid");
  const result = p.run(["check", "T-3"]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.out.split("\n").slice(0, 9), [
    "testspecs/T-3.yaml: INVALID, 8 error(s)",
    "  ERROR    scenarios: duplicate id S1",
    "  ERROR    risk R1: unknown criterion AC9",
    "  ERROR    scenario S1: unknown criterion AC9",
    "  ERROR    scenario S1: unknown risk R9",
    "  ERROR    scenario S1: unknown requirement LOG-99",
    "  ERROR    run run-1: unknown scenario S9",
    "  ERROR    finding F1: unknown run run-9",
    "  ERROR    finding F1: unknown scenario S9",
  ]);
});

test("check: missing automation.file is a warning, a file or test that is not there an error", (t) => {
  const p = project(t, "invalid");
  const result = p.run(["check", "T-4"]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.out.split("\n").slice(0, 4), [
    "testspecs/T-4.yaml: INVALID, 2 error(s), 1 warning(s)",
    "  ERROR    scenario S2: tests/missing.spec.ts does not exist",
    '  ERROR    scenario S3: "LOGIN-2" not found in tests/login.spec.ts',
    "  warning  scenario S1: ready but no automation.file",
  ]);
  assert.match(
    result.out,
    /\n1 file\(s\): 2 error\(s\), 1 warning\(s\) \(warnings don't fail the check\)\n$/,
  );
});

test("check: automation.test must not match a longer id", (t) => {
  const p = project(t);
  // The fixture test file has LOGIN-1, LOGIN-10 and LOGIN-25, but no LOGIN-2.
  ok(
    p.run(["set", "T-1", "scenarios.S1.automation.test", "LOGIN-25"]),
    "set scenarios.S1.automation.test\n",
  );
  failed(
    p.run(["set", "T-1", "scenarios.S1.automation.test", "LOGIN-2"]),
    "not written\n",
    'testspecs/T-1.yaml: INVALID, 1 error(s)\n  ERROR    scenario S1: "LOGIN-2" not found in tests/login.spec.ts\n',
  );
});

test("check: a file that does not parse or does not exist counts as one error", (t) => {
  const p = project(t, "invalid");
  const broken = p.run(["check", "T-5"]);
  assert.equal(broken.code, 1);
  assert.match(
    broken.out,
    /^testspecs\/T-5\.yaml: INVALID, 1 error\(s\)\n  ERROR    testspecs\/T-5\.yaml: Flow sequence/,
  );
  const missing = p.run(["check", "T-404"]);
  assert.equal(missing.code, 1);
  assert.match(
    missing.out,
    /^testspecs\/T-404\.yaml: INVALID, 1 error\(s\)\n  ERROR    testspecs\/T-404\.yaml does not exist\n/,
  );
});

test("check: feature file errors", (t) => {
  const p = project(t, "invalid");
  const result = p.run(["check", "features/search"]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.out.split("\n").slice(0, 5), [
    "testspecs/features/search.yaml: INVALID, 4 error(s)",
    '  ERROR    code must match pattern "^[A-Z][A-Z0-9]*$"',
    '  ERROR    requirements.SRCH-1.status must be equal to one of the allowed values: ["active","planned","retired"]',
    "  ERROR    feature find does not match file name search",
    "  ERROR    manual SRCH-M1: unknown requirement SRCH-9",
  ]);
});

test("check: all files of the invalid project", (t) => {
  const p = project(t, "invalid");
  const result = p.run(["check"]);
  assert.equal(result.code, 1);
  assert.match(
    result.out,
    /\n5 file\(s\): 19 error\(s\), 1 warning\(s\) \(warnings don't fail the check\)\n$/,
  );
});

test("check: TESTSPEC_DIR names another spec folder", (t) => {
  const p = project(t);
  const env = { TESTSPEC_DIR: "other" };
  mkdirSync(path.join(p.dir, "other"));
  ok(
    p.run(["new", "X-1", "--title", "Elsewhere"], { env }),
    "created other/X-1.yaml\n",
  );
  ok(
    p.run(["check"], { env }),
    `other/X-1.yaml: OK\n${NO_INVENTORY}\n\n1 file(s): 0 error(s), 0 warning(s)\n`,
  );
});

test("new: makes the spec folder when it is not there", (t) => {
  const p = project(t);
  ok(
    p.run(["new", "X-1", "--title", "Elsewhere"], {
      env: { TESTSPEC_DIR: "other/deep" },
    }),
    "created other/deep/X-1.yaml\n",
  );
});

// new

test("new: ticket file", (t) => {
  const p = project(t);
  ok(p.run(["new", "T-9", "--title", "Nine"]), "created testspecs/T-9.yaml\n");
  assert.equal(
    p.read("testspecs/T-9.yaml"),
    [
      "# yaml-language-server: $schema=https://raw.githubusercontent.com/MobyNL/testspec/main/schema/schema.json",
      "",
      "standard: testspec/v0.1",
      "ticket: T-9",
      "title: Nine",
      "status: draft",
      "scenarios: []",
      "",
    ].join("\n"),
  );
  failed(
    p.run(["new", "T-9", "--title", "Nine"]),
    "testspecs/T-9.yaml already exists\n",
  );
});

test("new: feature file needs --code", (t) => {
  const p = project(t);
  failed(
    p.run(["new", "features/search", "--title", "Search"]),
    "a feature file needs --code, the prefix of its requirement ids\n",
  );
  ok(
    p.run(["new", "features/search", "--code", "SRCH", "--title", "Search"]),
    "created testspecs/features/search.yaml\n",
  );
  assert.equal(
    p.read("testspecs/features/search.yaml"),
    [
      "# yaml-language-server: $schema=https://raw.githubusercontent.com/MobyNL/testspec/main/schema/feature.schema.json",
      "",
      "standard: testspec-feature/v0.1",
      "feature: search",
      "code: SRCH",
      "title: Search",
      "requirements: []",
      "",
    ].join("\n"),
  );
});

test("new: nothing is written when the new file would be invalid", (t) => {
  const p = project(t);
  failed(
    p.run(["new", "T-8"]),
    "usage: testspec new <ticket> --title <title>\n       testspec new features/<feature> --code <CODE> --title <title>\n",
  );
  failed(
    p.run(["new", "features/dup", "--code", "LOG", "--title", "Dup"]),
    "not written\n",
    "testspecs/features/dup.yaml: INVALID, 1 error(s)\n  ERROR    code LOG is also used by testspecs/features/login.yaml\n",
  );
  assert.equal(
    existsSync(path.join(p.dir, "testspecs/features/dup.yaml")),
    false,
  );
});

test("new: a path names the file; the ticket key is its file name", (t) => {
  const p = project(t);
  ok(
    p.run(["new", "sub/T-6.yaml", "--title", "Six"]),
    "created sub/T-6.yaml\n",
  );
  ok(p.run(["get", "sub/T-6.yaml", "ticket"]), "T-6\n");
});

// get

test("get: a field, an item by id, a result by scenario, an item by index", (t) => {
  const p = project(t);
  ok(p.run(["get", "T-1", "title"]), "Log in with email\n");
  ok(
    p.run(["get", "T-1", "scenarios.S1.automation"]),
    "file: tests/login.spec.ts\ntest: LOGIN-1\n",
  );
  ok(p.run(["get", "T-1", "scenarios.S2.criteria"]), "- AC2\n");
  ok(
    p.run(["get", "T-1", "runs.run-2026-01-05-test.results.S1.outcome"]),
    "pass\n",
  );
  ok(p.run(["get", "T-1", "scenarios.1.title"]), "Wrong password\n");
  ok(p.run(["get", "features/login", "code"]), "LOG\n");
});

test("get: folded text comes back on one line", (t) => {
  const p = project(t);
  ok(
    p.run(["get", "T-1", "summary"]),
    "People log in with email and password. A wrong password shows an error.\n",
  );
});

test("get: the whole file without a path, as data without comments", (t) => {
  const p = project(t);
  const result = p.run(["get", "T-1"]);
  assert.equal(result.code, 0);
  assert.match(result.out, /^standard: testspec\/v0\.1\nticket: T-1\n/);
  assert.doesNotMatch(result.out, /#/);
});

test("get: what is not there", (t) => {
  const p = project(t);
  failed(p.run(["get", "T-1", "scenarios.S9"]), 'no item "S9" in scenarios\n');
  failed(p.run(["get", "T-1", "nope"]), "nothing at nope\n");
  failed(p.run(["get", "T-9", "title"]), "testspecs/T-9.yaml does not exist\n");
  failed(p.run(["get"]), "usage: testspec get <ticket> [<path>]\n");
});

// add

test("add: items get the next id of their list", (t) => {
  const p = project(t);
  ok(
    p.run([
      "add",
      "T-1",
      "scenarios",
      "{title: Third, kind: manual, keep: one-off, status: planned}",
    ]),
    "added to scenarios: S3\n",
  );
  ok(
    p.run(["add", "T-1", "criteria", "{text: Another}"]),
    "added to criteria: AC3\n",
  );
  ok(
    p.run(["add", "T-1", "risks", "{text: Slow, level: low}"]),
    "added to risks: R2\n",
  );
  ok(
    p.run(["add", "T-1", "findings", "{severity: ux, summary: Small}"]),
    "added to findings: F2\n",
  );
  ok(
    p.run(["get", "T-1", "scenarios.S3"]),
    "id: S3\ntitle: Third\nkind: manual\nkeep: one-off\nstatus: planned\n",
  );
});

test("add: a run id is made from date and env, numbered when taken", (t) => {
  const p = project(t);
  ok(
    p.run([
      "add",
      "T-1",
      "runs",
      '{date: "2026-01-05", kind: automated, env: test, build: x}',
    ]),
    "added to runs: run-2026-01-05-test-2\n",
  );
  ok(
    p.run([
      "add",
      "T-1",
      "runs",
      '{date: "2026-02-01", kind: manual, build: x}',
    ]),
    "added to runs: run-2026-02-01\n",
  );
});

test("add: several items at once; a given id is kept", (t) => {
  const p = project(t);
  ok(
    p.run([
      "add",
      "T-1",
      "scenarios",
      "[{title: A, kind: manual, keep: one-off, status: planned}, {id: X1, title: B, kind: manual, keep: one-off, status: planned}]",
    ]),
    "added to scenarios: S3, X1\n",
  );
});

test("add: the value can come from stdin", (t) => {
  const p = project(t);
  ok(
    p.run(["add", "T-1", "scenarios", "-"], {
      input:
        "title: From stdin\nkind: manual\nkeep: one-off\nstatus: planned\n",
    }),
    "added to scenarios: S3\n",
  );
});

test("add: a list that is not there yet is made, at its place in the file", (t) => {
  const p = project(t);
  const before = p.lines(TICKET);
  ok(
    p.run([
      "add",
      "T-1",
      "links",
      '{label: Ticket, url: "https://example.com/T-1"}',
    ]),
    'added to links: {"label":"Ticket","url":"https://example.com/T-1"}\n',
  );
  ok(
    p.run(["add", "T-1", "scenarios.S2.steps", "Open the page"]),
    'added to scenarios.S2.steps: "Open the page"\n',
  );
  const after = p.lines(TICKET);
  assert.deepEqual(changes(before, after), {
    added: [
      "links:",
      "  - label: Ticket",
      "    url: https://example.com/T-1",
      "    steps:",
      "      - Open the page",
    ],
    removed: [],
  });
  assert.equal(after.indexOf("links:"), after.indexOf("status: active") + 1);
});

test("add: a list written on one line stays on one line", (t) => {
  const p = project(t);
  const before = p.lines(TICKET);
  ok(
    p.run(["add", "T-1", "scenarios.S1.criteria", "AC2"]),
    'added to scenarios.S1.criteria: "AC2"\n',
  );
  assert.deepEqual(changes(before, p.lines(TICKET)), {
    added: ["    criteria: [AC1, AC2]"],
    removed: ["    criteria: [AC1]"],
  });
});

// YAML 1.1 readers such as PyYAML read a plain 2026-02-01 as a date, not as text.
test("add: a date is written in quotes, however it was typed", (t) => {
  const p = project(t);
  p.run(["add", "T-1", "runs", '{date: "2026-02-01", kind: manual, build: x}']);
  p.run([
    "add",
    "T-1",
    "runs",
    "{date: 2026-02-02 10:00, kind: manual, build: x}",
  ]);
  const lines = p.lines(TICKET);
  assert.ok(lines.includes('    date: "2026-02-01"'));
  assert.ok(lines.includes('    date: "2026-02-02 10:00"'));
});

test("add: an invalid item is not written", (t) => {
  const p = project(t);
  const before = p.read(TICKET);
  failed(
    p.run([
      "add",
      "T-1",
      "scenarios",
      "{title: Bad, kind: robot, keep: one-off, status: planned}",
    ]),
    "not written\n",
    'testspecs/T-1.yaml: INVALID, 1 error(s)\n  ERROR    scenarios.S3.kind must be equal to one of the allowed values: ["automated","manual"]\n',
  );
  failed(p.run(["add", "T-1", "title", "x"]), "title is not a list\n");
  failed(
    p.run(["add", "T-1", "bogus", "x"]),
    "not written\n",
    "testspecs/T-1.yaml: INVALID, 1 error(s)\n  ERROR    / must NOT have additional properties\n",
  );
  assert.equal(p.read(TICKET), before);
});

test("add: warnings are printed, the item is still written", (t) => {
  const p = project(t);
  ok(
    p.run(["add", "T-1", "findings", "{severity: bug, summary: Broken}"]),
    "warning finding F2: bug without a ticket and still open\nadded to findings: F2\n",
  );
});

test("add: feature ids carry the feature's code", (t) => {
  const p = project(t);
  const before = p.lines(FEATURE);
  ok(
    p.run([
      "add",
      "features/login",
      "requirements",
      "{title: New, status: planned}",
    ]),
    "added to requirements: LOG-3\n",
  );
  ok(
    p.run([
      "add",
      "features/login",
      "manual",
      "{requirement: LOG-2, title: By hand}",
    ]),
    "added to manual: LOG-M2\n",
  );
  ok(
    p.run([
      "add",
      "features/login",
      "runs",
      '{date: "2026-03-01", kind: manual, build: x, results: [{scenario: LOG-M1, outcome: pass}]}',
    ]),
    "added to runs: run-2026-03-01\n",
  );
  assert.deepEqual(changes(before, p.lines(FEATURE)).removed, []);
});

// set

test("set: one field changes one line", (t) => {
  const p = project(t);
  const before = p.lines(TICKET);
  ok(
    p.run(["set", "T-1", "scenarios.S2.status", "ready"]),
    "set scenarios.S2.status\n",
  );
  const after = p.lines(TICKET);
  assert.equal(after.length, before.length);
  const changed = after.flatMap((line, i) =>
    line === before[i] ? [] : [[before[i], line]],
  );
  assert.deepEqual(changed, [["    status: planned", "    status: ready"]]);
});

test("set: a new field of a list item lands where the schema lists it", (t) => {
  const p = project(t);
  ok(
    p.run(["set", "T-1", "scenarios.S2.priority", "P1"]),
    "set scenarios.S2.priority\n",
  );
  ok(
    p.run(["set", "T-1", "scenarios.S2.reason", "Checked once"]),
    "set scenarios.S2.reason\n",
  );
  const lines = p.lines(TICKET);
  const s2 = lines.indexOf("  - id: S2");
  assert.deepEqual(lines.slice(s2, s2 + 9), [
    "  - id: S2",
    "    title: Wrong password",
    "    kind: manual",
    "    keep: one-off",
    "    status: planned",
    "    reason: Checked once",
    "    priority: P1",
    "    criteria: [AC2]",
    "    risks: [R1]",
  ]);
});

test("set: a new top-level field lands where the standard puts it", (t) => {
  const p = project(t);
  ok(p.run(["set", "T-1", "context", "{app: web}"]), "set context\n");
  const lines = p.lines(TICKET);
  assert.deepEqual(
    lines.slice(lines.indexOf("status: active"), lines.indexOf("criteria:")),
    ["status: active", "context:", "  app: web"],
  );
});

test("set: plain text is taken as typed, even with ' #' or ': ' in it", (t) => {
  const p = project(t);
  p.run(["set", "T-1", "scenarios.S2.reason", "fixed in #1137"]);
  p.run([
    "set",
    "T-1",
    "scenarios.S1.reason",
    "dropped at implementation: no quick-add",
  ]);
  const lines = p.lines(TICKET);
  assert.ok(lines.includes('    reason: "fixed in #1137"'));
  assert.ok(
    lines.includes('    reason: "dropped at implementation: no quick-add"'),
  );
});

test("set: lists and maps, from the argument or stdin; --raw keeps a string", (t) => {
  const p = project(t);
  ok(
    p.run(["set", "T-1", "scenarios.S1.risks", "-"], { input: "[R1]\n" }),
    "set scenarios.S1.risks\n",
  );
  ok(p.run(["get", "T-1", "scenarios.S1.risks"]), "- R1\n");
  ok(
    p.run(["set", "T-1", "scenarios.S2.title", "--raw", "[x]"]),
    "set scenarios.S2.title\n",
  );
  ok(p.run(["get", "T-1", "scenarios.S2.title"]), "[x]\n");
});

// No field in the schemas is a number or a boolean.
test("set: a number or true/false is kept as the text that was typed", (t) => {
  const p = project(t);
  ok(
    p.run(["set", "T-1", "runs.run-2026-01-05-test.build", "1234567"]),
    "set runs.run-2026-01-05-test.build\n",
  );
  ok(
    p.run(["set", "T-1", "scenarios.S2.title", "007"]),
    "set scenarios.S2.title\n",
  );
  ok(
    p.run(["set", "T-1", "scenarios.S2.steps", "[1, true, two]"]),
    "set scenarios.S2.steps\n",
  );
  const lines = p.lines(TICKET);
  assert.ok(lines.includes('    build: "1234567"'));
  assert.ok(lines.includes('    title: "007"'));
  ok(p.run(["get", "T-1", "scenarios.S2.steps"]), '- "1"\n- "true"\n- two\n');
});

test("set: an invalid value is not written", (t) => {
  const p = project(t);
  const before = p.read(TICKET);
  failed(
    p.run(["set", "T-1", "status", "closed"]),
    "not written\n",
    'testspecs/T-1.yaml: INVALID, 1 error(s)\n  ERROR    status must be equal to one of the allowed values: ["draft","active","done"]\n',
  );
  failed(
    p.run(["set", "T-1", "ticket", "T-2"]),
    "not written\n",
    "testspecs/T-1.yaml: INVALID, 1 error(s)\n  ERROR    ticket T-2 does not match file name T-1\n",
  );
  failed(
    p.run(["set", "T-1", "scenarios.S9.status", "ready"]),
    'no item "S9" in scenarios\n',
  );
  failed(p.run(["set", "T-1", "scenarios.S2.status"]), "missing <value>\n");
  assert.equal(p.read(TICKET), before);
});

test("set: errors the file already had do not block a change", (t) => {
  const p = project(t, "invalid");
  ok(
    p.run(["set", "T-4", "title", "Changed"]),
    "warning scenario S1: ready but no automation.file\n2 error(s) remain; run testspec check\nset title\n",
  );
});

test("set: a test that was not found may be replaced by another that is not found", (t) => {
  const p = project(t, "invalid");
  const remain =
    "warning scenario S1: ready but no automation.file\n2 error(s) remain; run testspec check\n";
  ok(
    p.run(["set", "T-4", "scenarios.S3.automation.test", "LOGIN-3"]),
    `${remain}set scenarios.S3.automation.test\n`,
  );
  ok(
    p.run(["set", "T-4", "scenarios.S3.automation.file", "tests/nope.spec.ts"]),
    `${remain}set scenarios.S3.automation.file\n`,
  );
  // A scenario that had no such error still may not get one.
  failed(
    p.run([
      "set",
      "T-4",
      "scenarios.S1.automation",
      "{file: tests/nope.spec.ts}",
    ]),
    "not written\n",
    "testspecs/T-4.yaml: INVALID, 1 error(s)\n  ERROR    scenario S1: tests/nope.spec.ts does not exist\n",
  );
});

test("set: a new top-level field leaves the other fields where they are", (t) => {
  const p = project(t, "invalid");
  ok(
    p.run(["set", "T-2", "title", "Now it has one"]),
    "3 error(s) remain; run testspec check\nset title\n",
  );
  // `owner` is not in the standard and stays where its author put it.
  assert.deepEqual(p.lines("testspecs/T-2.yaml"), [
    "standard: testspec/v0.1",
    "ticket: T-2",
    "title: Now it has one",
    "status: finished",
    "owner: nobody",
    "scenarios:",
    "  - id: S1",
    "    title: No kind",
    "    keep: regression",
    "    status: ready",
    "",
  ]);
});

// questions, answer, reopen

test("questions: numbered, open or answered", (t) => {
  const p = project(t);
  ok(
    p.run(["questions", "T-1"]),
    "1. [open] Is there a lockout?\n2. [answered] Which browsers?\n   answer: Chromium only\n",
  );
  failed(
    p.run(["questions", "features/login"]),
    "testspecs/features/login.yaml is a feature file; only ticket files have questions\n",
  );
});

test("answer: closes an open question, replaces an existing answer", (t) => {
  const p = project(t);
  const before = p.lines(TICKET);
  ok(
    p.run(["answer", "T-1", "1", "Yes, after 5 tries"]),
    "answered question 1\n",
  );
  ok(
    p.run(["answer", "T-1", "2", "All: Chromium and Firefox #2"]),
    "answered question 2\n",
  );
  assert.deepEqual(changes(before, p.lines(TICKET)), {
    added: [
      "  - text: Is there a lockout?",
      "    answer: Yes, after 5 tries",
      '    answer: "All: Chromium and Firefox #2"',
    ],
    removed: ["  - Is there a lockout?", "    answer: Chromium only"],
  });
});

test("answer: is taken as typed, also from stdin", (t) => {
  const p = project(t);
  ok(
    p.run(["answer", "T-1", "1", "-"], { input: "[not, a, list]\n" }),
    "answered question 1\n",
  );
  ok(p.run(["get", "T-1", "questions.0.answer"]), "[not, a, list]\n");
});

test("answer: a question that is not there, or no answer", (t) => {
  const p = project(t);
  const before = p.read(TICKET);
  failed(p.run(["answer", "T-1", "3", "x"]), "no question 3; the file has 2\n");
  failed(p.run(["answer", "T-1", "0", "x"]), "no question 0; the file has 2\n");
  failed(
    p.run(["answer", "T-1", "abc", "x"]),
    "no question abc; the file has 2\n",
  );
  failed(p.run(["answer", "T-1", "1", "  "]), "missing <answer>\n");
  failed(p.run(["answer", "T-1", "1"]), "missing <value>\n");
  failed(
    p.run(["answer", "T-1"]),
    "usage: testspec answer <ticket> <n> <answer|->\n",
  );
  assert.equal(p.read(TICKET), before);
});

test("reopen: drops the answer", (t) => {
  const p = project(t);
  const before = p.lines(TICKET);
  ok(p.run(["reopen", "T-1", "2"]), "reopened question 2\n");
  assert.deepEqual(changes(before, p.lines(TICKET)), {
    added: ["  - Which browsers?"],
    removed: ["  - text: Which browsers?", "    answer: Chromium only"],
  });
  failed(p.run(["reopen", "T-1"]), "usage: testspec reopen <ticket> <n>\n");
});

test("reopen: an open question is left as it is", (t) => {
  const p = project(t);
  const before = p.read(TICKET);
  ok(p.run(["reopen", "T-1", "1"]), "question 1 is already open\n");
  failed(p.run(["reopen", "T-1", "9"]), "no question 9; the file has 2\n");
  assert.equal(p.read(TICKET), before);
});

// archive

const ARCHIVED = "testspecs/archive/T-1.yaml";

test("archive: sets status done and moves the file to testspecs/archive/", (t) => {
  const p = project(t);
  const before = p.lines(TICKET);
  ok(p.run(["archive", "T-1"]), `set status done\nmoved to ${ARCHIVED}\n`);
  assert.equal(existsSync(path.join(p.dir, TICKET)), false);
  assert.deepEqual(changes(before, p.lines(ARCHIVED)), {
    added: [
      "# yaml-language-server: $schema=../../node_modules/testspec/schema/schema.json",
      "status: done",
    ],
    removed: [
      "# yaml-language-server: $schema=../node_modules/testspec/schema/schema.json",
      "status: active",
    ],
  });
});

test("archive: get, set and check still find an archived ticket; check of all files skips the archive", (t) => {
  const p = project(t);
  p.run(["archive", "T-1"]);
  ok(p.run(["get", "T-1", "status"]), "done\n");
  ok(
    p.run(["set", "T-1", "scenarios.S2.status", "ready"]),
    "set scenarios.S2.status\n",
  );
  assert.match(p.read(ARCHIVED), /status: ready/);
  ok(
    p.run(["check", "T-1"]),
    `${ARCHIVED}: OK\n${NO_INVENTORY}\n\n1 file(s): 0 error(s), 0 warning(s)\n`,
  );
  ok(
    p.run(["check"]),
    `testspecs/features/login.yaml: OK\n${NO_INVENTORY}\n\n1 file(s): 0 error(s), 0 warning(s)\n`,
  );
});

test("archive: a ticket that is archived already or not there, or no ticket", (t) => {
  const p = project(t);
  p.run(["archive", "T-1"]);
  failed(p.run(["archive", "T-1"]), `T-1 is already archived: ${ARCHIVED}\n`);
  failed(p.run(["archive", "T-404"]), "testspecs/T-404.yaml does not exist\n");
  failed(p.run(["archive"]), "usage: testspec archive <ticket>\n");
  failed(
    p.run(["archive", "features/login"]),
    "usage: testspec archive <ticket>\n",
  );
});

// retire

const RETIRED = "testspecs/archive/features/login.yaml";

test("retire: retires every requirement and moves the feature to testspecs/archive/features/", (t) => {
  const p = project(t);
  const before = p.lines(FEATURE);
  ok(
    p.run(["retire", "features/login"]),
    `retired 2 requirement(s)\nmoved to ${RETIRED}\n`,
  );
  assert.equal(existsSync(path.join(p.dir, FEATURE)), false);
  assert.deepEqual(changes(before, p.lines(RETIRED)), {
    added: [
      "# yaml-language-server: $schema=../../../node_modules/testspec/schema/feature.schema.json",
      "    status: retired",
      "    status: retired",
    ],
    removed: [
      "# yaml-language-server: $schema=../../node_modules/testspec/schema/feature.schema.json",
      "    status: active",
      "    status: planned",
    ],
  });
});

test("retire: its ids still resolve, get finds it, check of all files skips it", (t) => {
  const p = project(t);
  p.run(["retire", "features/login"]);
  ok(
    p.run(["get", "features/login", "requirements.LOG-1.status"]),
    "retired\n",
  );
  ok(
    p.run(["check"]),
    `testspecs/T-1.yaml: OK\n${NO_INVENTORY}\n\n1 file(s): 0 error(s), 0 warning(s)\n`,
  );
  ok(
    p.run(["check", "features/login"]),
    `${RETIRED}: OK\n${NO_INVENTORY}\n\n1 file(s): 0 error(s), 0 warning(s)\n`,
  );
});

test("retire: a feature that is retired already or not there, or not a feature", (t) => {
  const p = project(t);
  p.run(["retire", "features/login"]);
  failed(
    p.run(["retire", "features/login"]),
    `features/login is already archived: ${RETIRED}\n`,
  );
  failed(
    p.run(["retire", "features/search"]),
    "testspecs/features/search.yaml does not exist\n",
  );
  failed(p.run(["retire"]), "usage: testspec retire features/<feature>\n");
  failed(
    p.run(["retire", "T-1"]),
    "usage: testspec retire features/<feature>\n",
  );
});

// what a write keeps

test("write: comments, field order and folded text survive", (t) => {
  const p = project(t);
  const before = p.lines(TICKET);
  p.run(["set", "T-1", "status", "done"]);
  p.run(["add", "T-1", "criteria", "{text: Another}"]);
  p.run(["answer", "T-1", "1", "Yes"]);
  p.run(["reopen", "T-1", "1"]);
  const after = p.lines(TICKET);
  assert.deepEqual(changes(before, after), {
    added: ["status: done", "  - id: AC3", "    text: Another"],
    removed: ["status: active"],
  });
  // Everything else is still there, in the same order.
  const kept = after.filter((line) => before.includes(line));
  assert.deepEqual(
    kept,
    before.filter((line) => line !== "status: active"),
  );
  for (const comment of [
    "# yaml-language-server: $schema=../node_modules/testspec/schema/schema.json",
    "# The summary is folded on purpose: a save must keep these line breaks.",
    "  # The happy path.",
    "summary: >-",
    "  People log in with email and password.",
    "  A wrong password shows an error.",
  ]) {
    assert.ok(after.includes(comment), comment);
  }
});

test("write: a feature file keeps its comments too", (t) => {
  const p = project(t);
  const before = p.lines(FEATURE);
  ok(
    p.run(["set", "features/login", "requirements.LOG-2.status", "active"]),
    "set requirements.LOG-2.status\n",
  );
  const after = p.lines(FEATURE);
  assert.equal(after.length, before.length);
  assert.ok(after.includes("  # Checked by T-1."));
  assert.equal(after.filter((line, i) => line !== before[i]).length, 1);
});

test("unknown command prints the usage", (t) => {
  const p = project(t);
  failed(
    p.run(["bogus"]),
    "usage: testspec <new|check|get|add|set|questions|answer|reopen|archive|retire|inventory|ui> ...\n",
  );
});

test("check: TESTSPEC_PENDING_DIR names the folder whose tests do not count yet", (t) => {
  const p = project(t);
  p.run(["set", "features/login", "requirements.LOG-2.status", "active"]);
  p.run(["set", "T-1", "scenarios.S1.requirements", "[LOG-1, LOG-2]"]);
  const uncovered =
    "requirement LOG-2: active, but no automated test and no manual check";
  const args = ["check", "--inventory", "inventory.json"];
  assert.doesNotMatch(p.run(args).out, new RegExp(uncovered));
  // The scenario's test is in tests/, so naming that folder as pending takes its coverage away.
  for (const dir of ["tests", "tests/"]) {
    assert.match(
      p.run(args, { env: { TESTSPEC_PENDING_DIR: dir } }).out,
      new RegExp(uncovered),
    );
  }
});
