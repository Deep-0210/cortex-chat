const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { analyzeProjectForInit, generateProjectGuide } = require("../project-init");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-init-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(name, content) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  };
}

test("init guide cites inspected Next.js files without invented page descriptions", (t) => {
  const project = fixture(t);
  project.write("package.json", JSON.stringify({
    name: "reference-shop", description: "A small product catalog", version: "0.3.0",
    scripts: { test: "vitest run", build: "next build" },
    dependencies: { next: "15.0.0", react: "19.0.0" },
    devDependencies: { typescript: "5.0.0" }
  }));
  project.write("src/app/(store)/products/[id]/page.tsx", "export default function ProductPage() { return null; }\n");
  project.write("src/app/api/products/route.ts", "export async function GET() { return Response.json([]); }\n");
  project.write("src/components/ProductCard.tsx", `${"// detail\n".repeat(80)}export function ProductCard() { return null; }\n`);
  project.write("src/components/Private.tsx", "export const Private = 1;\n");
  project.write("tsconfig.json", '{"compilerOptions":{"strict":true,"paths":{"@/*":["src/*"]}}}');
  project.write("AGENTS.md", "Read source before editing.\n");
  project.write(".env", "SENTINEL_SECRET=should-not-appear\n");
  project.write(".config/setup.json", '{"token":"should-not-appear"}');

  const guide = generateProjectGuide(analyzeProjectForInit(project.root));
  assert.match(guide, /A small product catalog \(source: `package\.json`\)/);
  assert.match(guide, /page `\/products\/\[id\]` — `src\/app\/\(store\)\/products\/\[id\]\/page\.tsx`/);
  assert.match(guide, /API `\/api\/products` — `src\/app\/api\/products\/route\.ts`/);
  assert.match(guide, /`src\/components\/ProductCard\.tsx` — exports `ProductCard`/);
  assert.match(guide, /Import alias `@\/\*` → `src\/\*`/);
  assert.match(guide, /Existing project instructions: `AGENTS\.md`/);
  assert.doesNotMatch(guide, /SENTINEL_SECRET|should-not-appear|Radixweb|portfolio|hero presentation/i);
});

test("init guide adapts to a Python project without web assumptions", (t) => {
  const project = fixture(t);
  project.write("README.md", "# Worker\n\nProcesses queued jobs for the service.\n");
  project.write("requirements.txt", "requests==2.0\n");
  project.write("main.py", "def process_job():\n    return True\n");
  project.write("tests/test_main.py", "def test_process_job():\n    assert True\n");

  const guide = generateProjectGuide(analyzeProjectForInit(project.root));
  assert.match(guide, /Processes queued jobs for the service/);
  assert.match(guide, /Python — `requirements\.txt`/);
  assert.match(guide, /`main\.py`/);
  assert.match(guide, /1 test files found/);
  assert.doesNotMatch(guide, /Next\.js|React Server|Tailwind|npm run build/);
});

test("CLI init preserves an existing guide unless --force is given", (t) => {
  const project = fixture(t);
  project.write("package.json", '{"name":"fixture-app","scripts":{"test":"node --test"}}');
  project.write("cortex.md", "Custom project instructions\n");
  const cli = path.join(__dirname, "..", "cli.js");

  const first = spawnSync(process.execPath, [cli, "--dir", project.root, "--init"], { encoding: "utf8" });
  assert.equal(first.status, 1, first.stderr);
  assert.equal(fs.readFileSync(path.join(project.root, "cortex.md"), "utf8"), "Custom project instructions\n");

  project.write(".env", "");
  const second = spawnSync(process.execPath, [cli, "--dir", project.root, "--init", "--force"], {
    cwd: project.root, env: { ...process.env, OPENAI_API_KEY: "" }, encoding: "utf8"
  });
  assert.equal(second.status, 0, second.stderr);
  assert.match(fs.readFileSync(path.join(project.root, "cortex.md"), "utf8"), /# fixture-app project guide/);
});

test("workspace scan links scripts, routes, and local modules to the owning package", (t) => {
  const project = fixture(t);
  project.write("package.json", '{"name":"workspace","packageManager":"pnpm@9.0.0","workspaces":["apps/*"]}');
  project.write("apps/site/package.json", '{"name":"site","dependencies":{"next":"15.0.0"},"scripts":{"build":"next build"}}');
  project.write("apps/site/pages/index.tsx", 'import { Catalog } from "../catalog";\nexport default Catalog;\n');
  project.write("apps/site/catalog.ts", "export function Catalog() { return null; }\n");
  project.write("apps/site/app/homepage.tsx", "export default function Home() { return null; }\n");
  project.write("apps/site/src/pages/hidden.tsx", "export default function Hidden() { return null; }\n");
  project.write("apps/jobs/package.json", '{"name":"jobs","scripts":{"test":"node --test"}}');
  project.write("apps/jobs/app/page.tsx", "export default function Job() { return null; }\n");
  project.write("tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["src/*"],}, // alias\n "strict":true,}}');

  const cli = path.join(__dirname, "..", "cli.js");
  const run = spawnSync(process.execPath, [cli, "--dir", project.root, "--scan"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const guide = fs.readFileSync(path.join(project.root, "information.md"), "utf8");
  assert.match(guide, /pnpm run build.*apps\/site\/package\.json/);
  assert.match(guide, /pnpm run test.*apps\/jobs\/package\.json/);
  assert.match(guide, /page `\/` — `apps\/site\/pages\/index\.tsx`/);
  assert.match(guide, /index\.tsx`.*references `apps\/site\/catalog\.ts`/);
  assert.match(guide, /Import alias `@\/\*` → `src\/\*`/);
  assert.doesNotMatch(guide, /page `\/(?:hidden|home|index)`|page `\/`.*apps\/jobs/);
});

test("interactive scan preserves the resumed conversation", (t) => {
  const project = fixture(t);
  project.write("README.md", "# Example\n\nThis project processes invoices.\n");
  const previous = { id: "session_100", title: "Existing chat", history: [
    { role: "user", content: "Keep my prior message" },
    { role: "assistant", content: "Prior reply" }
  ] };
  project.write(".session/session_100.json", JSON.stringify(previous));
  const cli = path.join(__dirname, "..", "cli.js");
  const run = spawnSync(process.execPath, [cli, "--resume"], {
    encoding: "utf8", env: { ...process.env, WORKING_DIR: project.root }, input: "/scan\n/exit\n", timeout: 10000
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Wrote .*information\.md/);
  const saved = JSON.parse(fs.readFileSync(path.join(project.root, ".session/session_100.json"), "utf8"));
  assert.deepEqual(saved.history.slice(1), previous.history);
});
