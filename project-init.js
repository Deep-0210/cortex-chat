const fs = require("node:fs");
const path = require("node:path");

const IGNORED_DIRS = new Set([
  ".git", ".session", ".sessions", ".config", ".aws", ".ssh", "node_modules",
  ".next", ".nuxt", ".svelte-kit", ".venv", "venv", "__pycache__",
  "dist", "build", "coverage", "target", "vendor", ".turbo", ".cache"
]);
const TEXT_EXTENSIONS = new Set([
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".jsonc",
  ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php",
  ".css", ".scss", ".html", ".vue", ".svelte", ".md", ".mdx",
  ".toml", ".yaml", ".yml", ".sh", ".ps1", ".sql", ".xml"
]);
const SOURCE_EXTENSIONS = new Set([
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".py", ".go",
  ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".vue", ".svelte"
]);
const MAX_FILES = 3000;
const MAX_READ_BYTES = 256 * 1024;
const MAX_PROJECT_BYTES = 32 * 1024 * 1024;
const PROJECT_FILES = new Set([
  "Dockerfile", "Makefile", "go.mod", "requirements.txt", ".gitignore",
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  ".eslintrc", ".editorconfig", ".prettierrc"
]);
const LOCKFILES = {
  "package-lock.json": "npm", "npm-shrinkwrap.json": "npm", "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn", "bun.lock": "bun", "bun.lockb": "bun"
};

function isPrivateFile(name) {
  const lower = name.toLowerCase();
  return lower === ".env" || (lower.startsWith(".env.") && lower !== ".env.example") ||
    /\.(pem|key|p12|pfx|sqlite|db)$/.test(lower) ||
    ["credentials", "credentials.json", "secrets.json", ".npmrc", ".pypirc", "id_rsa", "id_ed25519"].includes(lower);
}

function cleanInline(value) {
  return String(value ?? "").replace(/[\r\n|`]+/g, " ").replace(/\s+/g, " ").trim();
}

function inlineCode(value) {
  const longestRun = Math.max(0, ...(value.match(/`+/g) || []).map((run) => run.length));
  const delimiter = "`".repeat(longestRun + 1);
  const text = value.replace(/\r?\n/g, " ");
  return longestRun ? `${delimiter} ${text} ${delimiter}` : `${delimiter}${text}${delimiter}`;
}

function firstReadmeParagraph(content) {
  const lines = content.split(/\r?\n/);
  const paragraph = [];
  let fence = "";
  for (const line of lines) {
    const trimmed = line.trim();
    const marker = trimmed.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (marker) {
      if (paragraph.length) break;
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    if (!trimmed || /^#|^>|^!\[|^\[!\[|^---+$/.test(trimmed)) {
      if (paragraph.length) break;
      continue;
    }
    if (/^[-*] |^\d+\. /.test(trimmed)) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(trimmed);
    if (paragraph.join(" ").length > 300) break;
  }
  return cleanInline(paragraph.join(" ")).slice(0, 300);
}

function extractExports(file) {
  const body = file.content || "";
  const names = new Set();
  const ext = path.extname(file.path);
  let regex;
  if ([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"].includes(ext)) {
    regex = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)|^\s*exports\.([A-Za-z_$][\w$]*)\s*=/gm;
  } else if (ext === ".py") {
    regex = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm;
  } else if (ext === ".go") {
    regex = /^func\s+(?:\([^)]*\)\s+)?([A-Z]\w*)/gm;
  } else if (ext === ".rs") {
    regex = /\bpub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/g;
  } else {
    return [];
  }
  for (const match of body.matchAll(regex)) {
    names.add(match[1] || match[2]);
    if (names.size >= 8) break;
  }
  if ([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"].includes(ext)) {
    const commonJs = body.match(/^\s*module\.exports\s*=\s*\{([^}]+)\}/m);
    if (commonJs) {
      for (const member of commonJs[1].split(",")) {
        const name = member.trim().split(":")[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
        if (names.size >= 8) break;
      }
    }
  }
  return [...names];
}

function extractFunctions(file) {
  const ext = path.extname(file.path);
  const regex = ext === ".py"
    ? /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm
    : /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm;
  return [...new Set([...file.content.matchAll(regex)].map((match) => match[1]))];
}

function routeFromFile(filePath, relativePath, roots) {
  const match = relativePath.match(/^(src\/app|app)\/(.*\/)?(page|route)\.(?:js|jsx|ts|tsx)$/);
  if (match) {
    if (match[1] !== roots.app) return null;
    const segments = (match[2] || "").split("/").filter(Boolean);
    if (segments.some((part) => part.startsWith("_") || /^\((?:\.|\.\.)\)/.test(part))) return null;
    const urlSegments = segments.filter((part) => !/^\(.*\)$/.test(part) && !part.startsWith("@"));
    return { route: "/" + urlSegments.join("/"), kind: match[3] === "route" ? "API" : "page", file: filePath };
  }
  const page = relativePath.match(/^(src\/pages|pages)\/(.+)\.(?:js|jsx|ts|tsx)$/);
  if (!page || page[1] !== roots.pages || /^_(app|document|error)$|\.d$/.test(page[2])) return null;
  const route = page[2].replace(/(?:^|\/)index$/, "");
  return { route: "/" + route, kind: page[2].startsWith("api/") ? "API" : "page", file: filePath };
}

function packageManagerFor(manifest, filePaths, fallback = "npm") {
  const declared = manifest.data.packageManager?.match?.(/^(npm|pnpm|yarn|bun)@/)?.[1];
  if (declared) return declared;
  const managers = new Set(Object.entries(LOCKFILES)
    .filter(([file]) => filePaths.has(path.posix.join(manifest.dir, file)))
    .map(([, manager]) => manager));
  return managers.size === 1 ? [...managers][0] : fallback;
}

function getManifest(file) {
  try {
    const data = JSON.parse(file.content.replace(/^\uFEFF/, ""));
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return { path: file.path, dir: path.posix.dirname(file.path), data };
    }
  } catch {}
  return null;
}

