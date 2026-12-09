/**
 * scripts/pages-deploy-check.sh guards Panamerica Pages deploys. It is wired
 * into "npm run deploy" through the "predeploy" hook, so a deploy started with
 * "npm run deploy" cannot skip it. These tests prove it refuses to run outside
 * the repo root and refuses a package.json with the wrong name.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const SCRIPT = join(ROOT, "scripts", "pages-deploy-check.sh");

function runCheck(cwd: string) {
  const result = spawnSync("bash", [SCRIPT], { cwd, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("refuses to deploy from a directory outside the repo root", () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-deploy-check-"));
  try {
    const result = runCheck(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /REFUSING to deploy: no functions\/ directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses a directory that has functions/ but the wrong package name", () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-deploy-check-"));
  try {
    mkdirSync(join(dir, "functions"));
    writeFileSync(join(dir, "functions", "_middleware.ts"), "export {};\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "some-other-project" }));
    mkdirSync(join(dir, "out"));
    const result = runCheck(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /package\.json name is 'some-other-project'/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("passes at the repo root when out/ is present", () => {
  const out = join(ROOT, "out");
  const createdOut = !existsSync(out);
  if (createdOut) mkdirSync(out);
  try {
    const result = runCheck(ROOT);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /pages-deploy-check: OK/);
  } finally {
    if (createdOut) rmSync(out, { recursive: true, force: true });
  }
});

test("npm run deploy runs the guard first (predeploy hook)", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.equal(pkg.scripts.predeploy, "bash scripts/pages-deploy-check.sh");
  assert.equal(
    pkg.scripts.deploy,
    "wrangler pages deploy out --project-name panamerica-site --branch main",
  );
});

test("wrangler is a devDependency pinned to an exact version", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  const spec = pkg.devDependencies?.wrangler;
  assert.ok(spec, "package.json devDependencies must include wrangler so npm ci installs it");
  assert.match(spec, /^\d+\.\d+\.\d+$/, "wrangler must be pinned exactly, got '" + spec + "'");
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string; devDependencies?: Record<string, string> }>;
  };
  assert.equal(lock.packages[""].devDependencies?.wrangler, spec);
  assert.equal(lock.packages["node_modules/wrangler"]?.version, spec);
});
