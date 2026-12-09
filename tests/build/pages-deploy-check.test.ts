/**
 * scripts/pages-deploy-check.sh guards Panamerica Pages deploys. It is wired
 * into "npm run deploy" through the "predeploy" hook and runs again inside
 * scripts/pages-deploy.sh (the "deploy" script), which receives the arguments
 * npm forwards ("npm run deploy -- --commit-hash <sha>") and only then runs
 * wrangler.
 *
 * These tests run the guard scripts against temporary fixture directories.
 * They never run "npm run deploy" or "wrangler pages deploy". The wrapper is
 * exercised only with stub "wrangler" scripts that record their arguments and
 * exit. The wrapper copies live in the fixture's scripts/ directory, so the
 * wrapper's repo root (where it looks for node_modules/.bin/wrangler) is the
 * fixture, never this checkout.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const SCRIPT = join(ROOT, "scripts", "pages-deploy-check.sh");
const WRAPPER = join(ROOT, "scripts", "pages-deploy.sh");

// Variables that put the guard into "proof or test context" refusal.
const CONTEXT_VARS = ["CI", "NODE_ENV", "VITEST", "JEST", "JEST_WORKER_ID", "PROOF", "DEPLOY_DRY"];

type RunResult = { code: number | null; stdout: string; stderr: string };

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CONTEXT_VARS) delete env[key];
  return { ...env, ...extra };
}

function run(script: string, cwd: string, args: string[] = [], env: Record<string, string> = {}): RunResult {
  const result = spawnSync("bash", [script, ...args], { cwd, encoding: "utf8", env: cleanEnv(env) });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type FixtureOptions = {
  outFiles?: number; // total files under out/, counting index.html and partners/index.html
  index?: boolean;
  partners?: boolean;
  functions?: boolean;
  middleware?: boolean;
  packageName?: string | null;
};

/** A repo-root-like fixture. Defaults describe a normal, complete build. */
function fixture(opts: FixtureOptions = {}): string {
  const { outFiles = 330, index = true, partners = true, functions = true, middleware = true } = opts;
  const packageName = opts.packageName === undefined ? "panamerica-auto-rentals" : opts.packageName;
  const dir = tempDir("pages-deploy-check-");
  if (functions) {
    mkdirSync(join(dir, "functions"));
    if (middleware) writeFileSync(join(dir, "functions", "_middleware.ts"), "export {};\n");
  }
  if (packageName !== null) writeFileSync(join(dir, "package.json"), JSON.stringify({ name: packageName }));
  mkdirSync(join(dir, "out"));
  let written = 0;
  if (index) {
    writeFileSync(join(dir, "out", "index.html"), "<!doctype html>\n");
    written++;
  }
  if (partners) {
    mkdirSync(join(dir, "out", "partners"));
    writeFileSync(join(dir, "out", "partners", "index.html"), "<!doctype html>\n");
    written++;
  }
  mkdirSync(join(dir, "out", "_next"));
  for (let i = written; i < outFiles; i++) {
    writeFileSync(join(dir, "out", "_next", "chunk-" + i + ".js"), "//\n");
  }
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------- existing checks ----------

test("refuses to deploy from a directory outside the repo root", () => {
  const result = run(SCRIPT, tempDir("pages-deploy-check-empty-"));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /REFUSING to deploy: no functions\/ directory/);
});

test("refuses a directory that has functions/ but the wrong package name", () => {
  const result = run(SCRIPT, fixture({ packageName: "some-other-project" }));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /package\.json name is 'some-other-project'/);
});

test("refuses when functions/_middleware.ts is missing", () => {
  const result = run(SCRIPT, fixture({ middleware: false }));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /functions\/_middleware\.ts is missing/);
});

// ---------- build output ----------

test("refuses when out/ is missing", () => {
  const dir = fixture();
  rmSync(join(dir, "out"), { recursive: true, force: true });
  const result = run(SCRIPT, dir);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /no out\/ directory/);
});

