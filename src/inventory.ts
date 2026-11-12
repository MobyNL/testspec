import { existsSync, readFileSync, statSync } from "fs";
import path from "path";
import type {
  CheckResult,
  FeatureIndex,
  Identified,
  RequirementRef,
  ScenarioLink,
} from "./spec-file.ts";
import { testPattern } from "./spec-file.ts";

/**
 * The suite's tests as `playwright test --list --reporter=json` reports them, with their
 * `requirement` annotations. Listing runs no test, but it loads the Playwright config and its
 * secrets and takes a few seconds, so check and the viewer read a saved file instead of listing.
 */
export interface InventoryTest {
  file: string;
  /** The test's own title; with `file` the key into a results report. */
  title: string;
  /** Describe blocks around it. */
  describe: string[];
  requirements: string[];
  /** test.fixme / test.skip: listed, but it does not run. */
  skipped: boolean;
  projects: string[];
  tags: string[];
}

export interface Inventory {
  source: string;
  created: string;
  tests: InventoryTest[];
}

interface JsonAnnotation {
  type: string;
  description?: string;
}

interface JsonTest {
  projectName: string;
  expectedStatus?: string;
  annotations?: JsonAnnotation[];
}

interface JsonSpec {
  title: string;
  file: string;
  tags?: string[];
  tests: JsonTest[];
}

interface JsonSuite {
  title?: string;
  specs?: JsonSpec[];
  suites?: JsonSuite[];
}

interface JsonReport {
  config: { rootDir: string };
  stats?: { startTime?: string };
  suites: JsonSuite[];
}

export const REQUIREMENT_ANNOTATION: string = "requirement";

export const NO_INVENTORY: string =
  "Annotation checks skipped: no test inventory. Make one with `testspec inventory` and pass --inventory test-results/inventory.json.";

function collect(
  suite: JsonSuite,
  describe: string[],
  rootDir: string,
  out: Map<string, InventoryTest>,
): void {
  for (const spec of suite.specs ?? []) {
    const file: string = path.relative(
      process.cwd(),
      path.join(rootDir, spec.file),
    );
    const key: string = `${file}::${[...describe, spec.title].join(" > ")}`;
    const test: InventoryTest = out.get(key) ?? {
      file,
      title: spec.title,
      describe,
      requirements: [],
      skipped: false,
      projects: [],
      tags: spec.tags ?? [],
    };
    for (const run of spec.tests) {
      test.projects.push(run.projectName);
      for (const annotation of run.annotations ?? []) {
        if (annotation.type === "fixme" || annotation.type === "skip") {
          test.skipped = true;
        }
        if (
          annotation.type === REQUIREMENT_ANNOTATION &&
          annotation.description &&
          !test.requirements.includes(annotation.description)
        ) {
          test.requirements.push(annotation.description);
        }
      }
      test.skipped ||= run.expectedStatus === "skipped";
    }
    out.set(key, test);
  }
  for (const child of suite.suites ?? []) {
    // A file is a suite too; only describe blocks count as its path.
    const nested: string[] =
      child.title && !/\.[cm]?[jt]sx?$/.test(child.title)
        ? [...describe, child.title]
        : describe;
    collect(child, nested, rootDir, out);
  }
}

export function readInventory(file: string): Inventory | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  const report: JsonReport = JSON.parse(
    readFileSync(file, "utf8"),
  ) as JsonReport;
  const tests: Map<string, InventoryTest> = new Map();
  for (const suite of report.suites) {
    collect(suite, [], report.config.rootDir, tests);
  }
  return {
    source: file,
    created: report.stats?.startTime ?? statSync(file).mtime.toISOString(),
    tests: [...tests.values()],
  };
}

/** Setup projects and unit tests are not regression of a feature. */
export function isRegression(test: InventoryTest): boolean {
  return !/(^|\/)tests\/(setup|unit)\//.test(test.file);
}

export function testLabel(test: InventoryTest): string {
  return `${test.file} › ${test.title}`;
}

/** Folder for tests that are written but not in the suite yet; always ends in a slash. */
export const PENDING_DIR: string = (
  process.env.TESTSPEC_PENDING_DIR ?? "tests/_pending"
).replace(/\/*$/, "/");

export function inPending(file: unknown): boolean {
  return typeof file === "string" && file.startsWith(PENDING_DIR);
}

export interface InventoryCheck {
  /** Annotation problems, not tied to one spec file. */
  tests: CheckResult;
  /** Coverage warnings per feature file. */
  features: Map<string, string[]>;
}

/**
 * Annotations against the feature files, and active requirements that nothing checks. A disabled
 * test (fixme/skip) checks nothing. A ticket scenario counts as a check when it is kept as
 * regression and ready, and, if automated, its test is in the inventory and not disabled.
 */
export function checkInventory(
  inventory: Inventory,
  index: FeatureIndex,
  links: ScenarioLink[],
  options: { unannotated: boolean },
): InventoryCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const covered: Set<string> = new Set();
  /** Requirements whose only linked tests are disabled. */
  const disabled: Set<string> = new Set();
  const unannotated: Map<string, number> = new Map();

  for (const test of inventory.tests.filter(isRegression)) {
    if (test.requirements.length === 0) {
      unannotated.set(test.file, (unannotated.get(test.file) ?? 0) + 1);
    }
    for (const id of test.requirements) {
      const requirement: RequirementRef | undefined =
        index.requirements.get(id);
      if (!requirement) {
        errors.push(`${testLabel(test)}: unknown requirement ${id}`);
      } else if (requirement.status === "retired") {
        warnings.push(
          `${testLabel(test)}: requirement ${id} is retired (${requirement.file})`,
        );
      } else if (test.skipped) {
        disabled.add(id);
      } else {
        covered.add(id);
      }
    }
  }
  if (options.unannotated) {
    for (const [file, count] of unannotated) {
      warnings.push(
        `${file}: ${count} test(s) without a requirement annotation`,
      );
    }
  }

  const regression: InventoryTest[] = inventory.tests.filter(isRegression);
  for (const { scenario } of links) {
    if (scenario.keep !== "regression" || scenario.status !== "ready") {
      continue;
    }
    const automation: Identified | undefined = scenario.automation as
      Identified | undefined;
    let target: Set<string> = covered;
    if (scenario.kind !== "manual") {
      if (inPending(automation?.file) || typeof automation?.test !== "string") {
        continue;
      }
      const pattern: RegExp = testPattern(automation.test);
      const matches: InventoryTest[] = regression.filter(
        (test) => test.file === automation.file && pattern.test(test.title),
      );
      if (matches.length === 0) {
        continue;
      }
      if (matches.every((test) => test.skipped)) {
        target = disabled;
      }
    }
    (scenario.requirements as unknown[]).forEach((id) =>
      target.add(String(id)),
    );
  }

  const features: Map<string, string[]> = new Map();
  for (const [file, data] of index.files) {
    const manual: Set<string> = new Set(
      (data.manual ?? []).map((check) => String(check.requirement)),
    );
    const lines: string[] = (data.requirements ?? [])
      .filter(
        (r) =>
          r.status === "active" &&
          !covered.has(String(r.id)) &&
          !manual.has(String(r.id)),
      )
      .map((r) =>
        disabled.has(String(r.id))
          ? `requirement ${r.id}: active, but its only tests are disabled (fixme/skip)`
          : `requirement ${r.id}: active, but no automated test and no manual check`,
      );
    features.set(file, lines);
  }

  return { tests: { errors, warnings }, features };
}