function parseJsonConfig(content) {
  const token = /"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
  const withoutComments = content.replace(/^\uFEFF/, "").replace(token, (value) => value[0] === "/" ? " " : value);
  return JSON.parse(withoutComments.replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g,
    (value) => value === "," ? "" : value));
}

function localImports(file, byPath) {
  if (!/\.[cm]?[jt]sx?$/.test(file.path)) return [];
  const references = /^[ \t]*(?:(?:import|export)\b[^"'\n;]*?(?:\bfrom\s*)?|(?:const|let|var)\b[^\n;]*?=\s*require\(\s*)["'](\.{1,2}\/[^"'\r\n]+)["']/gm;
  const found = new Set();
  const extensions = [".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".json", ".css"];
  for (const match of file.content.matchAll(references)) {
    const base = path.posix.join(path.posix.dirname(file.path), match[1]);
    const candidates = [base, ...extensions.map((ext) => base + ext), ...extensions.map((ext) => `${base}/index${ext}`)];
    const resolved = candidates.find((candidate) => byPath.has(candidate));
    if (resolved) found.add(resolved);
    if (found.size >= 6) break;
  }
  return [...found];
}

function analyzeProjectForInit(projectDir) {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Project directory does not exist: ${root}`);
  }

  const files = [];
  const filePaths = new Set();
  const directoryPaths = new Set();
  const skipped = { private: 0, large: 0, unreadable: 0, budget: 0, limit: false };
  let bytesRead = 0;
  const directories = [root];
  for (let index = 0; index < directories.length && !skipped.limit; index++) {
    const dir = directories[index];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      skipped.unreadable++;
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name.toLowerCase())) {
          directories.push(fullPath);
          directoryPaths.add(path.relative(root, fullPath).replace(/\\/g, "/"));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (["cortex.md", "information.md"].includes(entry.name.toLowerCase())) continue;
      if (isPrivateFile(entry.name)) { skipped.private++; continue; }
      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXTENSIONS.has(ext) && !PROJECT_FILES.has(entry.name)) continue;
      const relativePath = path.relative(root, fullPath).replace(/\\/g, "/");
      filePaths.add(relativePath);
      if (Object.hasOwn(LOCKFILES, entry.name)) continue;
      if (files.length >= MAX_FILES) { skipped.limit = true; break; }
      try {
        const size = fs.statSync(fullPath).size;
        if (size > MAX_READ_BYTES) { skipped.large++; continue; }
        if (bytesRead + size > MAX_PROJECT_BYTES) { skipped.budget++; continue; }
        const content = fs.readFileSync(fullPath, "utf8");
        bytesRead += size;
        if (content.includes("\0")) continue;
        files.push({ path: relativePath, content, size });
      } catch {
        skipped.unreadable++;
      }
    }
  }
  if (files.length === 0) throw new Error(`No readable project files found in ${root}.`);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const manifests = files.filter((file) => path.posix.basename(file.path) === "package.json").map(getManifest).filter(Boolean);
  const rootManifest = manifests.find((manifest) => manifest.dir === ".");
  const pkg = rootManifest?.data;
  const manager = packageManagerFor(rootManifest || { dir: ".", data: {} }, filePaths);
  const readme = files.find((file) => /^readme\.md$/i.test(file.path));
  const packageDescription = cleanInline(pkg?.description);
  const description = packageDescription || (readme && firstReadmeParagraph(readme.content)) || "";
  const descriptionSource = packageDescription ? "package.json" : readme?.path;
  const stack = [];
  const declaredStacks = { next: "Next.js", react: "React", vue: "Vue", nuxt: "Nuxt", svelte: "Svelte",
    "@sveltejs/kit": "SvelteKit", express: "Express", fastify: "Fastify", vite: "Vite",
    typescript: "TypeScript", tailwindcss: "Tailwind CSS" };
  const nextRoots = new Map();
  const commands = [];
  const entrypoints = [];
  for (const manifest of manifests) {
    const { data, dir } = manifest;
    const deps = { ...data.dependencies, ...data.devDependencies, ...data.peerDependencies };
    for (const [dependency, label] of Object.entries(declaredStacks)) {
      if (typeof deps[dependency] === "string" && !stack.some((entry) => entry.name === label)) {
        stack.push({ name: label, evidence: `${manifest.path} (${dependency}: ${deps[dependency]})` });
      }
    }
    if (deps.next || ["js", "ts", "mjs"].some((ext) => byPath.has(path.posix.join(dir, `next.config.${ext}`)))) {
      nextRoots.set(dir, Object.fromEntries(["app", "pages"].map((router) => [
        router, directoryPaths.has(path.posix.join(dir, router)) ? router : `src/${router}`
      ])));
    }
    const runner = packageManagerFor(manifest, filePaths, manager);
    for (const [script, command] of Object.entries(data.scripts || {})) {
      if (typeof command === "string") commands.push({ manifest: manifest.path, runner, script, command });
    }
    const binaries = typeof data.bin === "string" ? [data.bin] : Object.values(data.bin || {});
    for (const entry of [data.main, ...binaries]) {
      if (typeof entry !== "string") continue;
      const resolved = path.posix.join(dir, entry);
      if (byPath.has(resolved) && !entrypoints.includes(resolved)) entrypoints.push(resolved);
    }
  }
  if (!rootManifest && files.some((file) => /^next\.config\.(?:js|ts|mjs)$/.test(file.path))) {
    nextRoots.set(".", {
      app: directoryPaths.has("app") ? "app" : "src/app",
      pages: directoryPaths.has("pages") ? "pages" : "src/pages"
    });
  }
  for (const [manifest, label] of [["pyproject.toml", "Python"], ["requirements.txt", "Python"], ["Cargo.toml", "Rust"], ["go.mod", "Go"]]) {
    if (byPath.has(manifest) && !stack.some((item) => item.name === label)) stack.push({ name: label, evidence: manifest });
  }
  const manifestDirs = new Set(manifests.map((manifest) => manifest.dir));
  const routes = [];
  for (const file of files) {
    let dir = path.posix.dirname(file.path);
    while (dir !== "." && !manifestDirs.has(dir)) dir = path.posix.dirname(dir);
    const roots = nextRoots.get(dir);
    if (!roots) continue;
    const route = routeFromFile(file.path, path.posix.relative(dir, file.path), roots);
    if (route) routes.push(route);
  }
  routes.sort((a, b) => a.route.localeCompare(b.route) || a.file.localeCompare(b.file));
  const tests = files.filter((file) => /(^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[^.]+$|^test_.*\.py$/.test(file.path));
  const testPaths = new Set(tests.map((file) => file.path));
  const sourceFiles = files.filter((file) => SOURCE_EXTENSIONS.has(path.extname(file.path).toLowerCase()) && !testPaths.has(file.path));
  const modules = sourceFiles.map((file) => ({
    path: file.path,
    exports: extractExports(file),
    functions: extractFunctions(file),
    imports: localImports(file, byPath)
  }));
  const topDirs = [...new Set(files.filter((file) => file.path.includes("/")).map((file) => file.path.split("/")[0]))].sort();
  const cliCommands = [...new Set(sourceFiles.flatMap((file) =>
    [...file.content.matchAll(/\bcase\s+["'](\/[a-z][\w-]*)["']\s*:/g)].map((match) => match[1])
  ))].sort();
  const environmentVariables = [...new Set(sourceFiles.flatMap((file) =>
    [...file.content.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]*)/g)].map((match) => match[1])
  ))].sort();
  const readmeSections = readme ? [...readme.content.matchAll(/^#{2,3}\s+(.+)$/gm)].map((match) => cleanInline(match[1])).slice(0, 15) : [];
  for (const candidate of ["src/index.ts", "src/index.js", "index.js", "main.py", "app.py", "src/main.rs", "main.go"] ) {
    if (byPath.has(candidate) && !entrypoints.includes(candidate)) entrypoints.push(candidate);
  }
  const sourceSections = entrypoints.flatMap((entry) => {
    const file = byPath.get(entry);
    if (!file) return [];
    const sourceLines = file.content.split(/\r?\n/);
    const sections = [];
    for (let i = 1; i < sourceLines.length - 1; i++) {
      const match = sourceLines[i].match(/^\s*\/\/\s*\d+[a-z]?\.\s+(.+)$/);
      const rule = /^\s*\/\/\s*[─-]{5,}/;
      if (match && rule.test(sourceLines[i - 1]) && rule.test(sourceLines[i + 1])) {
        sections.push({ file: entry, heading: cleanInline(match[1]) });
      }
    }
    return sections.slice(0, 20);
  });
  return { root, files, byPath, pkg, readme, description, descriptionSource, stack, routes, commands, modules, tests, topDirs, entrypoints, cliCommands, environmentVariables, sourceSections, readmeSections, skipped };
}

function generateProjectGuide(project, title = "project guide", { includeScriptBodies = true } = {}) {
  const { root, files, byPath, pkg, description, descriptionSource, stack, routes, commands, modules, tests, topDirs, entrypoints, cliCommands, environmentVariables, sourceSections, readmeSections, skipped } = project;
  const name = cleanInline(pkg?.name) || path.basename(root);
  const lines = [
    `# ${name} ${title}`, "",
    "Generated from the files currently present in this project. Review and edit this guide when the code changes.", "",
    "## Project", "",
    `- Inspected text files: ${files.length}`
  ];
  if (description) lines.push(`- Description: ${description} (source: \`${descriptionSource}\`)`);
  if (pkg?.version) lines.push(`- Version: \`${cleanInline(pkg.version)}\` (source: \`package.json\`)`);
  lines.push("");

  if (stack.length) {
    lines.push("## Detected stack", "");
    for (const item of stack) lines.push(`- ${item.name} — \`${item.evidence}\``);
    lines.push("");
  }
  if (entrypoints.length) {
    lines.push("## Entry points", "");
    for (const file of entrypoints) lines.push(`- \`${file}\``);
    lines.push("");
  }
  if (commands.length) {
    lines.push("## Project commands", "", "Run each script from the directory containing its manifest.", "");
    for (const { manifest, runner, script, command } of commands.slice(0, 60)) {
      const implementation = includeScriptBodies ? ` → ${inlineCode(command)}` : "";
      lines.push(`- ${inlineCode(`${runner} run ${script}`)}${implementation} (${inlineCode(manifest)})`);
    }
    if (commands.length > 60) lines.push(`- ${commands.length - 60} additional scripts omitted from this summary.`);
    lines.push("");
  }
  if (cliCommands.length) {
    lines.push("## CLI commands found in source", "");
    lines.push(cliCommands.slice(0, 60).map((command) => `\`${command}\``).join(", "));
    if (cliCommands.length > 60) lines.push(`${cliCommands.length - 60} additional command names omitted.`);
    lines.push("");
  }
  if (routes.length) {
    lines.push("## Routes", "");
    for (const route of routes.slice(0, 60)) lines.push(`- ${route.kind} \`${route.route}\` — \`${route.file}\``);
    if (routes.length > 60) lines.push(`- ${routes.length - 60} additional routes omitted from this summary.`);
    lines.push("");
  }
  const notableModules = modules.filter((module) => module.exports.length || module.imports.length || entrypoints.includes(module.path));
  if (notableModules.length) {
    lines.push("## Modules and declared exports", "");
    for (const module of notableModules.slice(0, 35)) {
      const exports = module.exports.length ? ` — exports ${module.exports.map((name) => `\`${name}\``).join(", ")}` : " — entry point";
      const keyFunctions = module.functions.filter((name) => /^(?:run|start|handle|execute|build|save|load|analyze|generate)/i.test(name));
      const functions = entrypoints.includes(module.path) && module.functions.length
        ? `; declared functions include ${(keyFunctions.length ? keyFunctions : module.functions).slice(0, 16).map((name) => `\`${name}\``).join(", ")}`
        : "";
      const imports = module.imports.length ? `; references ${module.imports.map(inlineCode).join(", ")}` : "";
      const summary = module.exports.length || entrypoints.includes(module.path) ? exports : " — module";
      lines.push(`- \`${module.path}\`${summary}${functions}${imports}`);
    }
    if (notableModules.length > 35) lines.push(`- ${notableModules.length - 35} additional modules omitted from this summary.`);
    lines.push("");
  }
  if (topDirs.length) {
    lines.push("## Directory map", "");
    for (const dir of topDirs) lines.push(`- \`${dir}/\` — ${files.filter((file) => file.path.startsWith(`${dir}/`)).length} inspected text files`);
    lines.push("");
  }
  if (sourceSections.length) {
    lines.push("## Sections named in entry point comments", "");
    for (const section of sourceSections) lines.push(`- \`${section.file}\`: ${section.heading}`);
    lines.push("");
  }
  if (readmeSections.length) {
    lines.push("## README topics", "", `The project's \`${project.readme.path}\` documents: ${readmeSections.join(", ")}.`, "");
  }
  if (environmentVariables.length) {
    lines.push("## Environment variable names referenced in source", "");
    lines.push(environmentVariables.slice(0, 40).map((name) => `\`${name}\``).join(", "));
    if (environmentVariables.length > 40) lines.push(`${environmentVariables.length - 40} additional names omitted.`);
    lines.push("");
  }
  const conventions = [];
  const tsconfig = byPath.get("tsconfig.json") || byPath.get("jsconfig.json");
  if (tsconfig) {
    try {
      const options = parseJsonConfig(tsconfig.content).compilerOptions || {};
      if (options.strict === true) conventions.push(`Type checking uses strict mode (\`${tsconfig.path}\`).`);
      for (const [alias, targets] of Object.entries(options.paths || {})) {
        conventions.push(`Import alias \`${cleanInline(alias)}\` → \`${cleanInline(Array.isArray(targets) ? targets.join(", ") : targets)}\` (\`${tsconfig.path}\`).`);
      }
    } catch {}
  }
  if (tests.length) conventions.push(`${tests.length} test files found; examples: ${tests.slice(0, 5).map((file) => `\`${file.path}\``).join(", ")}.`);
  const lintFiles = files.filter((file) => /^(?:eslint\.config\.|\.eslintrc|biome\.json|ruff\.toml|\.ruff\.toml)/.test(file.path));
  if (lintFiles.length) conventions.push(`Lint configuration: ${lintFiles.map((file) => `\`${file.path}\``).join(", ")}.`);
  const instructionFiles = files.filter((file) => file.path === "AGENTS.md" || file.path === "CLAUDE.md");
  if (instructionFiles.length) conventions.push(`Existing project instructions: ${instructionFiles.map((file) => `\`${file.path}\``).join(", ")}; read these before editing.`);
  if (conventions.length) {
    lines.push("## Observed conventions", "");
    for (const convention of conventions) lines.push(`- ${convention}`);
    lines.push("");
  }
  lines.push("## Working with this project", "");
  lines.push("- Read the files relevant to the task and use the verification scripts declared by the package you change.");
  lines.push("", "## Scan limits", "");
  lines.push(`- Skipped ${skipped.private} private files, ${skipped.large} files over ${MAX_READ_BYTES / 1024} KiB, and ${skipped.unreadable} unreadable paths.`);
  if (skipped.limit) lines.push(`- Stopped after ${MAX_FILES} text files; this guide may omit later paths.`);
  if (skipped.budget) lines.push(`- Skipped ${skipped.budget} files to stay within the ${MAX_PROJECT_BYTES / 1024 / 1024} MiB scan budget.`);
  lines.push("- Generated and dependency directories were excluded. Lockfile names can identify the package manager.", "");
  return lines.join("\n");
}

module.exports = { analyzeProjectForInit, generateProjectGuide, isPrivateFile };