test("refuses an empty out/ (the 2026-12-09 5:58 AM incident)", () => {
  const dir = fixture();
  rmSync(join(dir, "out"), { recursive: true, force: true });
  mkdirSync(join(dir, "out"));
  const result = run(SCRIPT, dir);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /out\/index\.html is missing/);
});

test("refuses when out/partners/index.html is missing", () => {
  const result = run(SCRIPT, fixture({ partners: false }));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /out\/partners\/index\.html is missing/);
});

test("refuses when out/ has fewer files than the minimum (200)", () => {
  const result = run(SCRIPT, fixture({ outFiles: 199 }));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /out\/ has only 199 files, fewer than the minimum of 200/);
});

test("passes with exactly the minimum number of files (200)", () => {
  const result = run(SCRIPT, fixture({ outFiles: 200 }));
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /pages-deploy-check: OK/);
});

test("happy path: complete build at the repo root passes", () => {
  const result = run(SCRIPT, fixture());
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /pages-deploy-check: OK/);
  assert.match(result.stdout, /out\/ with 330 files/);
});

// ---------- proof / test contexts ----------

for (const [key, value] of [
  ["CI", "true"],
  ["NODE_ENV", "test"],
  ["VITEST", "true"],
  ["JEST", "1"],
  ["JEST_WORKER_ID", "1"],
  ["PROOF", "1"],
  ["DEPLOY_DRY", "1"],
] as const) {
  test("refuses in a proof/test context: " + key + "=" + value, () => {
    const result = run(SCRIPT, fixture(), [], { [key]: value });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /REFUSING to deploy/);
    assert.match(result.stderr, new RegExp(key));
  });
}

test("NODE_ENV=production is not treated as a test context", () => {
  const result = run(SCRIPT, fixture(), [], { NODE_ENV: "production" });
  assert.equal(result.code, 0, result.stderr);
});

// ---------- help / version arguments ----------

for (const flag of ["--help", "-h", "--version", "-v"]) {
  test("refuses the help/version argument " + flag, () => {
    const result = run(SCRIPT, fixture(), [flag]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /asks for help or a version/);
  });
}

test("allows --commit-hash <sha> to pass the guard", () => {
  const result = run(SCRIPT, fixture(), ["--commit-hash", "0123abc"]);
  assert.equal(result.code, 0, result.stderr);
});

// ---------- wiring in package.json ----------

