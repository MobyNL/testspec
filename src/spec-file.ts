import { execFileSync } from "child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "fs";
import path from "path";
import { Ajv } from "ajv";
import type { ErrorObject, ValidateFunction } from "ajv";
import { format, resolveConfig } from "prettier";
import type { Options } from "prettier";
import type { Document, Scalar } from "yaml";
import { parseDocument, visit } from "yaml";

export const SPEC_DIR: string = process.env.TESTSPEC_DIR ?? "testspecs";
export const FEATURE_DIR: string = path.join(SPEC_DIR, "features");
export const ARCHIVE_DIR: string = path.join(SPEC_DIR, "archive");
export const ARCHIVED_FEATURE_DIR: string = path.join(ARCHIVE_DIR, "features");
const SCHEMA_DIR: string = path.join(import.meta.dirname, "..", "schema");
const SCHEMA_PATH: string = path.join(SCHEMA_DIR, "schema.json");
const FEATURE_SCHEMA_PATH: string = path.join(
  SCHEMA_DIR,
  "feature.schema.json",
);
export const STANDARD: string = "testspec/v0.1";
export const FEATURE_STANDARD: string = "testspec-feature/v0.1";

export interface Identified {
  id?: string;
  scenario?: string;
  [key: string]: unknown;
}

export interface SpecData {
  ticket?: string;
  feature?: string;
  code?: string;
  requirements?: Identified[];
  manual?: Identified[];
  criteria?: Identified[];
  risks?: Identified[];
  questions?: unknown[];
  scenarios?: Identified[];
  runs?: Identified[];
  findings?: Identified[];
  [key: string]: unknown;
}

export interface CheckResult {
  errors: string[];
  warnings: string[];
}

const validators: Map<string, { validate: ValidateFunction; mtime: number }> =
  new Map();

// Recompiled when the schema changes, so a long-running viewer never checks against an old schema.
function schemaValidator(schemaPath: string = SCHEMA_PATH): ValidateFunction {
  const mtime: number = statSync(schemaPath).mtimeMs;
  const cached: { validate: ValidateFunction; mtime: number } | undefined =
    validators.get(schemaPath);
  if (cached && cached.mtime === mtime) {
    return cached.validate;
  }
  const validate: ValidateFunction = new Ajv({ allErrors: true }).compile(
    JSON.parse(readFileSync(schemaPath, "utf8")),
  );
  validators.set(schemaPath, { validate, mtime });
  return validate;
}

interface ListSchema {
  properties?: Record<string, { items?: { $ref?: string } }>;
  definitions?: Record<string, { properties?: Record<string, unknown> }>;
}

/** Field order of one item in a top-level list (`scenarios` → id, title, area, requirements, ...), as the schema lists it. */
export function listItemKeyOrder(
  file: string,
  data: unknown,
  listName: string,
): string[] {
  const schema: ListSchema = JSON.parse(
    readFileSync(
      isFeatureFile(file, data) ? FEATURE_SCHEMA_PATH : SCHEMA_PATH,
      "utf8",
    ),
  ) as ListSchema;
  const ref: string | undefined = schema.properties?.[listName]?.items?.$ref;
  const name: string | undefined = ref?.split("/").pop();
  return Object.keys((name && schema.definitions?.[name]?.properties) ?? {});
}

/**
 * `PROJ-123` → `testspecs/PROJ-123.yaml`, `features/login` → `testspecs/features/login.yaml`; once
 * archived, the same name under `testspecs/archive/`. Anything else that looks like a path is used as is.
 */
export function specPath(ticketOrPath: string): string {
  if (
    /^features[/\\][^/\\]+$/.test(ticketOrPath) &&
    !/\.ya?ml$/.test(ticketOrPath)
  ) {
    const current: string = path.join(SPEC_DIR, `${ticketOrPath}.yaml`);
    const archived: string = archivePath(ticketOrPath);
    return !existsSync(current) && existsSync(archived) ? archived : current;
  }
  if (/[/\\]|\.ya?ml$/.test(ticketOrPath)) {
    return ticketOrPath;
  }
  const current: string = path.join(SPEC_DIR, `${ticketOrPath}.yaml`);
  const archived: string = archivePath(ticketOrPath);
  return !existsSync(current) && existsSync(archived) ? archived : current;
}

