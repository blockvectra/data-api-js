/** 只检查 Markdown 中的 TypeScript 示例，不执行示例。 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface Snippet {
  /** 1-based line of the opening fence. */
  line: number;
  code: string;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = process.argv[2]
  ? path.resolve(process.cwd(), process.argv[2])
  : path.join(repoRoot, "README.md");

function extractSnippets(markdown: string): Snippet[] {
  const snippets: Snippet[] = [];
  const fence = /^```ts[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;

  for (let match = fence.exec(markdown); match !== null; match = fence.exec(markdown)) {
    const line = markdown.slice(0, match.index).split(/\r?\n/).length;
    snippets.push({ line, code: match[1] });
  }

  return snippets;
}

function hasDeclaration(code: string, name: string): boolean {
  return new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`).test(code);
}

function addExampleContext(snippet: Snippet): string {
  const context: string[] = [];

  if (!hasDeclaration(snippet.code, "client")) {
    context.push('import type { DataClient as QAClient } from "@blockvectra/data-api";');
    context.push("declare const client: QAClient;");
  }
  if (!hasDeclaration(snippet.code, "chain")) {
    context.push("declare const chain: string;");
  }
  if (/\bhead\b/.test(snippet.code) && !hasDeclaration(snippet.code, "head")) {
    context.push("declare const head: number;");
  }
  if (/\bprocess\s*\.\s*env\b/.test(snippet.code)) {
    context.push("declare const process: { env: Record<string, string | undefined> };");
  }

  if (/\bDeno\.env\.get\b/.test(snippet.code) && !hasDeclaration(snippet.code, "Deno")) {
    context.push("declare const Deno: { env: { get(key: string): string | undefined } };");
  }

  const prefix = context.length > 0 ? `${context.join("\n")}\n` : "";
  return `${prefix}${snippet.code}\nexport {};\n`;
}

function main(): void {
  const markdown = fs.readFileSync(readmePath, "utf8");
  const snippets = extractSnippets(markdown);

  if (snippets.length === 0) {
    console.error(`No \`\`\`ts code snippets found in ${readmePath}.`);
    process.exitCode = 1;
    return;
  }

  // 在包内创建独立项目，沿用 NodeNext 的 ESM 语义。
  const dir = fs.mkdtempSync(path.join(repoRoot, ".readme-"));
  try {
    const files = snippets.map((snippet) => {
      const name = `snippet-line-${snippet.line}.ts`;
      fs.writeFileSync(path.join(dir, name), addExampleContext(snippet));
      return name;
    });
    const compilerOptions = {
      noEmit: true,
      strict: true,
      module: "NodeNext",
      target: "ES2022",
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      skipLibCheck: true,
      isolatedModules: true,
      types: [],
      paths: { "@blockvectra/data-api": ["../src/index.ts"] },
    };
    const config = path.join(dir, "tsconfig.json");
    fs.writeFileSync(config, JSON.stringify({ compilerOptions, files }));
    const result = spawnSync("tsc", ["-p", config], { cwd: repoRoot, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      return;
    }
    console.log(`${readmePath} 中的 ${files.length} 个 TypeScript 示例全部通过类型检查。`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main();
