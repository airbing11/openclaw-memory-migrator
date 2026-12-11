import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageSkillHub } from "./stage-skillhub.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
assert.equal(lock.version, manifest.version);
assert.equal(lock.packages[""].version, manifest.version);

async function javascriptFiles(path) {
  const result = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) result.push(...await javascriptFiles(child));
    else if (entry.isFile() && entry.name.endsWith(".js")) result.push(child);
  }
  return result;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function verifyDistribution(directory, cwd, label) {
  const packagedManifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  assert.equal(packagedManifest.version, manifest.version, `${label} package version`);
  const version = execFileSync(process.execPath, [
    join(directory, "bin/openclaw-memory-migrator.js"), "--version",
  ], { cwd, encoding: "utf8" }).trim();
  assert.equal(version, manifest.version, `${label} CLI version`);

  const sourceFiles = (await Promise.all(
    ["bin", "lib", "examples"].map((subdir) => javascriptFiles(join(root, subdir))),
  )).flat();
  for (const sourcePath of sourceFiles) {
    const packagePath = join(directory, relative(root, sourcePath));
    const [source, packaged] = await Promise.all([readFile(sourcePath), readFile(packagePath)]);
    if (digest(source) !== digest(packaged)) {
      throw new Error(`packaged JavaScript differs from repository source: ${relative(root, sourcePath)}`);
    }
    const text = source.toString("utf8");
    if (text.split(/\r?\n/u).length < 3 || text.split(/\r?\n/u).some((line) => line.length > 500)) {
      throw new Error(`JavaScript source is not reviewable: ${relative(root, sourcePath)}`);
    }
  }
  for (const path of [
    "examples/lancedb-pro.json",
    "README.md", "README.zh-CN.md",
    "docs/faq.md", "docs/faq.zh-CN.md", "docs/recipes.md", "docs/recipes.zh-CN.md",
    "references/compatibility.md", "references/operations.md",
  ]) {
    assert.equal(digest(await readFile(join(directory, path))), digest(await readFile(join(root, path))), path);
  }
  const skill = await readFile(join(directory, "SKILL.md"), "utf8");
  assert.ok(skill.includes("node examples/quickstart.js"), `${label} Skill quick start`);
  const smoke = JSON.parse(execFileSync(process.execPath, [join(directory, "examples/quickstart.js")], {
    cwd,
    encoding: "utf8",
  }));
  assert.deepEqual(smoke, {
    preflight: "ok",
    normalized_records: 2,
    audited_records: 2,
    rendered_files: ["2026-01-02.md", "durable.md"],
    writes: "none",
  }, `${label} quick start`);
  process.stdout.write(`${label}: verified ${version}, ${sourceFiles.length} unchanged JS files, and no-write quick start\n`);
}

async function verifyNpmPackage(temporary) {
  const npmArguments = ["pack", "--json", "--pack-destination", temporary];
  const npmExecutable = process.env.npm_execpath ? process.execPath : "npm";
  const packed = JSON.parse(execFileSync(
    npmExecutable,
    process.env.npm_execpath ? [process.env.npm_execpath, ...npmArguments] : npmArguments,
    { cwd: root, encoding: "utf8" },
  ));
  if (!Array.isArray(packed) || packed.length !== 1 || !packed[0].filename) {
    throw new Error("npm pack did not return exactly one package");
  }

  const archive = join(temporary, basename(packed[0].filename));
  const extracted = join(temporary, "extracted");
  await mkdir(extracted);
  execFileSync("tar", ["-xf", archive, "-C", extracted], { cwd: root, stdio: "pipe" });

  const directory = join(extracted, "package");
  await verifyDistribution(directory, temporary, "GitHub tarball");
  const skillHubDirectory = join(temporary, "skillhub");
  const plan = await stageSkillHub(directory, skillHubDirectory);
  assert.equal(plan.metadata.version, manifest.version);
  assert.ok(plan.metadata.homepage.endsWith(`/v${manifest.version}`));
  const skill = await readFile(join(skillHubDirectory, "SKILL.md"), "utf8");
  assert.ok(skill.split(/\r?\n/u).includes(`version: "${manifest.version}"`));
  await verifyDistribution(skillHubDirectory, temporary, "SkillHub staging");
}

const temporary = await mkdtemp(join(tmpdir(), "openclaw-migrator-package-"));
try {
  if (process.argv[2]) await verifyDistribution(resolve(process.argv[2]), temporary, "Skill distribution");
  else await verifyNpmPackage(temporary);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