/** `PROJ-123` or `features/login`, where it lives once archived. */
export function archivePath(name: string): string {
  return path.join(ARCHIVE_DIR, `${name}.yaml`);
}

export function isArchived(file: string): boolean {
  const dir: string = path.resolve(path.dirname(file));
  return (
    dir === path.resolve(ARCHIVE_DIR) ||
    dir === path.resolve(ARCHIVED_FEATURE_DIR)
  );
}

export function isFeatureFile(file: string, data?: unknown): boolean {
  const dir: string = path.resolve(path.dirname(file));
  if (
    dir === path.resolve(FEATURE_DIR) ||
    dir === path.resolve(ARCHIVED_FEATURE_DIR)
  ) {
    return true;
  }
  const standard: unknown = (data as SpecData | undefined)?.standard;
  return (
    typeof standard === "string" && standard.startsWith("testspec-feature/")
  );
}

function yamlFiles(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => /\.ya?ml$/.test(name))
        .sort()
        .map((name) => path.join(dir, name))
    : [];
}

export function ticketFiles(): string[] {
  return yamlFiles(SPEC_DIR);
}

export function featureFiles(): string[] {
  return yamlFiles(FEATURE_DIR);
}

export function archivedFiles(): string[] {
  return yamlFiles(ARCHIVE_DIR);
}

export function archivedFeatureFiles(): string[] {
  return yamlFiles(ARCHIVED_FEATURE_DIR);
}

/** Parsed data, or undefined when the file does not parse; its own check reports that. */
function readData(file: string): SpecData | undefined {
  try {
    return loadSpec(file).toJS() as SpecData;
  } catch {
    return undefined;
  }
}

export interface RequirementRef {
  id: string;
  title: string;
  status: string;
  tickets: string[];
  feature: string;
  file: string;
}

export interface FeatureIndex {
  files: Map<string, SpecData>;
  requirements: Map<string, RequirementRef>;
  codes: Map<string, string[]>;
}

/** Every feature file; `override` replaces one file's data with an unsaved change. */
export function readFeatures(override?: {
  file: string;
  data: SpecData;
}): FeatureIndex {
  const index: FeatureIndex = {
    files: new Map(),
    requirements: new Map(),
    codes: new Map(),
  };
  // A retired feature's ids still resolve: tests and tickets that name them get a warning, not an error.
  const files: string[] = [...featureFiles(), ...archivedFeatureFiles()];
  if (
    override &&
    !files.some((f) => path.resolve(f) === path.resolve(override.file))
  ) {
    files.push(override.file);
  }
  for (const file of files) {
    const data: SpecData | undefined =
      override && path.resolve(file) === path.resolve(override.file)
        ? override.data
        : readData(file);
    if (!data) {
      continue;
    }
    index.files.set(file, data);
    if (typeof data.code === "string") {
      index.codes.set(data.code, [...(index.codes.get(data.code) ?? []), file]);
    }
    for (const requirement of data.requirements ?? []) {
      index.requirements.set(String(requirement.id), {
        id: String(requirement.id),
        title: typeof requirement.title === "string" ? requirement.title : "",
        status:
          typeof requirement.status === "string" ? requirement.status : "",
        tickets: Array.isArray(requirement.tickets)
          ? requirement.tickets.map(String)
          : [],
        feature: String(data.feature ?? ""),
        file,
      });
    }
  }
  return index;
}

export interface ScenarioLink {
  ticket: string;
  file: string;
  scenario: Identified;
}

/** Ticket scenarios that name feature requirements; `override` replaces one file's data. */
export function readScenarioLinks(override?: {
  file: string;
  data: SpecData;
}): ScenarioLink[] {
  const links: ScenarioLink[] = [];
  // Archiving a ticket must not take its requirement links out of feature coverage.
  for (const file of [...ticketFiles(), ...archivedFiles()]) {
    const data: SpecData | undefined =
      override && path.resolve(file) === path.resolve(override.file)
        ? override.data
        : readData(file);
    for (const scenario of data?.scenarios ?? []) {
      if (
        Array.isArray(scenario.requirements) &&
        scenario.requirements.length > 0
      ) {
        links.push({ ticket: String(data?.ticket ?? ""), file, scenario });
      }
    }
  }
  return links;
}