test("npm run deploy runs the guard first (predeploy) and through the wrapper (deploy)", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.equal(pkg.scripts.predeploy, "bash scripts/pages-deploy-check.sh");
  // The deploy script must be exactly one command so npm appends forwarded
  // arguments to the wrapper, not to a trailing "&& wrangler ..." command.
  assert.equal(pkg.scripts.deploy, "bash scripts/pages-deploy.sh");
  assert.ok(existsSync(WRAPPER), "scripts/pages-deploy.sh must exist");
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

// ---------- wrapper scripts/pages-deploy.sh with stub wranglers ----------
//
// The wrapper resolves wrangler only from <repo root>/node_modules/.bin, where
// the repo root is the parent of the wrapper's own scripts/ directory. Each
// wrapper fixture therefore gets its own copies of both scripts.

type WrapperFixture = {
  dir: string;
  wrapper: string;
  localLog: string;
  globalBin: string;
  globalLog: string;
};

function stubScript(log: string, label: string): string {
  return '#!/usr/bin/env bash\nprintf "' + label + ' %s\\n" "$*" >> "' + log + '"\nexit 0\n';
}

function wrapperFixture(opts: { local?: boolean; global?: boolean } = {}): WrapperFixture {
  const { local = true, global = true } = opts;
  const dir = fixture();
  mkdirSync(join(dir, "scripts"));
  copyFileSync(SCRIPT, join(dir, "scripts", "pages-deploy-check.sh"));
  copyFileSync(WRAPPER, join(dir, "scripts", "pages-deploy.sh"));

  const localLog = join(dir, "local-wrangler-calls.log");
  if (local) {
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    const stub = join(dir, "node_modules", ".bin", "wrangler");
    writeFileSync(stub, stubScript(localLog, "local"));
    chmodSync(stub, 0o755);
  }

  const globalBin = tempDir("pages-deploy-global-bin-");
  const globalLog = join(globalBin, "global-wrangler-calls.log");
  if (global) {
    const stub = join(globalBin, "wrangler");
    writeFileSync(stub, stubScript(globalLog, "global"));
    chmodSync(stub, 0o755);
  }
  return { dir, wrapper: join(dir, "scripts", "pages-deploy.sh"), localLog, globalBin, globalLog };
}

function runWrapper(fx: WrapperFixture, args: string[] = [], env: Record<string, string> = {}): RunResult {
  const base = cleanEnv(env);
  // The "global" stub is always first on PATH, so any PATH fallback would hit it.
  return run(fx.wrapper, fx.dir, args, { ...env, PATH: fx.globalBin + ":" + (base.PATH ?? "") });
}

test("wrapper does not run wrangler when a help/version argument is forwarded", () => {
  for (const flag of ["--version", "--help", "-h", "-v"]) {
    const fx = wrapperFixture();
    const result = runWrapper(fx, [flag]);
    assert.equal(result.code, 1, flag);
    assert.match(result.stderr, /asks for help or a version/);
    assert.equal(existsSync(fx.localLog), false, "local stub wrangler must not run for " + flag);
    assert.equal(existsSync(fx.globalLog), false, "global stub wrangler must not run for " + flag);
  }
});

test("wrapper does not run wrangler when out/ is empty", () => {
  const fx = wrapperFixture();
  rmSync(join(fx.dir, "out"), { recursive: true, force: true });
  mkdirSync(join(fx.dir, "out"));
  const result = runWrapper(fx);
  assert.equal(result.code, 1);
  assert.equal(existsSync(fx.localLog), false, "local stub wrangler must not run");
  assert.equal(existsSync(fx.globalLog), false, "global stub wrangler must not run");
});

test("wrapper does not run wrangler in a proof context", () => {
  const fx = wrapperFixture();
  const result = runWrapper(fx, [], { PROOF: "1" });
  assert.equal(result.code, 1);
  assert.equal(existsSync(fx.localLog), false, "local stub wrangler must not run");
  assert.equal(existsSync(fx.globalLog), false, "global stub wrangler must not run");
});

test("wrapper runs the local node_modules/.bin stub wrangler and forwards --commit-hash", () => {
  const fx = wrapperFixture({ local: true, global: true });
  const result = runWrapper(fx, ["--commit-hash", "0123abc"]);
  assert.equal(result.code, 0, result.stderr);
  const calls = readFileSync(fx.localLog, "utf8").trim().split("\n");
  assert.deepEqual(calls, ["local pages deploy out --project-name panamerica-site --branch main --commit-hash 0123abc"]);
  assert.equal(existsSync(fx.globalLog), false, "global stub wrangler on PATH must not be used");
});

test("wrapper refuses when only a global wrangler is on PATH and node_modules/.bin/wrangler is missing", () => {
  const fx = wrapperFixture({ local: false, global: true });
  const result = runWrapper(fx, ["--commit-hash", "0123abc"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /REFUSING to deploy: local wrangler not found/);
  assert.match(result.stderr, /node_modules\/\.bin\/wrangler/);
  assert.equal(existsSync(fx.globalLog), false, "global stub wrangler on PATH must not be used");
});

test("wrapper refuses when no wrangler exists locally or on PATH", () => {
  const fx = wrapperFixture({ local: false, global: false });
  const result = runWrapper(fx);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /REFUSING to deploy: local wrangler not found/);
});
