import {
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  watch,
} from "fs";
import type { FSWatcher } from "fs";
import { createServer } from "http";
import type { IncomingMessage, Server, ServerResponse } from "http";
import path from "path";
import type { Document } from "yaml";
import type { PlaywrightRun, PlaywrightTest } from "./playwright-results.ts";
import { readPlaywrightRun } from "./playwright-results.ts";
import type { Inventory, InventoryTest } from "./inventory.ts";
import { isRegression, readInventory } from "./inventory.ts";
import type {
  CheckResult,
  Identified,
  ScenarioLink,
  SpecData,
} from "./spec-file.ts";
import {
  FEATURE_DIR,
  SPEC_DIR,
  checkSpec,
  featureFiles,
  loadSpec,
  readScenarioLinks,
  testPattern,
  ticketFiles,
} from "./spec-file.ts";

const PAGE: string = path.join(import.meta.dirname, "..", "ui", "index.html");
const SCRIPT: string = path.join(import.meta.dirname, "..", "ui", "common.js");
const CONCEPTS: string = path.join(import.meta.dirname, "..", "ui", "concepts");
// Earlier design explorations kept for comparison: /concepts/matrix, /concepts/timeline, ...
const CONCEPT: RegExp = /^\/concepts\/[a-z-]+$/;

// Evidence the page may show. Anything else (.env, auth state, source) is never served.
const MEDIA_TYPES: Record<string, string> = {
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".log": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export interface ServerOptions {
  port: number;
  results: string;
  inventory?: string;
  /** Pilot only: requirement links for tests that carry no annotation yet. */
  pilotMapping?: string;
}

interface SpecPayload extends CheckResult {
  file: string;
  data: SpecData | null;
  playwright: Record<string, PlaywrightTest[]>;
}

function playwrightFor(
  data: SpecData,
  run: PlaywrightRun | undefined,
): Record<string, PlaywrightTest[]> {
  const matches: Record<string, PlaywrightTest[]> = {};
  if (!run) {
    return matches;
  }
  for (const scenario of data.scenarios ?? []) {
    const automation: Identified | undefined = scenario.automation as
      Identified | undefined;
    if (
      typeof automation?.file !== "string" ||
      typeof automation.test !== "string"
    ) {
      continue;
    }
    const pattern: RegExp = testPattern(automation.test);
    const found: PlaywrightTest[] = run.tests.filter(
      (test) => test.file === automation.file && pattern.test(test.title),
    );
    if (found.length > 0) {
      matches[String(scenario.id)] = found;
    }
  }
  return matches;
}

function readSpecs(run: PlaywrightRun | undefined): SpecPayload[] {
  if (!existsSync(SPEC_DIR)) {
    return [];
  }
  return readdirSync(SPEC_DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => {
      const file: string = path.join(SPEC_DIR, name);
      try {
        const doc: Document = loadSpec(file);
        const data: SpecData = doc.toJS() as SpecData;
        return {
          file,
          data,
          ...checkSpec(file, doc),
          playwright: playwrightFor(data, run),
        };
      } catch (error) {
        return {
          file,
          data: null,
          errors: [(error as Error).message],
          warnings: [],
          playwright: {},
        };
      }
    });
}

interface FeaturePayload extends CheckResult {
  file: string;
  data: SpecData | null;
}

interface TestLink {
  requirement: string;
  /** annotation = on the test; scenario = a ticket scenario that names the test; pilot = temporary mapping. */
  via: "annotation" | "scenario" | "pilot";
  ticket?: string;
  scenario?: string;
}

interface FeatureTest extends InventoryTest {
  links: TestLink[];
  /** Ticket scenarios whose automation points at this test. */
  scenarios: { ticket: string; scenario: string }[];
  result?: PlaywrightTest;
}

interface PilotMapping {
  tests: { file: string; title: string; requirements: string[] }[];
}

function readFeatureFiles(): FeaturePayload[] {
  return featureFiles().map((file) => {
    try {
      const doc: Document = loadSpec(file);
      return { file, data: doc.toJS() as SpecData, ...checkSpec(file, doc) };
    } catch (error) {
      return {
        file,
        data: null,
        errors: [(error as Error).message],
        warnings: [],
      };
    }
  });
}

/** Every ticket scenario that names a requirement or points at a test. */
function ticketScenarios(): ScenarioLink[] {
  const out: ScenarioLink[] = [];
  for (const file of ticketFiles()) {
    try {
      const data: SpecData = loadSpec(file).toJS() as SpecData;
      for (const scenario of data.scenarios ?? []) {
        out.push({ ticket: String(data.ticket ?? ""), file, scenario });
      }
    } catch {
      // A broken ticket file shows its own error on the Tickets tab.
    }
  }
  return out;
}

function featureTests(
  inventory: Inventory | undefined,
  run: PlaywrightRun | undefined,
  pilot: PilotMapping | undefined,
): FeatureTest[] {
  if (!inventory) {
    return [];
  }
  const scenarios: ScenarioLink[] = ticketScenarios();
  const results: Map<string, PlaywrightTest> = new Map(
    (run?.tests ?? []).map((t) => [`${t.file}::${t.title}`, t]),
  );
  return inventory.tests.filter(isRegression).map((test) => {
    const links: TestLink[] = test.requirements.map((requirement) => ({
      requirement,
      via: "annotation",
    }));
    const pointing: { ticket: string; scenario: string }[] = [];
    for (const { ticket, scenario } of scenarios) {
      const automation: Identified | undefined = scenario.automation as
        Identified | undefined;
      if (
        automation?.file !== test.file ||
        typeof automation.test !== "string" ||
        !testPattern(automation.test).test(test.title)
      ) {
        continue;
      }
      pointing.push({ ticket, scenario: String(scenario.id) });
      for (const requirement of (scenario.requirements as
        string[] | undefined) ?? []) {
        links.push({
          requirement,
          via: "scenario",
          ticket,
          scenario: String(scenario.id),
        });
      }
    }
    for (const entry of pilot?.tests ?? []) {
      if (entry.file === test.file && entry.title === test.title) {
        entry.requirements.forEach((requirement) =>
          links.push({ requirement, via: "pilot" }),
        );
      }
    }
    return {
      ...test,
      links,
      scenarios: pointing,
      result: results.get(`${test.file}::${test.title}`),
    };
  });
}

function inPending(file: unknown): boolean {
  return typeof file === "string" && file.startsWith("tests/_pending/");
}

function readPilotMapping(file: string | undefined): PilotMapping | undefined {
  return file && existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as PilotMapping)
    : undefined;
}