export function loadSpec(file: string): Document {
  if (!existsSync(file)) {
    throw new Error(`${file} does not exist`);
  }
  const source: string = readFileSync(file, "utf8");
  const doc: Document = parseDocument(source);
  if (doc.errors.length > 0) {
    throw new Error(`${file}: ${doc.errors.map((e) => e.message).join("; ")}`);
  }
  const folded: Map<Scalar, { value: unknown; text: string }> = new Map();
  visit(doc, {
    Scalar(_key: unknown, node: Scalar) {
      if (node.type === "BLOCK_FOLDED" && node.range) {
        folded.set(node, {
          value: node.value,
          text: source.slice(node.range[0], node.range[1]).trimEnd(),
        });
      }
    },
  });
  foldedSources.set(doc, folded);
  return doc;
}

/** Folded (`>-`) scalars as written, so a save keeps the author's line breaks instead of one long line. */
const foldedSources: WeakMap<
  Document,
  Map<Scalar, { value: unknown; text: string }>
> = new WeakMap();

/** Written through Prettier, so a one-field change gives a one-line diff in a hand-formatted file. */
export async function saveSpec(file: string, doc: Document): Promise<void> {
  const options: Options = (await resolveConfig(file)) ?? {};
  // The yaml writer re-folds `>-` text to lineWidth (0 = one line). An unchanged one is swapped for
  // a placeholder and put back as written.
  const kept: { node: Scalar; placeholder: string; text: string }[] = [];
  for (const [node, original] of foldedSources.get(doc) ?? []) {
    if (node.type === "BLOCK_FOLDED" && node.value === original.value) {
      const placeholder: string = `__testspec_folded_${kept.length}__`;
      kept.push({ node, placeholder, text: original.text });
      node.value = placeholder;
      node.type = "PLAIN";
    }
  }
  let text: string;
  try {
    text = doc.toString({ lineWidth: 0 });
  } finally {
    for (const { node } of kept) {
      node.value = foldedSources.get(doc)?.get(node)?.value;
      node.type = "BLOCK_FOLDED";
    }
  }
  for (const { placeholder, text: original } of kept) {
    text = text.replace(placeholder, () => original);
  }
  writeFileSync(file, await format(text, { ...options, parser: "yaml" }));
}

/** `/runs/3/results/0/outcome` → `runs.run-2026-11-02-test.results.S5.outcome`, the path `set` takes. */
function readablePath(data: unknown, pointer: string): string {
  const out: string[] = [];
  let node: unknown = data;
  for (const segment of pointer.split("/").filter(Boolean)) {
    if (Array.isArray(node) && /^\d+$/.test(segment)) {
      const item: Identified | undefined = node[Number(segment)] as
        Identified | undefined;
      const name: unknown = item?.id ?? item?.scenario;
      out.push(typeof name === "string" ? name : segment);
      node = item;
    } else {
      out.push(segment);
      node =
        node && typeof node === "object"
          ? (node as Record<string, unknown>)[segment]
          : undefined;
    }
  }
  return out.join(".");
}

function schemaError(data: unknown, error: ErrorObject): string {
  const where: string = readablePath(data, error.instancePath) || "/";
  const allowed: unknown = error.params.allowedValues;
  return `${where} ${error.message}${allowed ? `: ${JSON.stringify(allowed)}` : ""}`;
}

