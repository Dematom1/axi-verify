import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { checked, cleanup, scratch } from "../lib/lab.mjs";

const workflow = YAML.parse(await readFile(new URL("../.github/workflows/weekly-release.yml", import.meta.url), "utf8"));
const calendar = workflow.jobs.gate.steps.find((step) => step.id === "calendar");

test("release policy: only the first Monday UTC passes the schedule gate, but manual dispatch always passes", async (t) => {
  const dir = await scratch();
  t.after(() => cleanup(dir));
  // Replay the clock with BSD or GNU date, leaving the workflow in control of formatting and UTC.
  const clock = process.platform === "darwin" ? '-r "$epoch"' : '-d "@$epoch"';
  for (const [event, instant, expected] of [
    ["schedule", "2026-06-01T08:00:00Z", true],
    ["schedule", "2026-06-02T00:01:00Z", false],
    ["schedule", "2026-06-08T08:00:00Z", false],
    ["schedule", "2026-12-07T08:05:28Z", true],
    ["schedule", "2026-12-14T08:06:09Z", false],
    ["workflow_dispatch", "2026-12-14T08:06:09Z", true],
  ]) {
    const output = join(dir, `${event}-${instant}`);
    await checked("bash", ["-eo", "pipefail", "-c", `date() { /bin/date ${clock} "$@"; }\n${calendar.run}`], {
      env: { GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output, epoch: String(Date.parse(instant) / 1000), TZ: "Pacific/Honolulu" },
    });
    assert.equal((await readFile(output, "utf8")).trim(), `run=${expected}`, `${event} at ${instant}`);
  }
});
