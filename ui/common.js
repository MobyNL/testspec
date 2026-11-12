// Shared data logic for the design concepts. Each concept only decides how to show it.
window.TS = (() => {
  const esc = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );

  const NORMAL = {
    passed: "pass",
    pass: "pass",
    failed: "fail",
    fail: "fail",
    skipped: "skip",
    skip: "skip",
    flaky: "flaky",
    blocked: "blocked",
    partial: "partial",
  };
  const RANK = { skip: 0, pass: 1, partial: 2, flaky: 2, blocked: 2, fail: 3 };

  const byDate = (runs) =>
    [...(runs ?? [])].sort((a, b) =>
      String(a.date).localeCompare(String(b.date)),
    );

  function history(spec, id) {
    const out = [];
    for (const run of byDate(spec.data.runs)) {
      for (const result of run.results ?? []) {
        if (result.scenario === id) out.push({ run, result });
      }
    }
    return out;
  }

  // Every outcome for a scenario, oldest first: recorded runs, then the last Playwright run.
  function outcomes(state, spec, scenario) {
    const out = history(spec, scenario.id).map(({ run, result }) => ({
      outcome: NORMAL[result.outcome],
      date: String(run.date),
      source: run.id,
      kind: run.kind,
      env: run.env,
      build: run.build,
      note: result.note,
    }));
    const tests = spec.playwright?.[scenario.id] ?? [];
    if (tests.length && state.playwright?.startTime) {
      const worst = tests.reduce((w, t) =>
        RANK[NORMAL[t.status]] > RANK[NORMAL[w.status]] ? t : w,
      );
      // Stable sort: on the same date the Playwright run counts as the newer one.
      out.push({
        outcome: NORMAL[worst.status],
        date: state.playwright.startTime.slice(0, 16).replace("T", " "),
        source: "last Playwright run",
        kind: "automated",
        duration: worst.duration,
      });
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }

  // The newest real outcome. A skip means "not run this time", so it never hides an older result;
  // with only skips there is no outcome and the scenario counts as never run.
  function effective(state, spec, scenario) {
    const all = outcomes(state, spec, scenario);
    const real = all.filter((o) => o.outcome !== "skip").pop();
    if (!real) return null;
    const best = { ...real };
    const newest = all[all.length - 1];
    if (newest.outcome === "skip") {
      best.skippedLast = { date: newest.date, source: newest.source };
    }
    // Green either way (the user's call), but the reader must see the test itself did not prove it.
    if (scenario.kind === "automated" && best.kind !== "automated") {
      best.byHand = true;
    }
    return best;
  }

  // The newest skip of a scenario that has no real outcome at all.
  const onlySkipped = (state, spec, scenario) =>
    effective(state, spec, scenario)
      ? null
      : (outcomes(state, spec, scenario).pop() ?? null);

  /** Empty means open, or filed once a ticket is set. */
  const findingStatus = (f) => f.status ?? (f.ticket ? "filed" : "open");

  const questionText = (q) => (typeof q === "string" ? q : q.text);
  const isDecided = (q) =>
    typeof q === "string" ? /^decided\b/i.test(q.trim()) : !!q.answer;

  const active = (s) => s.status !== "dropped";

  // Everything a reader might need to act on, plus an overall level.
  function verdict(state, spec) {
    const d = spec.data ?? {};
    const scenarios = d.scenarios ?? [];
    const live = scenarios.filter(active);
    const eff = Object.fromEntries(
      scenarios.map((s) => [s.id, effective(state, spec, s)]),
    );
    const coveredBy = (field, id) =>
      live.filter((s) => (s[field] ?? []).includes(id));
    const v = {
      eff,
      failing: live.filter((s) => eff[s.id]?.outcome === "fail"),
      unstable: live.filter((s) =>
        ["flaky", "blocked"].includes(eff[s.id]?.outcome),
      ),
      passing: live.filter((s) => eff[s.id]?.outcome === "pass"),
      partial: live.filter((s) => eff[s.id]?.outcome === "partial"),
      // Passing now, but failed before: worth knowing what changed in between.
      recovered: live
        .filter((s) => eff[s.id]?.outcome === "pass")
        .map((s) => {
          const all = history(spec, s.id);
          const earlier =
            eff[s.id].source === "last Playwright run" ? all : all.slice(0, -1);
          return {
            scenario: s,
            fails: earlier.filter(({ result }) => result.outcome === "fail"),
          };
        })
        .filter((r) => r.fails.length),
      byHand: live.filter((s) => eff[s.id]?.byHand),
      skipped: live.filter((s) => eff[s.id]?.outcome === "skip"),
      // Skipped in the newest run; the older real outcome still counts.
      skippedLast: live.filter((s) => eff[s.id]?.skippedLast),
      noResult: live.filter((s) => s.status === "ready" && !eff[s.id]),
      // Per scenario without a real outcome: its newest skip, if any.
      onlySkipped: Object.fromEntries(
        live
          .filter((s) => !eff[s.id])
          .map((s) => [s.id, onlySkipped(state, spec, s)]),
      ),
      planned: live.filter((s) => s.status === "planned"),
      dropped: scenarios.filter((s) => !active(s)),
      uncoveredCriteria: (d.criteria ?? []).filter(
        (c) => !coveredBy("criteria", c.id).length,
      ),
      uncoveredRisks: (d.risks ?? []).filter(
        (r) => !coveredBy("risks", r.id).length,
      ),
      openQuestions: (d.questions ?? []).filter((q) => !isDecided(q)),
      decided: (d.questions ?? []).filter(isDecided),
      bugs: (d.findings ?? []).filter((f) => f.severity === "bug"),
      unfiledBugs: (d.findings ?? []).filter(
        (f) => f.severity === "bug" && findingStatus(f) === "open",
      ),
      errors: spec.errors,
      warnings: spec.warnings,
      coveredBy,
    };
    v.envs = [
      ...new Set(
        live
          .map((s) => eff[s.id])
          .filter(Boolean)
          .map((e) =>
            e.source === "last Playwright run"
              ? "the last Playwright run"
              : `${e.env || "unknown-env"} runs`,
          ),
      ),
    ];
    v.level =
      v.failing.length || v.errors.length
        ? "fail"
        : v.uncoveredCriteria.length ||
            v.uncoveredRisks.some((r) => r.level === "high") ||
            v.unstable.length ||
            v.partial.length ||
            v.noResult.length ||
            v.unfiledBugs.length
          ? "attention"
          : "ready";
    return v;
  }

  async function start(render) {
    let state = { specs: [], playwright: null };
    const load = async () => {
      const [specs, features] = await Promise.all([
        fetch("/api/specs").then((r) => r.json()),
        fetch("/api/features")
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      state = { ...specs, features };
      render(state);
    };
    window.addEventListener("hashchange", () => render(state));
    new EventSource("/api/events").onmessage = load;
    await load();
  }

  const ticketFromHash = () => {
    const m = location.hash.match(/^#\/(.+)$/);
    return m ? decodeURIComponent(m[1]) : null;
  };

  return {
    esc,
    NORMAL,
    byDate,
    history,
    outcomes,
    effective,
    findingStatus,
    questionText,
    verdict,
    start,
    ticketFromHash,
  };
})();