function idsOf(list: Identified[] | undefined): Set<string> {
  return new Set((list ?? []).map((item) => String(item.id)));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Finds `automation.test` in a spec file or test title; LOGIN-1 must not match LOGIN-10. */
export function testPattern(test: string): RegExp {
  return new RegExp(`${escapeRegExp(test)}(?![0-9A-Za-z])`);
}

function checkUnknown(
  owner: string,
  refs: unknown,
  known: Set<string>,
  kind: string,
  errors: string[],
): void {
  for (const ref of Array.isArray(refs) ? refs : []) {
    if (!known.has(String(ref))) {
      errors.push(`${owner}: unknown ${kind} ${String(ref)}`);
    }
  }
}

/**
 * A " #" in an unquoted value starts a comment, so "fixed in #1137" silently becomes "fixed in".
 * Comments on their own line are fine; one behind a value almost always is lost text.
 */
function inlineComments(doc: Document): string[] {
  const warnings: string[] = [];
  visit(doc, {
    Scalar(_key: unknown, node: Scalar): void {
      if (node.comment) {
        warnings.push(
          `"${String(node.value)}" is followed by "#${node.comment}", which YAML reads as a comment: put the whole value in quotes`,
        );
      }
    },
  });
  return warnings;
}

/** Paths git ignores: such evidence or tests exist only on the machine that made them. */
function gitIgnored(paths: string[]): Set<string> {
  if (paths.length === 0) {
    return new Set();
  }
  try {
    return new Set(
      execFileSync("git", ["check-ignore", "--stdin"], {
        input: paths.join("\n"),
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
      })
        .split("\n")
        .filter(Boolean),
    );
  } catch (error) {
    // Exit code 1 means nothing is ignored; outside a git checkout there is nothing to compare.
    return new Set(
      String((error as { stdout?: string }).stdout ?? "")
        .split("\n")
        .filter(Boolean),
    );
  }
}

function isUrl(value: string): boolean {
  return /^[a-z]+:\/\//i.test(value);
}

/** Schema rules plus what a schema can't express: ids that resolve, tests that exist. */
export function checkSpec(file: string, doc: Document): CheckResult {
  const data: SpecData = doc.toJS() as SpecData;
  if (isFeatureFile(file, data)) {
    return checkFeature(file, doc, data);
  }
  const errors: string[] = [];
  const warnings: string[] = inlineComments(doc);
  const validate: ValidateFunction = schemaValidator();
  if (!validate(data)) {
    errors.push(...(validate.errors ?? []).map((e) => schemaError(data, e)));
  }

  const expectedTicket: string = path.basename(file).replace(/\.ya?ml$/, "");
  if (data.ticket !== undefined && data.ticket !== expectedTicket) {
    errors.push(
      `ticket ${data.ticket} does not match file name ${expectedTicket}`,
    );
  }

  for (const list of ["criteria", "risks", "scenarios", "runs", "findings"]) {
    const ids: string[] = ((data[list] as Identified[] | undefined) ?? []).map(
      (item) => String(item.id),
    );
    for (const id of ids.filter(
      (value, index) => ids.indexOf(value) !== index,
    )) {
      errors.push(`${list}: duplicate id ${id}`);
    }
  }

  const criteria: Set<string> = idsOf(data.criteria);
  const risks: Set<string> = idsOf(data.risks);
  const scenarios: Set<string> = idsOf(data.scenarios);
  const runs: Set<string> = idsOf(data.runs);

  for (const risk of data.risks ?? []) {
    checkUnknown(
      `risk ${risk.id}`,
      risk.criteria,
      criteria,
      "criterion",
      errors,
    );
  }

  const requirements: Set<string> = new Set(readFeatures().requirements.keys());
  const withArea: string[] = [];
  for (const scenario of data.scenarios ?? []) {
    const owner: string = `scenario ${scenario.id}`;
    checkUnknown(owner, scenario.criteria, criteria, "criterion", errors);
    checkUnknown(owner, scenario.risks, risks, "risk", errors);
    checkUnknown(
      owner,
      scenario.requirements,
      requirements,
      "requirement",
      errors,
    );
    if (scenario.area !== undefined) {
      withArea.push(String(scenario.id));
    }
    if (scenario.status === "dropped" && !scenario.reason) {
      warnings.push(`${owner}: dropped without a reason`);
    }
    const automation: Identified | undefined = scenario.automation as
      Identified | undefined;
    if (
      scenario.kind === "automated" &&
      scenario.status === "ready" &&
      typeof automation?.file !== "string"
    ) {
      warnings.push(`${owner}: ready but no automation.file`);
    }
    if (!automation || typeof automation.file !== "string") {
      continue;
    }
    if (!existsSync(automation.file)) {
      errors.push(`${owner}: ${automation.file} does not exist`);
    } else if (typeof automation.test === "string") {
      if (
        !testPattern(automation.test).test(
          readFileSync(automation.file, "utf8"),
        )
      ) {
        errors.push(
          `${owner}: "${automation.test}" not found in ${automation.file}`,
        );
      }
    }
  }

  // One line per file: every scenario of an older file has an area.
  if (withArea.length > 0) {
    warnings.push(
      `${withArea.length > 1 ? "scenarios" : "scenario"} ${withArea.join(", ")}: area is deprecated; link feature requirements with requirements`,
    );
  }

  // Test file → scenarios using it; evidence path → where it is listed.
  const testFiles: Map<string, string[]> = new Map();
  const evidence: Map<string, string[]> = new Map();
  function notePath(
    map: Map<string, string[]>,
    where: string,
    value: unknown,
  ): void {
    if (typeof value === "string" && value && !isUrl(value)) {
      map.set(value, [...(map.get(value) ?? []), where]);
    }
  }
  for (const scenario of data.scenarios ?? []) {
    notePath(
      testFiles,
      String(scenario.id),
      (scenario.automation as Identified | undefined)?.file,
    );
  }

  const tested: Map<string, Set<string>> = new Map();
  for (const run of data.runs ?? []) {
    const results: Identified[] =
      (run.results as Identified[] | undefined) ?? [];
    tested.set(
      String(run.id),
      new Set(results.map((result) => String(result.scenario))),
    );
    if (!run.build) {
      warnings.push(
        `run ${run.id}: no build, so nobody can tell what was tested`,
      );
    }
    for (const result of results) {
      checkUnknown(
        `run ${run.id}`,
        [result.scenario],
        scenarios,
        "scenario",
        errors,
      );
      for (const item of (result.evidence as unknown[] | undefined) ?? []) {
        notePath(evidence, `run ${run.id} result ${result.scenario}`, item);
      }
    }
  }

  for (const scenario of data.scenarios ?? []) {
    if (scenario.status !== "planned") {
      continue;
    }
    const ran: string[] = [...tested]
      .filter(([, ids]) => ids.has(String(scenario.id)))
      .map(([id]) => id);
    if (ran.length > 0) {
      warnings.push(
        `scenario ${scenario.id}: planned, but has results in ${ran.join(", ")}; set status to ready`,
      );
    }
  }

  for (const finding of data.findings ?? []) {
    const owner: string = `finding ${finding.id}`;
    if (finding.run !== undefined) {
      checkUnknown(owner, [finding.run], runs, "run", errors);
    }
    if (finding.scenario !== undefined) {
      checkUnknown(owner, [finding.scenario], scenarios, "scenario", errors);
    }
    const ran: Set<string> | undefined = tested.get(String(finding.run));
    if (
      ran &&
      finding.scenario !== undefined &&
      !ran.has(String(finding.scenario))
    ) {
      warnings.push(
        `${owner}: run ${String(finding.run)} has no result for scenario ${String(finding.scenario)}`,
      );
    }
    if (
      finding.severity === "bug" &&
      !finding.ticket &&
      (finding.status ?? "open") === "open"
    ) {
      warnings.push(`${owner}: bug without a ticket and still open`);
    }
    for (const item of (finding.evidence as unknown[] | undefined) ?? []) {
      notePath(evidence, owner, item);
    }
  }

  const ignored: Set<string> = gitIgnored([
    ...testFiles.keys(),
    ...evidence.keys(),
  ]);
  for (const [file, ids] of testFiles) {
    // A missing automation.file is already an error above.
    if (ignored.has(file)) {
      warnings.push(
        `${ids.length > 1 ? "scenarios" : "scenario"} ${ids.join(", ")}: automation.file ${file} is ignored by git, so only this machine has it`,
      );
    }
  }
  const ignoredEvidence: Map<string, number> = new Map();
  for (const [file, owners] of evidence) {
    if (!existsSync(file)) {
      warnings.push(`${owners.join("; ")}: evidence ${file} does not exist`);
    } else if (ignored.has(file)) {
      const dir: string = file.split("/")[0];
      ignoredEvidence.set(dir, (ignoredEvidence.get(dir) ?? 0) + 1);
    }
  }
  // One line per folder: every archived video would otherwise get its own warning.
  for (const [dir, count] of ignoredEvidence) {
    warnings.push(
      `${count} evidence path(s) under ${dir}/ are ignored by git, so only this machine has them`,
    );
  }

  return { errors, warnings };
}

/**
 * `openspec:<app>/<capability>#<requirement title>` resolves under TESTSPEC_OPENSPEC_ROOT, a
 * checkout with one folder per app: <root>/<app>/openspec/specs/<capability>/spec.md. Without a root,
 * or for another kind of source, there is nothing to check.
 */
function sourceMissing(source: string): string | undefined {
  const root: string | undefined = process.env.TESTSPEC_OPENSPEC_ROOT;
  const match: RegExpMatchArray | null = source.match(
    /^openspec:([^/#]+)\/([^#]+)(?:#(.+))?$/,
  );
  if (!root || !source.startsWith("openspec:")) {
    return undefined;
  }
  if (!match) {
    return `source ${source} is not openspec:<app>/<capability>#<requirement>`;
  }
  const [, app, capability, title] = match;
  const file: string = path.join(
    root,
    app,
    "openspec",
    "specs",
    capability,
    "spec.md",
  );
  if (!existsSync(file)) {
    return `source ${source}: ${file} does not exist`;
  }
  if (
    title &&
    !readFileSync(file, "utf8")
      .split("\n")
      .some((line) => line.trim() === `### Requirement: ${title.trim()}`)
  ) {
    return `source ${source}: no requirement "${title}" in ${file}`;
  }
  return undefined;
}

function duplicates(list: Identified[] | undefined): string[] {
  const ids: string[] = (list ?? []).map((item) => String(item.id));
  return [
    ...new Set(ids.filter((value, index) => ids.indexOf(value) !== index)),
  ];
}

/** A feature file: its own ids, plus the links other files make to it. */
export function checkFeature(
  file: string,
  doc: Document,
  data: SpecData = doc.toJS() as SpecData,
): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = inlineComments(doc);
  const validate: ValidateFunction = schemaValidator(FEATURE_SCHEMA_PATH);
  if (!validate(data)) {
    errors.push(...(validate.errors ?? []).map((e) => schemaError(data, e)));
  }

  const expected: string = path.basename(file).replace(/\.ya?ml$/, "");
  if (data.feature !== undefined && data.feature !== expected) {
    errors.push(`feature ${data.feature} does not match file name ${expected}`);
  }
  for (const list of ["requirements", "manual", "runs"]) {
    for (const id of duplicates(data[list] as Identified[] | undefined)) {
      errors.push(`${list}: duplicate id ${id}`);
    }
  }

  const index: FeatureIndex = readFeatures({ file, data });
  const sameCode: string[] = (index.codes.get(String(data.code)) ?? []).filter(
    (other) => path.resolve(other) !== path.resolve(file),
  );
  if (sameCode.length > 0) {
    errors.push(`code ${data.code} is also used by ${sameCode.join(", ")}`);
  }

  const requirements: Set<string> = idsOf(data.requirements);
  const manual: Set<string> = idsOf(data.manual);
  for (const check of data.manual ?? []) {
    checkUnknown(
      `manual ${check.id}`,
      [check.requirement],
      requirements,
      "requirement",
      errors,
    );
  }
  for (const run of data.runs ?? []) {
    if (!run.build) {
      warnings.push(
        `run ${run.id}: no build, so nobody can tell what was tested`,
      );
    }
    for (const result of (run.results as Identified[] | undefined) ?? []) {
      checkUnknown(
        `run ${run.id}`,
        [result.scenario],
        manual,
        "manual check",
        errors,
      );
    }
  }

  for (const requirement of data.requirements ?? []) {
    if (typeof requirement.source === "string") {
      const missing: string | undefined = sourceMissing(requirement.source);
      if (missing) {
        warnings.push(`requirement ${requirement.id}: ${missing}`);
      }
    }
  }

  // Ticket → requirement links: the requirement should list the ticket that checks it.
  const linked: Map<string, Map<string, string[]>> = new Map();
  for (const { ticket, scenario } of readScenarioLinks()) {
    for (const id of scenario.requirements as unknown[]) {
      if (!requirements.has(String(id))) {
        continue;
      }
      const byTicket: Map<string, string[]> =
        linked.get(String(id)) ?? new Map<string, string[]>();
      byTicket.set(ticket, [
        ...(byTicket.get(ticket) ?? []),
        String(scenario.id),
      ]);
      linked.set(String(id), byTicket);
    }
  }
  for (const requirement of data.requirements ?? []) {
    const tickets: unknown[] = Array.isArray(requirement.tickets)
      ? requirement.tickets
      : [];
    for (const [ticket, scenarios] of linked.get(String(requirement.id)) ??
      []) {
      if (!tickets.includes(ticket)) {
        warnings.push(
          `requirement ${requirement.id}: ${ticket} links to it (${scenarios.join(", ")}) but is not in tickets`,
        );
      }
    }
  }

  return { errors, warnings };
}
