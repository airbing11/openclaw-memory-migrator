import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import {
  approximateSimilarity,
  auditRecords,
  createMemoryRecord,
  loadRecords,
  loadRecordsDetailed,
  renderMemoryCore,
  RunState,
} from "../lib/index.js";
import { main } from "../lib/cli.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const fixtures = join(here, "fixtures");

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function capture() {
  let value = "";
  return {
    stream: { write(chunk) { value += String(chunk); } },
    get value() { return value; },
  };
}

test("canonical text keeps internal whitespace and hashes that body", () => {
  const text = "alpha  beta\n\ngamma";
  const record = createMemoryRecord({ source: "x", text: ` \r\n${text}\r\n ` });
  const collapsed = "alpha beta gamma";
  assert.equal(record.text, text);
  assert.equal(record.content_hash, sha256(text));
  assert.notEqual(record.content_hash, sha256(collapsed));
});

test("markdown fixture keeps headings, fences, and hashes the canonical body", async () => {
  const path = join(fixtures, "markdown-fidelity.md");
  const loaded = await loadRecordsDetailed("markdown", [path]);
  assert.equal(loaded.summary.totals.parsed, 3);
  assert.equal(loaded.summary.totals.accepted, 1);
  assert.equal(loaded.summary.totals.skipped, 2);
  const [record] = loaded.records;
  assert.equal(record.metadata.heading, "Kept");
  assert.equal(record.text, [
    "## Kept",
    "",
    "alpha  beta",
    "",
    "gamma",
    "",
    "```",
    "## looks like a heading",
    "still fenced",
    "```",
    "",
    "after fence",
  ].join("\n"));
  assert.equal(record.content_hash, sha256(record.text));
  assert.equal(record.text.includes("Kept alpha"), false);
  assert.equal(record.text.split("## looks like a heading").length, 2);
  assert.equal(JSON.stringify(record).includes("hidden-token"), false);
  const rendered = renderMemoryCore([record]);
  const daily = rendered["2026-09-08.md"];
  assert.match(daily, /alpha {2}beta/);
  assert.match(daily, /## looks like a heading/);
  assert.equal(daily.includes("Kept alpha"), false);
});

test("CRLF markdown matches the LF canonical hash", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-migrator-"));
  const lf = join(directory, "lf.md");
  const crlf = join(directory, "crlf.md");
  const body = "# Title\n\n## Kept\n\nalpha  beta\n";
  await writeFile(lf, body);
  await writeFile(crlf, body.replaceAll("\n", "\r\n"));
  const [left] = await loadRecords("markdown", [lf]);
  const [right] = await loadRecords("markdown", [crlf]);
  assert.equal(left.text, right.text);
  assert.equal(left.content_hash, right.content_hash);
  assert.match(left.text, /## Kept\n\nalpha {2}beta/);
});

test("markdown dry-run reports the canonical record and apply persists its hash", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-migrator-"));
  const source = join(fixtures, "markdown-fidelity.md");
  const output = join(directory, "canonical.jsonl");
  const statePath = join(directory, "state.json");
  const stdout = capture();
  const stderr = capture();
  assert.equal(await main([
    "normalize",
    "--dry-run",
    "--adapter", "markdown",
    "--input", source,
    "--output", output,
  ], { stdout: stdout.stream, stderr: stderr.stream }), 0);
  const dryRun = JSON.parse(stdout.value);
  assert.equal(dryRun.dry_run, true);
  assert.equal(dryRun.records, 1);
  await assert.rejects(access(output));

  const state = await RunState.create(statePath, "markdown-fidelity");
  const token = await state.issueApproval(dryRun.approval_action);
  const applied = capture();
  assert.equal(await main([
    "normalize",
    "--apply",
    "--adapter", "markdown",
    "--input", source,
    "--output", output,
    "--state", statePath,
    "--approval", token,
  ], { stdout: applied.stream, stderr: stderr.stream }), 0);
  const stored = JSON.parse((await readFile(output, "utf8")).trim());
  assert.equal(stored.text, (await loadRecords("markdown", [source]))[0].text);
  assert.equal(stored.content_hash, sha256(stored.text));
  assert.notEqual(stored.content_hash, sha256(stored.text.replace(/\s+/gu, " ")));
});

test("a shared 10k prefix is not an exact approximate match", () => {
  const prefix = "a".repeat(10_000);
  const left = `${prefix}LEFT`;
  const right = `${prefix}RIGHT`;
  const scored = approximateSimilarity(left, right);
  assert.equal(scored.complete_text, false);
  assert.ok(scored.similarity < 1);
  const records = [
    createMemoryRecord({ source: "x", text: left }),
    createMemoryRecord({ source: "x", text: right }),
  ];
  const report = auditRecords(records, { approximateThreshold: 0, maxTextLength: 10_000 });
  assert.equal(report.exact_text_duplicates.length, 0);
  assert.equal(report.approximate_text_duplicates.length, 1);
  assert.ok(report.approximate_text_duplicates[0].similarity < 1);
  assert.equal(report.approximate_text_duplicates[0].complete_text, false);
  const identical = approximateSimilarity(left, left.toLowerCase());
  assert.equal(identical.similarity, 1);
  assert.equal(identical.complete_text, true);
});

test("help, skill, and recipes keep production cutover manual", async () => {
  const stdout = capture();
  assert.equal(await main(["--help"], { stdout: stdout.stream, stderr: capture().stream }), 0);
  assert.match(stdout.value, /Production cutover is not automated/);
  assert.match(stdout.value, /plugins\.slots\.memory/);
  assert.equal(stdout.value.includes("cutover command"), false);
  const skill = await readFile(join(root, "SKILL.md"), "utf8");
  const recipes = await readFile(join(root, "docs", "recipes.md"), "utf8");
  const recipesZh = await readFile(join(root, "docs", "recipes.zh-CN.md"), "utf8");
  for (const document of [skill, recipes, recipesZh]) {
    assert.match(document, /not automated|不会自动执行/u);
    assert.match(document, /plugins\.slots\.memory/);
  }
  assert.match(skill, /manual operator checklist|Manual production cutover/u);
  assert.equal(skill.includes("APPROVE CUTOVER"), false);
  assert.equal(skill.includes("APPROVE ROLLBACK"), false);
  assert.equal(skill.includes("APPROVE PROMOTION"), false);
  assert.equal(skill.includes("APPROVE RETIRE"), false);
});
