/* Chronofold sanity linter — zero dependencies.
 * - node --check for every .js file (skipping .git, node_modules, data)
 * - JSON.parse for every .json file
 * - index.html: must contain </html>, every local <script src> must exist
 * - .css files: balanced braces
 * Prints "LINT OK" or one line per problem; exit 1 on any problem.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules", "data"]);

const problems = [];

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function walk(dir, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    problems.push(`${rel(dir)}: cannot read directory (${err.message})`);
    return files;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, files);
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function checkJs(file) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.error) {
    problems.push(`${rel(file)}: could not run node --check (${res.error.message})`);
  } else if (res.status !== 0) {
    const detail = `${res.stderr || ""}${res.stdout || ""}`.trim().split("\n").slice(0, 4).join(" | ");
    problems.push(`${rel(file)}: syntax error (node --check) — ${detail || "non-zero exit"}`);
  }
}

function checkJson(file) {
  try {
    JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    problems.push(`${rel(file)}: invalid JSON — ${err.message}`);
  }
}

function checkCss(file) {
  const text = fs.readFileSync(file, "utf8");
  const open = (text.match(/\{/g) || []).length;
  const close = (text.match(/\}/g) || []).length;
  if (open !== close) {
    problems.push(`${rel(file)}: unbalanced braces (${open} open / ${close} close)`);
  }
}

function checkIndexHtml() {
  const file = path.join(ROOT, "index.html");
  if (!fs.existsSync(file)) {
    problems.push("index.html: missing");
    return;
  }
  const html = fs.readFileSync(file, "utf8");

  if (!html.includes("</html>")) {
    problems.push("index.html: missing closing </html> tag");
  }

  const srcRe = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = srcRe.exec(html)) !== null) {
    const src = match[1].trim();
    if (!src) continue;
    if (/^(https?:)?\/\//i.test(src) || /^data:/i.test(src)) continue; // remote or data URI
    const local = src.replace(/^\.\//, "").split(/[?#]/)[0];
    const target = path.join(ROOT, local);
    if (!fs.existsSync(target)) {
      problems.push(`index.html: referenced script "${src}" not found on disk`);
    }
  }
}

const files = walk(ROOT);
let jsCount = 0;
let jsonCount = 0;
let cssCount = 0;

for (const file of files) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".js") {
    jsCount++;
    checkJs(file);
  } else if (ext === ".json") {
    jsonCount++;
    checkJson(file);
  } else if (ext === ".css") {
    cssCount++;
    checkCss(file);
  }
}

checkIndexHtml();

if (problems.length > 0) {
  for (const problem of problems) {
    console.log(`LINT PROBLEM: ${problem}`);
  }
  console.log(`LINT FAILED (${problems.length} problem${problems.length === 1 ? "" : "s"})`);
  process.exit(1);
}

console.log(
  `LINT OK (${jsCount} js, ${jsonCount} json, ${cssCount} css, index.html checked)`
);