function sendJson(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

function sendFile(res: ServerResponse, relative: string): void {
  const root: string = process.cwd();
  const absolute: string = path.resolve(root, relative);
  const type: string | undefined =
    MEDIA_TYPES[path.extname(absolute).toLowerCase()];
  const hidden: boolean = path
    .relative(root, absolute)
    .split(path.sep)
    .some((part) => part.startsWith("."));
  if (
    !absolute.startsWith(root + path.sep) ||
    hidden ||
    !type ||
    !existsSync(absolute) ||
    !statSync(absolute).isFile()
  ) {
    notFound(res);
    return;
  }
  res.writeHead(200, {
    "content-type": type,
    "content-length": statSync(absolute).size,
  });
  createReadStream(absolute).pipe(res);
}

function sendConcept(res: ServerResponse, name: string): void {
  const file: string = path.join(CONCEPTS, `${name}.html`);
  if (!existsSync(file)) {
    notFound(res);
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  createReadStream(file).pipe(res);
}

/** Pushes "change" to open pages whenever a spec file or the results file changes. */
function watchForChanges(
  results: string,
  clients: Set<ServerResponse>,
): FSWatcher[] {
  // A Playwright run or a burst of CLI writes fires many events; reload pages once per burst.
  let timer: NodeJS.Timeout | undefined;
  const notify: () => void = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      clients.forEach((client) => client.write("data: change\n\n"));
    }, 500);
  };
  const watchers: FSWatcher[] = [];
  for (const dir of [SPEC_DIR, FEATURE_DIR, path.dirname(results)]) {
    if (existsSync(dir)) {
      watchers.push(watch(dir, notify));
    }
  }
  return watchers;
}

export function startServer(options: ServerOptions): Server {
  const clients: Set<ServerResponse> = new Set();
  watchForChanges(options.results, clients);

  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse): void => {
      const url: URL = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        createReadStream(PAGE).pipe(res);
      } else if (url.pathname === "/common.js") {
        res.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
        });
        createReadStream(SCRIPT).pipe(res);
      } else if (CONCEPT.test(url.pathname)) {
        sendConcept(res, url.pathname.slice("/concepts/".length));
      } else if (url.pathname === "/api/specs") {
        const run: PlaywrightRun | undefined = readPlaywrightRun(
          options.results,
        );
        sendJson(res, {
          specs: readSpecs(run),
          playwright: run
            ? {
                source: run.source,
                startTime: run.startTime,
                stats: run.stats,
                listOnly: run.listOnly,
              }
            : { source: options.results, missing: true },
        });
      } else if (url.pathname === "/api/features") {
        const run: PlaywrightRun | undefined = readPlaywrightRun(
          options.results,
        );
        const inventory: Inventory | undefined = options.inventory
          ? readInventory(options.inventory)
          : undefined;
        sendJson(res, {
          features: readFeatureFiles(),
          scenarios: readScenarioLinks(),
          planned: ticketScenarios()
            .filter(
              ({ scenario }) =>
                inPending(
                  (scenario.automation as Identified | undefined)?.file,
                ) &&
                ((scenario.requirements as unknown[] | undefined) ?? [])
                  .length > 0,
            )
            .map(({ ticket, scenario }) => ({
              ticket,
              id: scenario.id,
              title: scenario.title,
              requirements: scenario.requirements,
              file: (scenario.automation as Identified).file,
            })),
          tests: featureTests(
            inventory,
            run,
            readPilotMapping(options.pilotMapping),
          ),
          inventory: inventory
            ? { source: inventory.source, created: inventory.created }
            : { source: options.inventory ?? null, missing: true },
          pilotMapping: options.pilotMapping ?? null,
          playwright: run
            ? {
                source: run.source,
                startTime: run.startTime,
                listOnly: run.listOnly,
              }
            : { source: options.results, missing: true },
        });
      } else if (url.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        clients.add(res);
        req.on("close", () => clients.delete(res));
      } else if (url.pathname.startsWith("/files/")) {
        sendFile(res, decodeURIComponent(url.pathname.slice("/files/".length)));
      } else {
        notFound(res);
      }
    },
  );
  server.listen(options.port, "127.0.0.1", () => {
    console.log(`testspec viewer on http://localhost:${options.port}`);
    console.log(`specs: ${SPEC_DIR}/   playwright results: ${options.results}`);
    console.log(
      `inventory: ${options.inventory ?? "none (pass --inventory)"}${options.pilotMapping ? `   pilot mapping (temporary): ${options.pilotMapping}` : ""}`,
    );
  });
  return server;
}
