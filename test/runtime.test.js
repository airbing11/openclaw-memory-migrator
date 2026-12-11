import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp, readFile, writeFile, mkdir, access, readdir, symlink, rename, rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import {
  auditRecords,
  createMemoryRecord,
  loadRecords,
  loadRecordsDetailed,
  normalizeTimestamp,
  portabilityErrors,
  preflightPaths,
  readMarkdown,
  renderMemoryCore,
  RunState,
  validateMemoryRecord,
  writeJsonl,
  writeMemoryCore,
} from "../lib/index.js";
import { main } from "../lib/cli.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");

async function temporaryDirectory() {
  return mkdtemp(join(tmpdir(), "openclaw-migrator-"));
}

function capture() {
  let value = "";
  return {
    stream: { write(chunk) { value += String(chunk); } },
    get value() { return value; },
  };
}

test("LanceDB Pro normalization strips recursive secrets and vectors with counts", async () => {
  const [record] = await loadRecords("lancedb-pro", [join(fixtures, "lancedb-pro.json")]);
  assert.equal(record.source_id, "7");
  assert.equal(record.text, "Remember   the hatch code");
  assert.equal(record.content_hash, createHash("sha256").update(record.text, "utf8").digest("hex"));
  assert.equal(record.timestamp, "2023-11-14T22:13:20.000Z");
  assert.equal(record.importance, 0.8);
  assert.deepEqual(record.metadata, { topic: "ops", nested: { safe: true } });
  assert.deepEqual(record.provenance.redactions, { secret_keys: 2, vector_keys: 2, total: 4 });
  assert.deepEqual(validateMemoryRecord(record), []);
  const serialized = JSON.stringify(record);
  for (const forbidden of ["embedding", "api_token", "password", "\"vector\""]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test("detailed loading reports per-input accounting and redaction totals", async () => {
  const loaded = await loadRecordsDetailed("lancedb-pro", [join(fixtures, "lancedb-pro.json")]);
  assert.equal(loaded.records.length, 1);
  assert.deepEqual(loaded.summary.totals, {
    inputs: 1,
    envelope_total: null,
    parsed: 1,
    accepted: 1,
    skipped: 0,
    rejected: 0,
    redactions: { secret_keys: 2, vector_keys: 2, total: 4 },
  });
  assert.equal(loaded.summary.inputs[0].accepted, 1);
  assert.deepEqual(await loadRecords("lancedb-pro", [join(fixtures, "lancedb-pro.json")]), loaded.records);

  const root = await temporaryDirectory();
  const markdown = join(root, "empty-section.md");
  await writeFile(markdown, "# Title\n\n## Empty\n\n## Kept\nvalue\n");
  const markdownLoaded = await loadRecordsDetailed("markdown", [markdown]);
  assert.equal(markdownLoaded.summary.totals.parsed, 3);
  assert.equal(markdownLoaded.summary.totals.accepted, 1);
  assert.equal(markdownLoaded.summary.totals.skipped, 2);
  assert.equal(markdownLoaded.records[0].text, "## Kept\n\nvalue");
  assert.equal(markdownLoaded.records[0].metadata.heading, "Kept");
  assert.equal(markdownLoaded.records[0].content_hash, createHash("sha256").update("## Kept\n\nvalue", "utf8").digest("hex"));
});

test("release fixture manifest hashes and record counts reconcile", async () => {
  const manifest = JSON.parse(await readFile(join(fixtures, "manifest.json"), "utf8"));
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.hash_normalization, "UTF-8 text with CRLF normalized to LF");
  for (const fixture of manifest.fixtures) {
    const path = join(fixtures, fixture.path);
    const normalized = (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
    assert.equal(createHash("sha256").update(normalized, "utf8").digest("hex"), fixture.sha256);
    assert.equal((await loadRecords(fixture.adapter, [path])).length, fixture.expected_records);
  }
});

test("LanceDB Pro rejects malformed metadata instead of dropping it silently", async () => {
  const root = await temporaryDirectory();
  const source = join(root, "bad-metadata.json");
  await writeFile(source, JSON.stringify({
    memories: [{ id: "bad", text: "keep me", scope: "global", metadata: "{not-json" }],
  }));
  await assert.rejects(loadRecords("lancedb-pro", [source]), /metadata is not valid JSON/);
});

test("official LanceDB beta requires scoped list-capture evidence", async () => {
  const records = await loadRecords("lancedb-official-list-beta", [join(fixtures, "official-manifest.json")]);
  assert.deepEqual(records.map((record) => record.text), ["one", "two"]);
  assert.equal(records[0].scope, "main");
  assert.equal(records[0].timestamp, "2023-11-14T22:13:20.000Z");
  const root = await temporaryDirectory();
  await assert.rejects(loadRecords("lancedb-official-list-beta", [root]), /explicit/);
  const unscoped = join(root, "unscoped.json");
  await writeFile(unscoped, '[{"id":"a","text":"one"}]');
  await assert.rejects(loadRecords("lancedb-official-list-beta", [unscoped]), /missing agentId/);
  const unknown = join(root, "unknown.json");
  await writeFile(unknown, '{"records":[{"id":"a","text":"one"}]}');
  await assert.rejects(loadRecords("lancedb-official-list-beta", [unknown]), /invalid official/);
});

test("LanceDB Pro rejects unknown and count-mismatched export envelopes", async () => {
  const root = await temporaryDirectory();
  const unknown = join(root, "unknown.json");
  await writeFile(unknown, '{"data":[{"id":"a","text":"one","scope":"global"}]}');
  await assert.rejects(loadRecords("lancedb-pro", [unknown]), /unknown memory-lancedb-pro/);
  const truncated = join(root, "truncated.json");
  await writeFile(truncated, JSON.stringify({
    version: "1.0",
    count: 2,
    memories: [{ id: "a", text: "one", scope: "global" }],
  }));
  await assert.rejects(loadRecords("lancedb-pro", [truncated]), /count does not match/);
});

test("Markdown and QMD preserve sections while redacting frontmatter", async () => {
  const records = await readMarkdown(join(fixtures, "notes.qmd"), { qmd: true });
  assert.equal(records.length, 2);
  assert.equal(records[0].source, "qmd-markdown");
  assert.equal(records[0].scope, "team");
  assert.equal(records[0].timestamp, "2026-09-08T00:00:00.000Z");
  assert.equal(records[0].text, "## First\n\nAlpha");
  assert.equal(records[1].text, "## Second\n\nBeta");
  assert.equal(records[0].metadata.heading, "First");
  assert.equal(records[0].content_hash, createHash("sha256").update(records[0].text, "utf8").digest("hex"));
  assert.notEqual(records[0].content_hash, createHash("sha256").update("First Alpha", "utf8").digest("hex"));
  assert.equal(records[0].provenance.redactions.secret_keys, 1);
  assert.equal(JSON.stringify(records[0]).includes("hidden"), false);
});

test("timestamp normalization supports seconds, milliseconds, dates, and invalid passthrough", () => {
  assert.equal(normalizeTimestamp(1_700_000_000), "2023-11-14T22:13:20.000Z");
  assert.equal(normalizeTimestamp(1_700_000_000_000), "2023-11-14T22:13:20.000Z");
  assert.equal(normalizeTimestamp("2026-09-08"), "2026-09-08T00:00:00.000Z");
  assert.equal(normalizeTimestamp("unknown"), "unknown");
});

test("audit is deterministic and bounds approximate comparisons", () => {
  const shared = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
  const records = [
    createMemoryRecord({ source: "x", source_id: "same", text: shared }),
    createMemoryRecord({ source: "x", source_id: "same", text: shared }),
    createMemoryRecord({ source: "x", text: `${shared}!` }),
    createMemoryRecord({ source: "x", source_id: "c", text: `${shared}?` }),
    createMemoryRecord({ source: "x", source_id: "z", text: "Entirely different material" }),
  ];
  const report = auditRecords(records, { approximateThreshold: 0.9, maxComparisons: 2 });
  assert.equal(report.missing_source_ids, 1);
  assert.deepEqual(report.duplicate_source_ids, ["same"]);
  assert.deepEqual(report.exact_text_duplicates, [[0, 1]]);
  assert.equal(report.approximate_comparisons.method, "token-jaccard-prefix-filter");
  assert.equal(report.approximate_comparisons.performed, 2);
  assert.equal(report.approximate_comparisons.truncated, true);
  assert.equal(report.approximate_comparisons.total_candidates, 5);
  assert.equal(report.approximate_comparisons.coverage, 0.4);
  assert.equal(report.approximate_comparisons.exhaustive_edit_distance, false);
  assert.match(report.approximate_comparisons.coverage_statement, /Incomplete token-Jaccard scan/);
  assert.ok(report.approximate_text_duplicates.every((hit) => hit.similarity < 1 && hit.complete_text === false));
  assert.deepEqual(report.completeness, {
    exact_audit_complete: true,
    approximate_audit_complete: false,
    exhaustive_edit_distance: false,
  });
  assert.deepEqual(report.coverage, { approximate_comparisons: 0.4 });
  assert.equal(report.warnings.length, 1);
  assert.deepEqual(report, auditRecords(records, { approximateThreshold: 0.9, maxComparisons: 2 }));
});

test("audit finishes a 1,533-record corpus and reports Jaccard coverage", () => {
  const records = Array.from({ length: 1_533 }, (_, index) => createMemoryRecord({
    source: "synthetic",
    source_id: String(index),
    text: `synthetic record ${index} unique-token-${index}`,
  }));
  const started = Date.now();
  const report = auditRecords(records);
  const elapsed = Date.now() - started;
  assert.equal(report.approximate_comparisons.pair_space, 1_174_278);
  assert.equal(report.approximate_comparisons.total_candidates, 0);
  assert.equal(report.approximate_comparisons.performed, 0);
  assert.equal(report.approximate_comparisons.coverage, 1);
  assert.equal(report.approximate_comparisons.truncated, false);
  assert.equal(report.approximate_comparisons.exhaustive_edit_distance, false);
  assert.equal(report.completeness.approximate_audit_complete, true);
  assert.match(report.approximate_comparisons.coverage_statement, /Complete token-Jaccard scan/);
  assert.match(report.approximate_comparisons.coverage_statement, /edit distance/);
  assert.equal(report.warnings.length, 0);
  assert.ok(elapsed < 10_000, `1533-record audit took ${elapsed}ms`);
});

test("JSONL writer emits canonical records", async () => {
  const root = await temporaryDirectory();
  const output = join(root, "records.jsonl");
  const records = [createMemoryRecord({ source: "x", source_id: "1", text: "hello" })];
  assert.equal(await writeJsonl(records, output), 1);
  const parsed = JSON.parse((await readFile(output, "utf8")).trim());
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.content_hash.length, 64);
  const [reloaded] = await loadRecords("canonical-v1", [output]);
  assert.deepEqual(reloaded, records[0]);
  await assert.rejects(writeJsonl(records, output), /EEXIST/);
  const tampered = { ...parsed, text: "changed after hashing" };
  await writeFile(output, `${JSON.stringify(tampered)}\n`);
  await assert.rejects(loadRecords("canonical-v1", [output]), /content_hash does not match/);
});

test("memory-core rendering creates durable and dated files without MEMORY.md", async () => {
  const root = await temporaryDirectory();
  const output = join(root, "staged-memory");
  const memory = join(root, "MEMORY.md");
  await writeFile(memory, "keep me\n");
  const records = [
    createMemoryRecord({ source: "x", category: "preference", text: "Use concise replies." }),
    createMemoryRecord({ source: "x", category: "daily", timestamp: "2026-09-08", text: "Shipped it." }),
    createMemoryRecord({
      source: "x",
      category: "fact",
      importance: 0.5,
      timestamp: "2026-09-08",
      text: "Observed during migration.",
    }),
  ];
  assert.deepEqual(Object.keys(renderMemoryCore(records)).sort(), ["2026-09-08.md", "durable.md"]);
  assert.deepEqual(await writeMemoryCore(records, output), ["2026-09-08.md", "durable.md"]);
  assert.match(await readFile(join(output, "durable.md"), "utf8"), /Use concise replies/);
  assert.match(await readFile(join(output, "2026-09-08.md"), "utf8"), /Shipped it/);
  assert.match(await readFile(join(output, "2026-09-08.md"), "utf8"), /Observed during migration/);
  assert.match(await readFile(join(output, "durable.md"), "utf8"), /content_hash/);
  assert.match(await readFile(join(output, "2026-09-08.md"), "utf8"), /source_id/);
  assert.equal(await readFile(memory, "utf8"), "keep me\n");
  assert.equal((await readdir(root)).some((name) => name.startsWith(".staged-memory.")), false);
  await assert.rejects(writeMemoryCore(records, output), /overwrite existing render output/);
  await assert.rejects(writeMemoryCore(records, join(root, "MEMORY.md")), /MEMORY\.md/);
});

test("interrupted render is unpublished, cleaned, and safely restartable", async () => {
  const root = await temporaryDirectory();
  const output = join(root, "interrupted-render");
  const records = [
    createMemoryRecord({ source: "x", category: "preference", text: "durable" }),
    createMemoryRecord({
      source: "x",
      category: "daily",
      timestamp: "2026-09-08",
      text: "daily",
    }),
  ];
  await assert.rejects(writeMemoryCore(records, output, {
    onFileWritten({ completed }) {
      if (completed === 1) throw new Error("simulated interruption");
    },
  }), /simulated interruption/);
  await assert.rejects(access(output));
  assert.equal((await readdir(root)).some((name) => name.startsWith(".interrupted-render.")), false);
  assert.deepEqual(await writeMemoryCore(records, output), ["2026-09-08.md", "durable.md"]);
  const markers = (await Promise.all(
    (await readdir(output)).map((name) => readFile(join(output, name), "utf8")),
  )).join("").match(/<!-- openclaw-memory-migrator /gu);
  assert.equal(markers.length, records.length);
});

test("render fails closed when an output ancestor changes during publication", async () => {
  const root = await temporaryDirectory();
  const parent = join(root, "parent");
  const displaced = join(root, "displaced-parent");
  const output = join(parent, "rendered");
  await mkdir(parent);
  const records = [createMemoryRecord({ source: "x", category: "preference", text: "safe" })];
  await assert.rejects(writeMemoryCore(records, output, {
    async onFileWritten() {
      await rename(parent, displaced);
      await mkdir(parent);
    },
  }), /output ancestor changed during write/);
  await assert.rejects(access(output));
  await rm(displaced, { recursive: true });
});

test("portability preflight detects colon, backslash, traversal, files, and MEMORY.md", async () => {
  assert.ok(portabilityErrors("bad:name.json").some((error) => error.includes("colon")));
  assert.ok(portabilityErrors("folder\\file.json").some((error) => error.includes("backslash")));
  assert.ok(portabilityErrors("../escape.json").some((error) => error.includes("traversal")));
  const root = await temporaryDirectory();
  const folder = join(root, "folder");
  await mkdir(folder);
  const errors = await preflightPaths([folder, join(root, "missing.json")], join(root, "MEMORY.md"));
  assert.ok(errors.some((error) => error.includes("explicit file")));
  assert.ok(errors.some((error) => error.includes("does not exist")));
  assert.ok(errors.some((error) => error.includes("MEMORY.md")));
});

test("preflight rejects symbolic-link inputs and render outputs", async (context) => {
  const root = await temporaryDirectory();
  const source = join(root, "source.json");
  const inputLink = join(root, "input-link.json");
  const outputTarget = join(root, "output-target");
  const outputLink = join(root, "output-link");
  const parentLink = join(root, "parent-link");
  const racedOutput = join(root, "raced-render");
  await writeFile(source, "[]");
  await mkdir(outputTarget);
  try {
    await symlink(source, inputLink, "file");
    await symlink(outputTarget, outputLink, "dir");
    await symlink(outputTarget, parentLink, "dir");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") {
      context.skip("symbolic links require additional privileges on this platform");
      return;
    }
    throw error;
  }
  const errors = await preflightPaths([inputLink], outputLink, { outputKind: "directory" });
  assert.ok(errors.some((error) => error.includes("input must not be a symbolic link")));
  assert.ok(errors.some((error) => error.includes("render output must not be a symbolic link")));
  const parentErrors = await preflightPaths([source], join(parentLink, "records.jsonl"));
  assert.ok(parentErrors.some((error) => error.includes("output parent must not be a symbolic link")));
  const records = [createMemoryRecord({ source: "x", category: "preference", text: "safe" })];
  await assert.rejects(writeMemoryCore(records, racedOutput, {
    async onFileWritten() {
      await symlink(outputTarget, racedOutput, "dir");
    },
  }), /render output appeared during write/);
  await assert.rejects(access(join(outputTarget, "durable.md")));
});

test("run-state persists atomically and approvals are one-use/action/run bound", async () => {
  const root = await temporaryDirectory();
  const path = join(root, "state.json");
  const state = await RunState.create(path, "run-1");
  const token = await state.issueApproval("normalize:/out.jsonl");
  const reloaded = await RunState.load(path);
  await assert.rejects(reloaded.consumeApproval("render:/out", token), /invalid/);
  await reloaded.consumeApproval("normalize:/out.jsonl", token);
  await assert.rejects(reloaded.consumeApproval("normalize:/out.jsonl", token), /invalid/);
  await reloaded.completeStep("normalize", { records: 2 });
  assert.equal((await RunState.load(path)).isComplete("normalize"), true);
  assert.equal((await readFile(path, "utf8")).includes(token), false);
});

test("CLI is dry-run by default and apply requires an exact approval", async () => {
  const root = await temporaryDirectory();
  const source = join(root, "input.json");
  const output = join(root, "canonical.jsonl");
  const statePath = join(root, "state.json");
  await writeFile(source, '[{"id":"1","text":"hello","scope":"global"}]');
  const args = ["normalize", "--adapter", "lancedb-pro", "--input", source, "--output", output];
  const stdout = capture();
  const stderr = capture();
  assert.equal(await main(args, { stdout: stdout.stream, stderr: stderr.stream }), 0);
  await assert.rejects(access(output));
  const dryRun = JSON.parse(stdout.value);
  const state = await RunState.create(statePath, "cli-run");
  const token = await state.issueApproval(dryRun.approval_action);
  const applied = capture();
  assert.equal(await main([...args, "--apply", "--state", statePath, "--approval", token], {
    stdout: applied.stream,
    stderr: stderr.stream,
  }), 0);
  assert.equal(JSON.parse((await readFile(output, "utf8")).trim()).schema_version, 1);
});

test("CLI exact totals and structured errors keep stdout clean", async () => {
  const root = await temporaryDirectory();
  const source = join(root, "input.json");
  const output = join(root, "canonical.jsonl");
  await writeFile(source, '[{"id":"1","text":"hello","scope":"global"}]');
  const stdout = capture();
  const stderr = capture();
  const code = await main([
    "normalize",
    "--adapter", "lancedb-pro",
    "--input", source,
    "--expected-total", "2",
    "--output", output,
    "--json-errors",
  ], { stdout: stdout.stream, stderr: stderr.stream });
  assert.equal(code, 2);
  assert.equal(stdout.value, "");
  assert.deepEqual(JSON.parse(stderr.value), {
    code: "COUNT_MISMATCH",
    message: "expected total 2, but accepted 1 records",
    next_action: "Re-export or provide the exact expected count from a trusted snapshot, then retry.",
    details: { expected_total: 2, accepted: 1 },
  });
  await assert.rejects(access(output));
});

test("CLI warns on truncated audit and strict mode exits 2", async () => {
  const root = await temporaryDirectory();
  const source = join(root, "input.json");
  const shared = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
  await writeFile(source, JSON.stringify([
    { id: "1", text: shared, scope: "global" },
    { id: "2", text: `${shared}!`, scope: "global" },
    { id: "3", text: `${shared}?`, scope: "global" },
  ]));
  const stdout = capture();
  const stderr = capture();
  const code = await main([
    "audit",
    "--adapter", "lancedb-pro",
    "--input", source,
    "--max-comparisons", "1",
    "--require-complete-approximate",
    "--json-errors",
  ], { stdout: stdout.stream, stderr: stderr.stream });
  assert.equal(code, 2);
  const report = JSON.parse(stdout.value);
  assert.equal(report.approximate_comparisons.truncated, true);
  assert.equal(report.approximate_comparisons.coverage, 0.333333);
  const messages = stderr.value.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(messages[0].code, "AUDIT_TRUNCATED_WARNING");
  assert.equal(messages[1].code, "AUDIT_INCOMPLETE");
});

test("CLI help and version are successful and side-effect free", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const [args, expected] of [
    [["--help"], null],
    [["--version"], `${version}\n`],
  ]) {
    const stdout = capture();
    const stderr = capture();
    assert.equal(await main(args, { stdout: stdout.stream, stderr: stderr.stream }), 0);
    if (expected === null) assert.match(stdout.value, /Usage: openclaw-memory-migrator/);
    else assert.equal(stdout.value, expected);
    assert.equal(stderr.value, "");
  }
});

