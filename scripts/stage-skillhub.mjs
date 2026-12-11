import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const publicDocs = [
  "docs/benchmark-methodology.md",
  "docs/compatibility-matrix-2026-11-11.md",
  "docs/dogfood-2026-09-18.md",
  "docs/faq.md",
  "docs/faq.zh-CN.md",
  "docs/recipes.md",
  "docs/recipes.zh-CN.md",
];
const allowedExtensions = new Set([".js", ".json", ".md"]);
const summary = "面向从第三方记忆后端迁回 OpenClaw memory-core 的用户。通过 dry-run、数量/ID/哈希对账、重复审计、可审阅 Markdown 暂存和回滚清单，在手工切槽前发现导出截断、scope 遗漏及召回风险。";

async function distributableFiles(root, directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await distributableFiles(root, path));
    else if (entry.isFile() && allowedExtensions.has(extname(entry.name))) {
      files.push(relative(root, path).replaceAll("\\", "/"));
    }
  }
  return files;
}

// Build the files and metadata for SkillHub locally. This never uploads.
export async function stageSkillHub(source, destination) {
  const { name, version } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const changelog = await readFile(join(source, "CHANGELOG.md"), "utf8");
  const [heading, ...lines] = (changelog.split(/^## /mu)[1] ?? "").split(/\r?\n/u);
  const releaseNotes = lines.join("\n").trim();
  if (heading.trim() !== version || !releaseNotes) throw new Error(`Missing release notes for ${version}`);
  const metadata = {
    slug: name,
    version,
    displayName: "OpenClaw Memory Migrator",
    summary,
    summaryZh: summary,
    description: summary,
    tags: ["openclaw", "memory", "migration", "backup", "audit"],
    license: "MIT",
    homepage: `https://github.com/airbing11/openclaw-memory-migrator/releases/tag/v${version}`,
    changelog: releaseNotes,
  };
  const files = [
    "SKILL.md", "README.md", "README.zh-CN.md", "CHANGELOG.md", "SECURITY.md", "package.json",
    ...publicDocs,
    ...(await Promise.all(
      ["bin", "lib", "schemas", "references", "examples"]
        .map((directory) => distributableFiles(source, join(source, directory))),
    )).flat(),
  ].sort();
  const skill = await readFile(join(source, "SKILL.md"), "utf8");
  const header = /^---(\r?\n)name: openclaw-memory-migrator\r?\n/u;
  if (!header.test(skill)) throw new Error("Missing Skill frontmatter");
  const publishedSkill = skill.replace(header, (match, newline) => {
    const fields = ["slug", "version", "displayName", "summary", "summaryZh", "license"];
    return match + fields.map((key) => `${key}: ${JSON.stringify(metadata[key])}${newline}`).join("");
  });

  await mkdir(destination);
  for (const file of files) {
    const target = join(destination, file);
    await mkdir(dirname(target), { recursive: true });
    if (file === "SKILL.md") await writeFile(target, publishedSkill);
    else await copyFile(join(source, file), target);
  }
  return { metadata, files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination) {
    process.stderr.write("Usage: node scripts/stage-skillhub.mjs <source> <new-staging-directory>\n");
    process.exitCode = 2;
  } else {
    const plan = await stageSkillHub(resolve(source), resolve(destination));
    console.log(JSON.stringify(plan, null, 2));
  }
}
