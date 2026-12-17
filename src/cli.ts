#!/usr/bin/env node
/**
 * Reads, edits and checks test spec files without anyone loading the
 * whole file: skills and people change one field or append one item, and every write is checked
 * against the schema first, so an invalid file never lands on disk. Comments in the file survive.
 *
 *   testspec new <ticket> --title "<title>"
 *   testspec new features/<feature> --code <CODE> --title "<title>"
 *   testspec check [<ticket|file> ...] [--inventory <file>] [--unannotated]
 *                                                    all files in testspecs/ when none given
 *   testspec get <ticket> [<path>]
 *   testspec add <ticket> <path> <value|->     append to a list; ids are assigned when missing
 *   testspec set <ticket> <path> <value|->     set one field
 *   testspec questions <ticket>                 list questions, numbered, open or answered
 *   testspec answer <ticket> <n> <answer|->     answer question <n> (closes it); again replaces it
 *   testspec reopen <ticket> <n>                drop the answer of question <n>
 *   testspec archive <ticket>                   set status done and move the file to testspecs/archive/
 *   testspec retire features/<feature>          retire every requirement, move to testspecs/archive/features/
 *   testspec inventory [--out <file>] [--config <playwright config>]
 *   testspec ui [--port 4400] [--results <playwright json report>] [--inventory <file>]
 *
 * <ticket> is a ticket key, `features/<feature>` for a feature file, or a path.
 * <path> is dot-separated; list items are picked by id (`scenarios.S3.status`), results by their
 * scenario (`runs.run-2026-10-19.results.S1.outcome`). <value> is YAML (`pass`, `[R1, R2]`,
 * `{scenario: S1, outcome: pass}`); `-` reads it from stdin; --raw keeps it as a plain string.
 */
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "fs";
import path from "path";
import { startServer } from "./server.ts";
import { Document, isMap, isSeq, parseDocument, visit } from "yaml";
import type { Node, Pair, Scalar } from "yaml";
import type { Inventory, InventoryCheck } from "./inventory.ts";
import { NO_INVENTORY, checkInventory, readInventory } from "./inventory.ts";
import type { CheckResult, Identified, SpecData } from "./spec-file.ts";
import {
  FEATURE_STANDARD,
  STANDARD,
  archivePath,
  checkSpec,
  featureFiles,
  isArchived,
  isFeatureFile,
  listItemKeyOrder,
  loadSpec,
  readFeatures,
  readScenarioLinks,
  saveSpec,
  specPath,
  ticketFiles,
} from "./spec-file.ts";

type Key = string | number;

const ID_PREFIX: Record<string, string> = {
  criteria: "AC",
  risks: "R",
  scenarios: "S",
  findings: "F",
};

const INVENTORY_PATH: string = path.join("test-results", "inventory.json");

interface Args {
  positional: string[];
  title?: string;
  code?: string;
  port?: string;
  results?: string;
  inventory?: string;
  out?: string;
  config?: string;
  raw: boolean;
  unannotated: boolean;
}

const VALUE_FLAGS: Record<string, keyof Args> = {
  "--title": "title",
  "--code": "code",
  "--port": "port",
  "--results": "results",
  "--inventory": "inventory",
  "--out": "out",
  "--config": "config",
};

