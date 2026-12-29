// Intent: release merges keep the first-Monday schedule and dry-run safety, run
// only from main, and only a real merge reaches the job that holds the release App key.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { checked, cleanup, scratch } from "../lib/lab.mjs";

const load = async (name) => YAML.parse(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));
const workflow = await load("weekly-release.yml");
const calendar = workflow.jobs.gate.steps.find((step) => step.id === "calendar");

// Evaluates the subset of GitHub expressions these job conditions use.
// GitHub compares strings without regard to case, so both sides are lowered.
function condition(expression, context) {
  const source = expression.replace(/^\s*\$\{\{|\}\}\s*$/g, "")
    .replace(/'([^']*)'/g, (_, text) => JSON.stringify(text.toLowerCase()))
    .replaceAll("inputs.dry-run", 'inputs["dry-run"]')
    .replaceAll("==", "===");
  const lower = (value) => JSON.parse(JSON.stringify(value), (_, v) => (typeof v === "string" ? v.toLowerCase() : v));
  const { github, needs, inputs } = lower(context);
  return Boolean(new Function("github", "needs", "inputs", "toJSON", `return (${source});`)(github, needs, inputs, JSON.stringify));
}

test("release policy: every event, ref, dry-run choice, day and attempt routes to at most the job its rule allows", async (t) => {
  const dir = await scratch();
  t.after(() => cleanup(dir));
  // Replay the clock with BSD or GNU date, leaving the workflow in control of formatting and UTC.
  const clock = process.platform === "darwin" ? '-r "$epoch"' : '-d "@$epoch"';
  const days = [
    ["2026-06-01T08:00:00Z", true], // first Monday
    ["2026-06-02T00:01:00Z", false], // Tuesday in the first week
    ["2026-06-08T08:00:00Z", false], // second Monday, the first day past the range
    ["2026-12-07T08:05:28Z", true], // a delayed first Monday
    ["2026-12-14T08:06:09Z", false], // second Monday
  ];
  const events = [["schedule", null], ["workflow_dispatch", true], ["workflow_dispatch", false]];
  assert.deepEqual(workflow.on.schedule, [{ cron: "0 8 * * 1" }]);
  const { type, default: dryRunDefault } = workflow.on.workflow_dispatch.inputs["dry-run"];
  assert.deepEqual([type, dryRunDefault], ["boolean", true]);
  assert.deepEqual(workflow.jobs.gate.outputs, { run: "${{ steps.calendar.outputs.run }}", attempt: "${{ github.run_attempt }}" });
  // [attempt that ran the gate, current attempt]: a re-run of failed jobs keeps the older gate result.
  const attempts = [["1", "1"], ["2", "2"], ["1", "2"]];
  const refs = ["refs/heads/main", "refs/heads/Main", "refs/heads/feature", "refs/tags/v0.2.0"];
  let cases = 0;
  for (const [event, dryRun] of events) {
    for (const ref of refs) {
      for (const [instant, firstMonday] of days) {
        const output = join(dir, `${cases}`);
        await checked("bash", ["-eo", "pipefail", "-c", `date() { /bin/date ${clock} "$@"; }\n${calendar.run}`], {
          env: { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_OUTPUT: output, epoch: String(Date.parse(instant) / 1000), TZ: "Pacific/Honolulu" },
        });
        const run = (await readFile(output, "utf8")).match(/^run=(.*)$/m)[1];
        for (const [gateAttempt, attempt] of attempts) {
          cases += 1;
          const context = {
            github: { event_name: event, ref, run_attempt: attempt },
            needs: { gate: { outputs: { run, attempt: gateAttempt } } },
            inputs: { "dry-run": dryRun },
          };
          const main = ref === "refs/heads/main";
          const expected = {
            preview: main && event === "workflow_dispatch" && dryRun === true,
            release: main && ((event === "schedule" && firstMonday && gateAttempt === attempt) || (event === "workflow_dispatch" && dryRun === false)),
          };
          assert.deepEqual(
            { preview: condition(workflow.jobs.preview.if, context), release: condition(workflow.jobs.release.if, context) },
            expected,
            `${event} dry-run=${dryRun} on ${ref} at ${instant}, gate attempt ${gateAttempt}, attempt ${attempt}`,
          );
        }
      }
    }
  }
  assert.equal(cases, 180);
});

test("release policy: a dry run asks the merge action to inspect, a real run to merge, and both wait their turn", () => {
  const action = (job) => workflow.jobs[job].steps.find((step) => step.uses?.includes("/merge-release@"));
  const { preview, release } = workflow.jobs;
  assert.equal(action("preview").with["dry-run"], "true");
  assert.equal(action("preview").with["release-token"], undefined);
  assert.equal(action("release").with["dry-run"], "false");
  assert.equal(action("release").uses, action("preview").uses);
  assert.match(action("release").uses, /^Dematom1\/argocd-axi\/\.github\/actions\/merge-release@[0-9a-f]{40}$/);
  for (const job of [preview, release]) {
    assert.deepEqual(job.concurrency, { group: "merge-release-${{ github.repository }}", "cancel-in-progress": false });
  }
});

test("release policy: only a push to main produces releases", async () => {
  const producer = await load("release-please.yml");
  assert.deepEqual(producer.on.push, { branches: ["main"] });
  for (const event of ["push", "workflow_dispatch"]) {
    assert.equal(condition(producer.jobs["release-please"].if, { github: { event_name: event }, needs: {}, inputs: {} }), event === "push", event);
  }
});
