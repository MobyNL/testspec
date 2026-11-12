import { existsSync, readFileSync, statSync } from "fs";
import path from "path";

/** Outcome of one test in a Playwright JSON report, keyed by "<repo-relative file>::<title>". */
export interface PlaywrightTest {
  file: string;
  title: string;
  status: "passed" | "failed" | "flaky" | "skipped";
  projects: string[];
  duration: number;
  attachments: string[];
}

export interface PlaywrightRun {
  source: string;
  startTime: string;
  stats: Record<string, number>;
  tests: PlaywrightTest[];
  /** Written by `playwright test --list`: every test has zero results, so nothing ran. */
  listOnly: boolean;
}

interface JsonResult {
  status: string;
  duration: number;
  attachments?: { name: string; path?: string }[];
}

interface JsonTest {
  projectName: string;
  status: string;
  results: JsonResult[];
}

interface JsonSpec {
  title: string;
  file: string;
  tests: JsonTest[];
}

interface JsonSuite {
  specs?: JsonSpec[];
  suites?: JsonSuite[];
}

interface JsonReport {
  config: { rootDir: string };
  stats: Record<string, number | string>;
  suites: JsonSuite[];
}

const RANK: Record<PlaywrightTest["status"], number> = {
  skipped: 0,
  passed: 1,
  flaky: 2,
  failed: 3,
};

function statusOf(test: JsonTest): PlaywrightTest["status"] {
  if (test.status === "expected") {
    return "passed";
  }
  if (test.status === "flaky") {
    return "flaky";
  }
  if (test.status === "skipped") {
    return "skipped";
  }
  return "failed";
}

function collect(suite: JsonSuite, out: JsonSpec[]): void {
  out.push(...(suite.specs ?? []));
  (suite.suites ?? []).forEach((child) => collect(child, out));
}

/** Reads a report written by Playwright's `json` reporter; one row per test, worst project wins. */
export function readPlaywrightRun(
  reportPath: string,
): PlaywrightRun | undefined {
  if (!existsSync(reportPath)) {
    return undefined;
  }
  const report: JsonReport = JSON.parse(
    readFileSync(reportPath, "utf8"),
  ) as JsonReport;
  const specs: JsonSpec[] = [];
  report.suites.forEach((suite) => collect(suite, specs));

  const byKey: Map<string, PlaywrightTest> = new Map();
  for (const spec of specs) {
    const file: string = path.relative(
      process.cwd(),
      path.join(report.config.rootDir, spec.file),
    );
    const key: string = `${file}::${spec.title}`;
    for (const test of spec.tests) {
      const status: PlaywrightTest["status"] = statusOf(test);
      const last: JsonResult | undefined =
        test.results[test.results.length - 1];
      const attachments: string[] = (last?.attachments ?? [])
        .map((a) => a.path)
        .filter((p): p is string => typeof p === "string")
        .map((p) => path.relative(process.cwd(), p));
      const existing: PlaywrightTest | undefined = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          file,
          title: spec.title,
          status,
          projects: [test.projectName],
          duration: last?.duration ?? 0,
          attachments,
        });
        continue;
      }
      existing.projects.push(test.projectName);
      if (RANK[status] > RANK[existing.status]) {
        existing.status = status;
        existing.attachments = attachments;
      }
    }
  }

  const listOnly: boolean =
    specs.length > 0 &&
    specs.every((spec) => spec.tests.every((t) => t.results.length === 0));

  const stats: Record<string, number> = {};
  for (const [name, value] of Object.entries(report.stats)) {
    if (typeof value === "number") {
      stats[name] = value;
    }
  }
  return {
    source: reportPath,
    startTime:
      typeof report.stats.startTime === "string"
        ? report.stats.startTime
        : statSync(reportPath).mtime.toISOString(),
    stats,
    tests: listOnly ? [] : [...byKey.values()],
    listOnly,
  };
}