function parseArgs(argv: string[]): Args {
  const args: Args = { positional: [], raw: false, unannotated: false };
  for (let i: number = 0; i < argv.length; i++) {
    const flag: keyof Args | undefined = VALUE_FLAGS[argv[i]];
    if (argv[i] === "--raw") {
      args.raw = true;
    } else if (argv[i] === "--unannotated") {
      args.unannotated = true;
    } else if (flag) {
      (args as unknown as Record<string, string>)[flag] = argv[++i];
    } else {
      args.positional.push(argv[i]);
    }
  }
  return args;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readValue(text: string | undefined, raw: boolean): unknown {
  if (text === undefined) {
    fail("missing <value>");
  }
  // PyYAML's safe_dump ends a scalar document with "...", which would otherwise land in the value.
  const source: string = (text === "-" ? readFileSync(0, "utf8") : text)
    .replace(/^---[ \t]*\n/, "")
    .replace(/\n\.\.\.[ \t]*\n?$/, "\n");
  if (raw) {
    return source;
  }
  const parsed: Document = parseDocument(source);
  if (parsed.errors.length > 0) {
    throw parsed.errors[0];
  }
  // No field in either schema is a number or a boolean, so `1234567` or `true` is text as typed.
  visit(parsed, {
    Scalar(_key: unknown, node: Scalar): void {
      if (
        ["number", "bigint", "boolean"].includes(typeof node.value) &&
        node.source !== undefined
      ) {
        node.value = node.source;
      }
    },
  });
  const value: unknown = parsed.toJS();
  // Plain text is taken as typed: YAML would cut "fixed in #1137" at the " #" as a comment, and read
  // "dropped at implementation: no quick-add" as a map. One line only becomes a list or map in [] or {}.
  const oneLine: boolean = !source.trim().includes("\n");
  const looksPlain: boolean =
    typeof value === "string" ||
    (oneLine &&
      typeof value === "object" &&
      value !== null &&
      !/^\s*[[{]/.test(source));
  if (looksPlain && !/^\s*["']/.test(source)) {
    return source.trim();
  }
  return value;
}

const DATE: RegExp =
  /^\d{4}-\d{2}-\d{2}([Tt ][\d:.]+ ?(Z|[-+]\d{1,2}(:\d{2})?)?)?$/;

/**
 * A node for new content. A plain `2026-01-05` is text here but a date to YAML 1.1 readers such as
 * PyYAML, so it is written in quotes.
 */
function newNode(doc: Document, value: unknown): Node {
  const node: Node = doc.createNode(value);
  visit(node, {
    Scalar(_key: unknown, scalar: Scalar): void {
      if (typeof scalar.value === "string" && DATE.test(scalar.value)) {
        scalar.type = "QUOTE_DOUBLE";
      }
    },
  });
  return node;
}

function findItem(list: unknown[], segment: string): number {
  const items: Identified[] = list as Identified[];
  let index: number = items.findIndex((item) => item?.id === segment);
  if (index < 0) {
    index = items.findIndex((item) => item?.scenario === segment);
  }
  if (index < 0 && /^\d+$/.test(segment) && Number(segment) < list.length) {
    index = Number(segment);
  }
  return index;
}

/** Turns `scenarios.S3.status` into the key path `["scenarios", 2, "status"]`. */
function resolvePath(data: unknown, dotted: string): Key[] {
  const keys: Key[] = [];
  let node: unknown = data;
  for (const segment of dotted.split(".").filter(Boolean)) {
    if (Array.isArray(node)) {
      const index: number = findItem(node, segment);
      if (index < 0) {
        fail(`no item "${segment}" in ${keys.join(".") || "root"}`);
      }
      keys.push(index);
      node = node[index];
    } else {
      keys.push(segment);
      node =
        node && typeof node === "object"
          ? (node as Record<string, unknown>)[segment]
          : undefined;
    }
  }
  return keys;
}

function nextId(list: Identified[], prefix: string): string {
  const numbers: number[] = list
    .map((item) => String(item.id ?? ""))
    .filter((id) => id.startsWith(prefix))
    .map((id) => Number(id.slice(prefix.length)))
    .filter((n) => Number.isInteger(n));
  return `${prefix}${Math.max(0, ...numbers) + 1}`;
}

function runId(list: Identified[], run: Identified): string {
  const date: string =
    typeof run.date === "string" ? run.date.slice(0, 10) : "";
  const base: string = ["run", date, run.env].filter(Boolean).join("-");
  const taken: Set<string> = new Set(list.map((item) => String(item.id)));
  let id: string = base;
  for (let n: number = 2; taken.has(id); n++) {
    id = `${base}-${n}`;
  }
  return id;
}

function withId(
  listName: Key,
  list: Identified[],
  item: unknown,
  code?: string,
): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return item;
  }
  const entry: Identified = item as Identified;
  if (entry.id !== undefined) {
    return entry;
  }
  if (listName === "runs") {
    return { id: runId(list, entry), ...entry };
  }
  // Feature ids carry the feature's code, so they stay unique across files: LOG-3, LOG-M1.
  const prefix: string | undefined = code
    ? { requirements: `${code}-`, manual: `${code}-M` }[String(listName)]
    : ID_PREFIX[String(listName)];
  return prefix ? { id: nextId(list, prefix), ...entry } : entry;
}

// Warnings never make a file invalid, so the header says OK for them and only errors read as failure.
function report(file: string, result: CheckResult): void {
  const { errors, warnings } = result;
  const counts: string = [
    errors.length > 0 ? `${errors.length} error(s)` : "",
    warnings.length > 0 ? `${warnings.length} warning(s)` : "",
  ]
    .filter(Boolean)
    .join(", ");
  console.log(
    errors.length > 0
      ? `${file}: INVALID, ${counts}`
      : `${file}: OK${counts ? `, ${counts}` : ""}`,
  );
  errors.forEach((e) => console.log(`  ERROR    ${e}`));
  warnings.forEach((w) => console.log(`  warning  ${w}`));
}

const KEY_ORDER: string[] = [
  "standard",
  "ticket",
  "feature",
  "code",
  "title",
  "summary",
  "status",
  "links",
  "context",
  "sources",
  "criteria",
  "risks",
  "questions",
  "scenarios",
  "requirements",
  "manual",
  "runs",
  "findings",
];

/**
 * Moves top-level keys added after the first `existing` ones to where the standard puts them, not
 * at the bottom. Keys that were already there, and keys the standard does not know, stay put.
 */
function placeTopLevel(doc: Document, existing: number): void {
  if (!isMap(doc.contents)) {
    return;
  }
  const items: Pair[] = doc.contents.items;
  for (const added of items.splice(existing)) {
    const rank: number = KEY_ORDER.indexOf(String(added.key));
    const before: number =
      rank < 0
        ? -1
        : items.findIndex((pair) => KEY_ORDER.indexOf(String(pair.key)) > rank);
    items.splice(before < 0 ? items.length : before, 0, added);
  }
}

/** Moves the last (just added) key of a list item to where the schema lists it, e.g. `requirements` after `area`. */
function placeBySchema(node: unknown, order: string[]): void {
  if (!isMap(node) || node.items.length < 2) {
    return;
  }
  const added: Pair = node.items[node.items.length - 1];
  const rank: number = order.indexOf(String(added.key));
  if (rank < 0) {
    return;
  }
  const before: number = node.items.findIndex(
    (pair) => order.indexOf(String(pair.key)) > rank,
  );
  if (before >= 0 && before < node.items.length - 1) {
    node.items.splice(node.items.length - 1, 1);
    node.items.splice(before, 0, added);
  }
}

/**
 * A scenario whose test could not be found before and still can't is not a new error: a wrong
 * `automation.test` or `automation.file` may be replaced by another wrong one on the way to a right one.
 */
function errorKind(error: string): string {
  return error.replace(
    /^(scenario \S+): (".*" not found in .*|.* does not exist)$/,
    "$1: test not found",
  );
}

/** Applies a change, checks the result and only then writes it. */
async function mutate(
  target: string,
  change: (doc: Document) => string,
): Promise<void> {
  const file: string = specPath(target);
  const doc: Document = loadSpec(file);
  // Errors the file already had don't block a change: after moving tests to another file, the
  // scenarios pointing at the old one can only be fixed one at a time.
  const before: Set<string> = new Set(
    checkSpec(file, doc).errors.map(errorKind),
  );
  const topLevel: number = isMap(doc.contents) ? doc.contents.items.length : 0;
  const message: string = change(doc);
  if (isMap(doc.contents) && doc.contents.items.length > topLevel) {
    placeTopLevel(doc, topLevel);
  }
  const result: CheckResult = checkSpec(file, doc);
  const added: string[] = result.errors.filter(
    (e) => !before.has(errorKind(e)),
  );
  if (added.length > 0) {
    report(file, { errors: added, warnings: [] });
    fail("not written");
  }
  await saveSpec(file, doc);
  result.warnings.forEach((w) => console.log(`warning ${w}`));
  if (result.errors.length > 0) {
    console.log(`${result.errors.length} error(s) remain; run testspec check`);
  }
  console.log(message);
}

async function commandNew(args: Args): Promise<void> {
  const [ticket] = args.positional;
  if (!ticket || !args.title) {
    fail(
      "usage: testspec new <ticket> --title <title>\n       testspec new features/<feature> --code <CODE> --title <title>",
    );
  }
  const file: string = specPath(ticket);
  if (existsSync(file)) {
    fail(`${file} already exists`);
  }
  const name: string = path.basename(file).replace(/\.ya?ml$/, "");
  let doc: Document;
  if (isFeatureFile(file)) {
    if (!args.code) {
      fail("a feature file needs --code, the prefix of its requirement ids");
    }
    doc = new Document({
      standard: FEATURE_STANDARD,
      feature: name,
      code: args.code,
      title: args.title,
      requirements: [],
    });
    doc.commentBefore =
      " yaml-language-server: $schema=https://raw.githubusercontent.com/MobyNL/testspec/main/schema/feature.schema.json";
  } else {
    doc = new Document({
      standard: STANDARD,
      ticket: name,
      title: args.title,
      status: "draft",
      scenarios: [],
    });
    doc.commentBefore =
      " yaml-language-server: $schema=https://raw.githubusercontent.com/MobyNL/testspec/main/schema/schema.json";
  }
  const result: CheckResult = checkSpec(file, doc);
  if (result.errors.length > 0) {
    report(file, result);
    fail("not written");
  }
  mkdirSync(path.dirname(file), { recursive: true });
  await saveSpec(file, doc);
  console.log(`created ${file}`);
}

function inventoryPath(args: Args): string | undefined {
  return args.inventory ?? process.env.TESTSPEC_INVENTORY;
}

function commandCheck(args: Args): void {
  const files: string[] =
    args.positional.length > 0
      ? args.positional.map(specPath)
      : [...ticketFiles(), ...featureFiles()];
  const source: string | undefined = inventoryPath(args);
  const inventory: Inventory | undefined = source
    ? readInventory(source)
    : undefined;
  if (source && !inventory) {
    fail(`${source} does not exist`);
  }
  const fromTests: InventoryCheck | undefined = inventory
    ? checkInventory(inventory, readFeatures(), readScenarioLinks(), {
        unannotated: args.unannotated,
      })
    : undefined;
  let failed: boolean = false;
  let errorCount: number = 0;
  let warningCount: number = 0;
  for (const file of files) {
    let result: CheckResult;
    try {
      result = checkSpec(file, loadSpec(file));
    } catch (error) {
      result = { errors: [(error as Error).message], warnings: [] };
    }
    const coverage: string[] =
      [...(fromTests?.features ?? [])].find(
        ([featureFile]) => path.resolve(featureFile) === path.resolve(file),
      )?.[1] ?? [];
    result.warnings.push(...coverage);
    report(file, result);
    failed ||= result.errors.length > 0;
    errorCount += result.errors.length;
    warningCount += result.warnings.length;
  }
  if (fromTests && inventory) {
    report(`tests in ${inventory.source}`, fromTests.tests);
    failed ||= fromTests.tests.errors.length > 0;
    errorCount += fromTests.tests.errors.length;
    warningCount += fromTests.tests.warnings.length;
  } else {
    console.log(NO_INVENTORY);
  }
  console.log(
    `\n${files.length} file(s): ${errorCount} error(s), ${warningCount} warning(s)${warningCount > 0 ? " (warnings don't fail the check)" : ""}`,
  );
  if (failed) {
    process.exit(1);
  }
}

function commandGet(args: Args): void {
  const [ticket, dotted = ""] = args.positional;
  if (!ticket) {
    fail("usage: testspec get <ticket> [<path>]");
  }
  const doc: Document = loadSpec(specPath(ticket));
  const keys: Key[] = resolvePath(doc.toJS(), dotted);
  const node: unknown = keys.length > 0 ? doc.getIn(keys) : doc.contents;
  if (node === undefined) {
    fail(`nothing at ${dotted}`);
  }
  const value: unknown =
    node && typeof node === "object" && "toJSON" in node
      ? (node as { toJSON: () => unknown }).toJSON()
      : node;
  process.stdout.write(
    typeof value === "object"
      ? new Document(value).toString({ lineWidth: 0 })
      : `${value as string | number | boolean}\n`,
  );
}

async function commandAdd(args: Args): Promise<void> {
  const [ticket, dotted, text] = args.positional;
  if (!ticket || !dotted) {
    fail("usage: testspec add <ticket> <path> <value|->");
  }
  const value: unknown = readValue(text, args.raw);
  await mutate(ticket, (doc) => {
    const keys: Key[] = resolvePath(doc.toJS(), dotted);
    const current: unknown = doc.getIn(keys);
    if (current === undefined) {
      doc.setIn(keys, newNode(doc, []));
    }
    const list: unknown = doc.getIn(keys, true);
    if (!isSeq(list)) {
      fail(`${dotted} is not a list`);
    }
    // An empty list is written as `[]`; once it has items it should read as a normal block list.
    // A list the author wrote on one line (`[AC1]`) stays on one line.
    if (list.items.length === 0) {
      list.flow = false;
    }
    const listName: Key = keys[keys.length - 1];
    const code: string | undefined =
      isFeatureFile(specPath(ticket)) && keys.length === 1
        ? (doc.toJS() as SpecData).code
        : undefined;
    const added: string[] = [];
    for (const item of Array.isArray(value) ? value : [value]) {
      const existing: Identified[] = (
        doc.getIn(keys) as {
          toJSON: () => Identified[];
        }
      ).toJSON();
      const entry: unknown = withId(listName, existing, item, code);
      doc.addIn(keys, newNode(doc, entry));
      const id: unknown = (entry as Identified | undefined)?.id;
      added.push(typeof id === "string" ? id : JSON.stringify(entry));
    }
    return `added to ${dotted}: ${added.join(", ")}`;
  });
}

async function commandSet(args: Args): Promise<void> {
  const [ticket, dotted, text] = args.positional;
  if (!ticket || !dotted) {
    fail("usage: testspec set <ticket> <path> <value|->");
  }
  const value: unknown = readValue(text, args.raw);
  await mutate(ticket, (doc) => {
    const segments: string[] = dotted.split(".");
    const last: string = segments.pop() as string;
    const parentKeys: Key[] = resolvePath(doc.toJS(), segments.join("."));
    const parent: unknown =
      parentKeys.length > 0 ? doc.getIn(parentKeys) : doc.toJS();
    const parentValue: unknown =
      parent && typeof parent === "object" && "toJSON" in parent
        ? (parent as { toJSON: () => unknown }).toJSON()
        : parent;
    let key: Key = last;
    if (Array.isArray(parentValue)) {
      key = findItem(parentValue, last);
      if (key < 0) {
        fail(`no item "${last}" in ${segments.join(".")}`);
      }
    }
    const isNew: boolean = doc.getIn([...parentKeys, key]) === undefined;
    doc.setIn([...parentKeys, key], newNode(doc, value));
    if (isNew && parentKeys.length === 2) {
      placeBySchema(
        doc.getIn(parentKeys, true),
        listItemKeyOrder(specPath(ticket), doc.toJS(), String(parentKeys[0])),
      );
    }
    return `set ${dotted}`;
  });
}

/** The question at 1-based number `n`, as listed by `testspec questions`. */
function questionIndex(doc: Document, n: string | undefined): number {
  const count: number = ((doc.toJS() as SpecData).questions ?? []).length;
  const index: number = Number(n) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    fail(`no question ${n}; the file has ${count}`);
  }
  return index;
}

function questionText(q: unknown): string {
  return typeof q === "string" ? q : ((q as { text?: string }).text ?? "");
}

function commandQuestions(args: Args): void {
  const [ticket] = args.positional;
  if (!ticket) {
    fail("usage: testspec questions <ticket>");
  }
  const file: string = specPath(ticket);
  const data: SpecData = loadSpec(file).toJS() as SpecData;
  if (isFeatureFile(file, data)) {
    fail(`${file} is a feature file; only ticket files have questions`);
  }
  const questions: unknown[] = data.questions ?? [];
  questions.forEach((q, i) => {
    const answer: string | undefined =
      typeof q === "object" && q !== null
        ? (q as { answer?: string }).answer
        : undefined;
    console.log(
      `${i + 1}. [${answer ? "answered" : "open"}] ${questionText(q)}`,
    );
    if (answer) {
      console.log(`   answer: ${answer}`);
    }
  });
}

async function commandAnswer(args: Args): Promise<void> {
  const [ticket, n, text] = args.positional;
  if (!ticket || !n) {
    fail("usage: testspec answer <ticket> <n> <answer|->");
  }
  const answer: unknown = readValue(text, true);
  const trimmed: string = String(answer).trim();
  if (!trimmed) {
    fail("missing <answer>");
  }
  await mutate(ticket, (doc) => {
    const index: number = questionIndex(doc, n);
    const q: unknown = (doc.toJS() as SpecData).questions?.[index];
    doc.setIn(
      ["questions", index],
      newNode(doc, { text: questionText(q), answer: trimmed }),
    );
    return `answered question ${n}`;
  });
}

async function commandReopen(args: Args): Promise<void> {
  const [ticket, n] = args.positional;
  if (!ticket || !n) {
    fail("usage: testspec reopen <ticket> <n>");
  }
  const current: Document = loadSpec(specPath(ticket));
  const open: unknown = (current.toJS() as SpecData).questions?.[
    questionIndex(current, n)
  ];
  if (typeof open === "string" || !(open as { answer?: string }).answer) {
    console.log(`question ${n} is already open`);
    return;
  }
  await mutate(ticket, (doc) => {
    const index: number = questionIndex(doc, n);
    const q: unknown = (doc.toJS() as SpecData).questions?.[index];
    doc.setIn(["questions", index], newNode(doc, questionText(q)));
    return `reopened question ${n}`;
  });
}

/**
 * The schema header is relative to the file, and an archived file sits one folder deeper. The yaml
 * parser keeps a header comment on the document, or on the first key when no blank line follows.
 */
function deepenSchemaHeader(doc: Document): void {
  const firstKey: { commentBefore?: string | null } | undefined = isMap(
    doc.contents,
  )
    ? (doc.contents.items[0]?.key as { commentBefore?: string | null })
    : undefined;
  for (const owner of [doc, firstKey]) {
    if (owner?.commentBefore) {
      owner.commentBefore = owner.commentBefore.replace(
        /(\$schema=)(?![a-z]+:\/\/|\/)/i,
        "$1../",
      );
    }
  }
}

/** Applies the change like any other write, then moves the file to its place in the archive. */
async function moveToArchive(
  name: string,
  change: (doc: Document) => string,
): Promise<void> {
  const file: string = specPath(name);
  if (isArchived(file)) {
    fail(`${name} is already archived: ${file}`);
  }
  await mutate(name, (doc) => {
    deepenSchemaHeader(doc);
    return change(doc);
  });
  const target: string = archivePath(name);
  mkdirSync(path.dirname(target), { recursive: true });
  renameSync(file, target);
  console.log(`moved to ${target}`);
}

async function commandArchive(args: Args): Promise<void> {
  const [ticket] = args.positional;
  if (!ticket || /[/\\]|\.ya?ml$/.test(ticket)) {
    fail("usage: testspec archive <ticket>");
  }
  await moveToArchive(ticket, (doc) => {
    doc.setIn(["status"], "done");
    return "set status done";
  });
}

async function commandRetire(args: Args): Promise<void> {
  const [feature] = args.positional;
  if (
    !feature ||
    !/^features\/[^/\\]+$/.test(feature) ||
    /\.ya?ml$/.test(feature)
  ) {
    fail("usage: testspec retire features/<feature>");
  }
  await moveToArchive(feature, (doc) => {
    const count: number = (
      ((doc.toJS() as SpecData).requirements as unknown[] | undefined) ?? []
    ).length;
    for (let i: number = 0; i < count; i++) {
      doc.setIn(["requirements", i, "status"], "retired");
    }
    return `retired ${count} requirement(s)`;
  });
}

/** Lists the suite once (no test runs) and saves it for check and the viewer. */
function commandInventory(args: Args): void {
  const out: string = args.out ?? INVENTORY_PATH;
  const list: string = execFileSync(
    "npx",
    [
      "playwright",
      "test",
      "--list",
      "--reporter=json",
      ...(args.config ? ["--config", args.config] : []),
    ],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, list);
  const inventory: Inventory | undefined = readInventory(out);
  console.log(`${out}: ${inventory?.tests.length ?? 0} test(s)`);
}

function commandUi(args: Args): void {
  startServer({
    port: Number(args.port ?? 4400),
    results:
      args.results ??
      process.env.TESTSPEC_RESULTS ??
      path.join("test-results", "results.json"),
    inventory: inventoryPath(args),
  });
}

const COMMANDS: Record<string, (args: Args) => void | Promise<void>> = {
  new: commandNew,
  check: commandCheck,
  get: commandGet,
  add: commandAdd,
  set: commandSet,
  questions: commandQuestions,
  answer: commandAnswer,
  reopen: commandReopen,
  archive: commandArchive,
  retire: commandRetire,
  inventory: commandInventory,
  ui: commandUi,
};

const [command, ...rest] = process.argv.slice(2);
const run: ((args: Args) => void | Promise<void>) | undefined =
  COMMANDS[command];
if (!run) {
  fail(`usage: testspec <${Object.keys(COMMANDS).join("|")}> ...`);
}
try {
  await run(parseArgs(rest));
} catch (error) {
  fail((error as Error).message);
}