test("CLI --dry-run is an explicit alias and conflicts with --apply", async () => {
  const root = await temporaryDirectory();
  const source = join(root, "input.json");
  const output = join(root, "canonical.jsonl");
  await writeFile(source, '[{"id":"1","text":"hello","scope":"global"}]');
  const stdout = capture();
  const stderr = capture();
  assert.equal(await main([
    "normalize",
    "--dry-run",
    "--adapter", "lancedb-pro",
    "--input", source,
    "--output", output,
  ], { stdout: stdout.stream, stderr: stderr.stream }), 0);
  const dryRun = JSON.parse(stdout.value);
  assert.equal(dryRun.dry_run, true);
  await assert.rejects(access(output));

  const conflict = capture();
  assert.equal(await main([
    "normalize",
    "--dry-run",
    "--apply",
    "--adapter", "lancedb-pro",
    "--input", source,
    "--output", output,
  ], { stdout: conflict.stream, stderr: conflict.stream }), 2);
  assert.match(conflict.value, /--dry-run conflicts with --apply/);
});

test("run-init and approve stay read-only until --apply", async () => {
  const root = await temporaryDirectory();
  const statePath = join(root, "state.json");
  const preview = capture();
  assert.equal(await main(["run-init", "--state", statePath], {
    stdout: preview.stream,
    stderr: capture().stream,
  }), 0);
  assert.equal(JSON.parse(preview.value).dry_run, true);
  assert.equal(JSON.parse(preview.value).writes, "none");
  await assert.rejects(access(statePath));

  const created = capture();
  assert.equal(await main(["run-init", "--apply", "--state", statePath], {
    stdout: created.stream,
    stderr: capture().stream,
  }), 0);
  assert.equal(typeof JSON.parse(created.value).run_id, "string");

  const approvalPreview = capture();
  assert.equal(await main([
    "approve", "--state", statePath, "--action", "normalize:/out.jsonl",
  ], { stdout: approvalPreview.stream, stderr: capture().stream }), 0);
  assert.equal(JSON.parse(approvalPreview.value).would_issue_one_use_approval, true);
  assert.equal((await readFile(statePath, "utf8")).includes("normalize:/out.jsonl"), false);

  const issued = capture();
  assert.equal(await main([
    "approve", "--apply", "--state", statePath, "--action", "normalize:/out.jsonl",
  ], { stdout: issued.stream, stderr: capture().stream }), 0);
  assert.match(issued.value.trim(), /^[^\s.]+\.[^\s]+$/);
  assert.equal((await readFile(statePath, "utf8")).includes("normalize:/out.jsonl"), true);
});
