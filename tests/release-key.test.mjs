// Intent: the release App private key is read only by a commit-pinned token step
// of a job in the main-only Environment, and only its short-lived token travels.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import YAML from "yaml";

const root = new URL("../.github/workflows/", import.meta.url);
const workflows = await Promise.all((await readdir(root))
  .filter((name) => /\.ya?ml$/i.test(name))
  .map(async (file) => ({ ...YAML.parse(await readFile(new URL(file, root), "utf8")), file })));

const strings = (value) => (typeof value === "string" ? [value]
  : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []);
const PINNED_MINT = /^actions\/create-github-app-token@[0-9a-f]{40}$/;
const KEY = "${{ secrets.RELEASE_APP_PRIVATE_KEY }}";
// The one input each action reads the App token from; a misspelled input is ignored silently.
const TOKEN_INPUTS = [
  ["googleapis/release-please-action@", "token"],
  ["Dematom1/argocd-axi/.github/actions/merge-release@", "release-token"],
];
// Neither input scopes the token to this repository, and a schedule event need not name one.
const SCOPES = {
  "release-please.yml release-please": ["${{ github.repository_owner }}", "${{ github.event.repository.name }}"],
  "weekly-release.yml release": [undefined, undefined],
};

test("no workflow forwards secrets to a called workflow or reads them indirectly", () => {
  for (const workflow of workflows) {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      assert.equal(job.secrets, undefined, `${workflow.file} ${id} passes secrets to a called workflow`);
    }
    for (const text of strings(workflow)) {
      assert.doesNotMatch(text, /toJSON\(\s*secrets|secrets\s*(\[|\.\*)/i, workflow.file);
    }
  }
});

test("the release key is read only by pinned token steps in protected jobs, for a narrow token a named step uses", () => {
  const holders = [];
  for (const workflow of workflows) {
    const readsKey = (value) => strings(value).some((text) => /RELEASE_APP_PRIVATE_KEY/i.test(text));
    const { jobs, file, ...rest } = workflow;
    assert.ok(!readsKey(rest), `${file} reads the key outside a job step`);
    for (const [id, job] of Object.entries(jobs)) {
      const { steps = [], ...settings } = job;
      assert.ok(!readsKey(settings), `${file} ${id} reads the key outside a step`);
      for (const [index, step] of steps.entries()) {
        if (!readsKey(step)) continue;
        const where = `${file} ${id}`;
        holders.push(where);
        const { with: inputs, ...other } = step;
        const { "private-key": key, ...otherInputs } = inputs;
        const { "app-id": appId, owner, repositories, ...permissions } = otherInputs;
        assert.match(step.uses, PINNED_MINT, where);
        assert.equal(key, KEY, where);
        assert.ok(!readsKey(other) && !readsKey(otherInputs), `${where} reads the key twice`);
        assert.equal(appId, "${{ secrets.RELEASE_APP_ID }}", where);
        assert.deepEqual([owner, repositories], SCOPES[where], where);
        assert.deepEqual(permissions, { "permission-contents": "write", "permission-pull-requests": "write" }, where);
        assert.equal(job.environment, "trusted-main-automation", where);
        for (const event of Object.keys(workflow.on)) {
          assert.ok(["push", "schedule", "workflow_dispatch"].includes(event), `${file} can be triggered by ${event}`);
        }
        const token = `\${{ steps.${step.id}.outputs.token }}`;
        const user = steps.slice(index + 1).find((next) =>
          TOKEN_INPUTS.some(([action, input]) => next.uses?.startsWith(action) && next.with?.[input] === token));
        assert.ok(step.name && user?.name, `${where} needs a named token step and a named user`);
        for (const item of [job, step, user]) assert.equal(item["continue-on-error"], undefined, where);
      }
    }
  }
  assert.deepEqual(holders.sort(), ["release-please.yml release-please", "weekly-release.yml release"]);
});
