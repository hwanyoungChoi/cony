#!/usr/bin/env node
// 제출 전 점검. 결과물을 받는 사람은 스펙·ADR·대화를 보지 않고 저장소만 본다.
// 그 사람이 처음 5분에 할 일(README 읽기, 클론, 설치, 검증 명령 실행)과 요구사항 대조를 기계로 먼저 해 본다.
//
//   전부:    node submit.mjs            (새 클론에서 설치·검증 명령까지 돌린다. 오래 걸리니 백그라운드로)
//   빠르게:  node submit.mjs --quick    (새 클론 실행을 뺀다. 통과해도 보드의 "완료" 게이트는 넘지 못한다)
//
// 단계마다 한 줄만 출력하고, 전문은 .cony/reports/submit-check.md 에 쓴다.
// 실패가 없으면 .cony/.cache/submit-check.json 에 통과 시점의 내용 지문을 남긴다. board.mjs 가 --status 완료 때 확인한다.
//
// 점검 항목
//   과제 원문        .cony/brief.md 가 있다
//   요구사항 추적표   .cony/requirements.md 의 모든 행에 상태가 있고, 필수는 전부 충족, 충족·부분에는 근거가 있다
//   README          실행 방법·요구사항 대응·설계 판단·한계 절이 있고, 적힌 명령이 package.json 에 실제로 있다
//   검증 스크립트     test·lint·build(또는 typecheck) 스크립트와 테스트 파일
//   작업 트리        커밋하지 않은 변경이 없다(.cony/ 제외)
//   주어진 파일       team.json frozen 의 파일이 처음 커밋된 뒤로 바뀌지 않았다
//   남은 흔적        debugger·충돌 표시(실패), console.log·TODO·any·lint 끄기(경고), 비밀 파일·잡파일
//   제출 검토        역할별 최신 제출 검토 기록이 "제출 가능"이고, 그 뒤로 코드가 바뀌지 않았다
//   새 클론 실행     커밋된 내용만으로 설치 → lint → typecheck → test → build

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";

import {
  detectPackageManager,
  durationText,
  findConyRoot,
  frozenPatterns,
  frozenViolations,
  logEvent,
  parseDeadline,
  readTeamConfig,
  runNewerInstall,
  submitCheckPath,
  treeSignature,
} from "../../hooks/lib.mjs";

runNewerInstall(import.meta.url);

const { values } = parseArgs({ options: { quick: { type: "boolean" }, keep: { type: "boolean" } } });

const STEP_TIMEOUT_MS = Number(process.env.CONY_SUBMIT_STEP_TIMEOUT_MS ?? 10 * 60_000);
const CODE_FILE = /\.(m?[jt]sx?|cjs|vue|svelte)$/;
const TEST_FILE = /(\.(test|spec|e2e)\.[cm]?[jt]sx?$|(^|\/)(__tests__|e2e|tests?)\/)/;
const BIG_FILE_BYTES = 2 * 1024 * 1024;

const root = findConyRoot(process.cwd());
if (!root) {
  console.error("submit: .cony/ 를 찾을 수 없습니다. cony 프로젝트에서 실행하세요.");
  process.exit(1);
}
const conyDir = join(root, ".cony");
const team = readTeamConfig(root);

const git = (args, cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
const tryGit = (args, cwd = root) => {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
};
const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
const lines = (text) => (text ? text.split("\n").filter(Boolean) : []);

// 결과: level 은 pass | warn | fail. summary 는 한 줄, detail 은 보고서에만 쓴다.
const results = [];
function report(level, name, summary, detail = []) {
  results.push({ level, name, summary, detail });
  console.log(`submit: ${{ pass: "통과", warn: "경고", fail: "실패" }[level]}  ${name} — ${summary}`);
}
// 여러 문제를 모아 가장 나쁜 수준으로 한 번에 보고한다
function reportAll(name, okSummary, problems) {
  const fails = problems.filter((p) => p.level === "fail");
  const warns = problems.filter((p) => p.level === "warn");
  if (!problems.length) return report("pass", name, okSummary);
  const level = fails.length ? "fail" : "warn";
  const first = (fails[0] ?? warns[0]).text.split("\n")[0];
  const more = problems.length > 1 ? ` 외 ${problems.length - 1}건` : "";
  report(level, name, `${first}${more}`, problems.map((p) => `- ${p.level === "fail" ? "실패" : "경고"}: ${p.text}`));
}
const fail = (text) => ({ level: "fail", text });
const warn = (text) => ({ level: "warn", text });

// ── 과제 원문 ──────────────────────────────────────────────
function checkBrief() {
  const text = read(join(conyDir, "brief.md"));
  const body = lines(text).filter((l) => !/^#/.test(l.trim()) && l.trim());
  if (!body.length) return report("fail", "원문", ".cony/brief.md 가 없거나 비어 있습니다. 받은 요구사항을 고치지 말고 그대로 저장하세요.");
  report("pass", "원문", `brief.md ${body.length}줄`);
}

// ── 요구사항 추적표 ────────────────────────────────────────
const STATUSES = ["충족", "부분", "미충족", "제외"];
const KINDS = ["필수", "암시", "가점"];

function tableCells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

export function parseRequirements(text) {
  const all = text.split("\n");
  const headerIndex = all.findIndex((l) => /^\s*\|/.test(l) && /ID/i.test(l) && /상태/.test(l));
  if (headerIndex === -1) return null;
  const header = tableCells(all[headerIndex]);
  const column = (pattern) => header.findIndex((h) => pattern.test(h));
  const at = { id: column(/^ID$/i), text: column(/요구/), kind: column(/구분/), status: column(/상태/), evidence: column(/근거/) };
  const rows = [];
  for (const line of all.slice(headerIndex + 1)) {
    if (!/^\s*\|/.test(line)) {
      if (rows.length && line.trim() === "") continue;
      if (rows.length) break;
      continue;
    }
    const cells = tableCells(line);
    const id = cells[at.id] ?? "";
    if (!/^R-\d+/.test(id)) continue;
    rows.push({
      id,
      text: cells[at.text] ?? "",
      kind: at.kind === -1 ? "필수" : (cells[at.kind] ?? ""),
      status: cells[at.status] ?? "",
      evidence: at.evidence === -1 ? "" : (cells[at.evidence] ?? ""),
    });
  }
  return rows;
}

function checkRequirements() {
  const text = read(join(conyDir, "requirements.md"));
  if (!text) return report("fail", "요구사항", ".cony/requirements.md 가 없습니다. pm이 원문을 요구사항 추적표로 옮겨야 합니다.");
  const rows = parseRequirements(text);
  if (!rows) return report("fail", "요구사항", "추적표에 ID·상태 열이 있는 표가 없습니다.");
  if (!rows.length) return report("fail", "요구사항", "추적표에 R-1 같은 ID 행이 없습니다.");

  const problems = [];
  const statusOf = (row) => STATUSES.find((s) => row.status.replace(/\*/g, "").startsWith(s));
  const kindOf = (row) => KINDS.find((k) => row.kind.includes(k));
  const ids = (list) => list.map((r) => r.id).join(", ");

  const noStatus = rows.filter((r) => !statusOf(r));
  if (noStatus.length) problems.push(fail(`상태가 ${STATUSES.join("·")} 중 하나가 아님: ${ids(noStatus)}`));
  const noKind = rows.filter((r) => !kindOf(r));
  if (noKind.length) problems.push(fail(`구분이 ${KINDS.join("·")} 중 하나가 아님: ${ids(noKind)}`));

  const unmetRequired = rows.filter((r) => kindOf(r) === "필수" && statusOf(r) && statusOf(r) !== "충족");
  if (unmetRequired.length) {
    problems.push(fail(`필수 요구사항이 충족이 아님: ${unmetRequired.map((r) => `${r.id}(${statusOf(r)})`).join(", ")}. 구현하거나, 못 하면 사용자와 정한 뒤 README의 한계에 적고 board.mjs --skip-reason 으로 넘어가세요.`));
  }
  const unmetImplied = rows.filter((r) => kindOf(r) === "암시" && statusOf(r) && statusOf(r) !== "충족");
  if (unmetImplied.length) problems.push(warn(`주어진 자료에서 읽어낸 요구사항이 충족이 아님: ${unmetImplied.map((r) => `${r.id}(${statusOf(r)})`).join(", ")}`));

  const noEvidence = rows.filter((r) => ["충족", "부분", "제외"].includes(statusOf(r)) && !r.evidence.replace(/[-–—\s]/g, ""));
  if (noEvidence.length) problems.push(fail(`근거가 비어 있음: ${ids(noEvidence)}. 충족·부분은 테스트 이름이나 파일:줄, 제외는 누가 왜 뺐는지 적으세요.`));

  // 근거에 적힌 파일이 실제로 있는지. 없는 파일을 근거로 댄 행은 확인하지 않고 적은 것이다.
  const missing = [];
  for (const row of rows) {
    for (const match of row.evidence.matchAll(/(?:^|[\s`("'[])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.[\]()-]+)+\.\w+)/g)) {
      const path = match[1];
      if (/^https?:/.test(path) || existsSync(join(root, path)) || existsSync(join(conyDir, path))) continue;
      missing.push(`${row.id} → ${path}`);
    }
  }
  if (missing.length) problems.push(fail(`근거로 댄 파일이 없음: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ` 외 ${missing.length - 8}건` : ""}`));

  const tally = KINDS.map((kind) => {
    const of = rows.filter((r) => kindOf(r) === kind);
    return of.length ? `${kind} ${of.filter((r) => statusOf(r) === "충족").length}/${of.length}` : null;
  }).filter(Boolean);
  reportAll("요구사항", tally.join(" · "), problems);
}

// ── README ─────────────────────────────────────────────────
const README_TOPICS = [
  ["실행 방법", /실행|시작하기|설치|getting\s*started|how\s*to\s*run|quick\s*start|usage/i],
  ["요구사항 대응", /요구\s*사항|구현\s*(범위|내용|기능|현황)|기능|requirements|features/i],
  ["설계 판단", /설계|판단|결정|트레이드\s*오프|기술\s*선택|구조|아키텍처|design|architecture|decisions|trade-?offs/i],
  ["한계와 못 한 것", /한계|못\s*한|미구현|개선|아쉬운|남은|더\s*있었다면|limitations|known\s*issues|future|todo/i],
];
const PM_BUILTINS = new Set(["install", "i", "add", "ci", "dlx", "exec", "create", "init", "run", "remove", "up", "update", "why", "x", "set", "config", "link", "dedupe", "audit", "outdated", "workspace", "workspaces", "-v", "--version"]);

function readPackage() {
  const text = read(join(root, "package.json"));
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function checkReadme() {
  const text = read(join(root, "README.md")) ?? read(join(root, "readme.md"));
  if (!text) return report("fail", "README", "README.md 가 없습니다.");
  const problems = [];
  const headings = lines(text).filter((l) => /^#{1,4}\s/.test(l));
  const missing = README_TOPICS.filter(([, pattern]) => !headings.some((h) => pattern.test(h))).map(([name]) => name);
  if (missing.length) problems.push(fail(`절이 없음: ${missing.join(", ")}. 처음 보는 사람이 README에서 찾는 것들입니다(제목에 그 낱말이 보여야 한다).`));

  const pkg = readPackage();
  if (pkg) {
    const scripts = pkg.scripts ?? {};
    const pm = detectPackageManager(root, root);
    const hasLock = ["pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "package-lock.json"].some((f) => existsSync(join(root, f)));
    const unknown = new Set();
    const otherPm = new Set();
    for (const block of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
      for (const raw of block[1].split("\n")) {
        const m = raw.trim().replace(/^\$\s*/, "").match(/^(pnpm|yarn|npm|bun)\s+(?:run\s+)?([\w:.-]+)/);
        if (!m) continue;
        const [, usedPm, name] = m;
        if (hasLock && usedPm !== pm) otherPm.add(usedPm);
        const explicitRun = /^(pnpm|yarn|npm|bun)\s+run\s/.test(raw.trim().replace(/^\$\s*/, ""));
        if (!explicitRun && (PM_BUILTINS.has(name) || (usedPm === "npm" && !["test", "start"].includes(name)))) continue;
        if (!scripts[name]) unknown.add(`${usedPm} ${name}`);
      }
    }
    if (unknown.size) problems.push(fail(`README의 명령이 package.json scripts에 없음: ${[...unknown].join(", ")}`));
    if (otherPm.size) problems.push(warn(`README는 ${[...otherPm].join("·")} 명령을 쓰는데 lockfile은 ${pm}입니다.`));
  }
  const placeholders = lines(text).filter((l) => /\b(TBD|lorem ipsum)\b|작성\s*예정|추후\s*작성|내용을\s*입력/i.test(l));
  if (placeholders.length) problems.push(warn(`채우지 않은 자리가 남음: "${placeholders[0].trim().slice(0, 60)}"`));
  reportAll("README", `절 ${README_TOPICS.length}개 · 명령 확인`, problems);
}

// ── 검증 스크립트와 테스트 ─────────────────────────────────
function trackedFiles() {
  return lines(tryGit(["ls-files", "--", ".", ":(exclude).cony"]));
}

function checkScripts() {
  const pkg = readPackage();
  if (!pkg) return report("warn", "검증 명령", "package.json 이 없어 스크립트를 확인하지 못했습니다. README에 검증 방법을 직접 적으세요.");
  const scripts = pkg.scripts ?? {};
  const problems = [];
  if (!scripts.test) problems.push(warn("test 스크립트가 없습니다. 받는 사람이 돌려 볼 검증 명령이 없습니다."));
  if (!scripts.lint) problems.push(warn("lint 스크립트가 없습니다."));
  if (!scripts.build && !scripts.typecheck) problems.push(warn("build·typecheck 스크립트가 없어 타입 오류를 확인할 명령이 없습니다."));
  const tests = trackedFiles().filter((f) => CODE_FILE.test(f) && TEST_FILE.test(f));
  if (!tests.length) problems.push(warn("테스트 파일이 하나도 없습니다. 핵심 판단 로직만이라도 테스트를 두세요."));
  reportAll("검증 명령", `스크립트 ${["test", "lint", "typecheck", "build"].filter((s) => scripts[s]).join("·")} · 테스트 파일 ${tests.length}개`, problems);
}

// ── 작업 트리 ──────────────────────────────────────────────
function checkTree() {
  const dirty = tryGit(["status", "--porcelain", "--", ".", ":(exclude).cony"]);
  if (dirty === null) return report("fail", "작업 트리", "git 저장소가 아닙니다.");
  if (dirty) return report("fail", "작업 트리", `커밋하지 않은 변경 ${lines(dirty).length}개. 받는 사람은 커밋된 것만 봅니다.`, lines(dirty).slice(0, 20).map((l) => `- ${l}`));
  report("pass", "작업 트리", "커밋하지 않은 변경 없음");
}

// ── 주어진 파일 ────────────────────────────────────────────
function checkFrozen() {
  const patterns = frozenPatterns(team);
  if (!patterns.length) return;
  const changed = frozenViolations(root, patterns);
  if (!changed.length) return report("pass", "주어진 파일", `${patterns.join(", ")} 그대로`);
  const label = { M: "수정", D: "삭제", A: "다시 추가" };
  report(
    "fail",
    "주어진 파일",
    `받은 그대로 둬야 하는 파일이 바뀜: ${changed.slice(0, 3).map((c) => `${c.file}(${label[c.change] ?? c.change} ${c.commit})`).join(", ")}${changed.length > 3 ? ` 외 ${changed.length - 3}건` : ""}`,
    [...changed.map((c) => `- ${c.commit} ${label[c.change] ?? c.change} ${c.file}`), "되돌리는 커밋을 만들고, 그 값을 코드가 어떻게 다루는지 README의 가정·한계에 적으세요. 사용자가 바꾸기로 정했으면 README에 무엇을 왜 바꿨는지 적고 board.mjs --skip-reason 으로 넘어갑니다."],
  );
}

// ── 남은 흔적 ──────────────────────────────────────────────
// 받은 뼈대에 원래 있던 것은 세지 않으려고, 기준 커밋(team.json base, 없으면 첫 커밋) 뒤로 바뀐 파일만 본다.
function changedSinceBase() {
  const base = team.base ?? lines(tryGit(["rev-list", "--max-parents=0", "HEAD"])).at(-1);
  const head = tryGit(["rev-parse", "HEAD"]);
  if (!base || !head) return trackedFiles();
  if (tryGit(["rev-parse", base]) === head) return trackedFiles();
  const changed = tryGit(["diff", "--name-only", "--diff-filter=ACMR", base, "HEAD", "--", ".", ":(exclude).cony"]);
  return changed === null ? trackedFiles() : lines(changed);
}

const TRACES = [
  ["fail", "debugger", /^\s*debugger\b/],
  ["fail", "충돌 표시", /^(<{7}|>{7}) /],
  ["warn", "console.log", /\bconsole\.(log|debug)\(/],
  ["warn", "TODO·FIXME", /\b(TODO|FIXME|XXX|HACK)\b/],
  ["warn", "any", /(:\s*any\b|\bas\s+any\b|<any>)/],
  ["warn", "타입·lint 끄기", /@ts-ignore|@ts-nocheck|eslint-disable/],
];

function checkTraces() {
  const tracked = trackedFiles();
  const changed = changedSinceBase().filter((f) => existsSync(join(root, f)));
  const problems = [];
  for (const [level, label, pattern] of TRACES) {
    const hits = [];
    for (const file of changed) {
      if (!CODE_FILE.test(file)) continue;
      // 테스트에서는 any·console 을 문제 삼지 않는다
      if (level === "warn" && TEST_FILE.test(file) && label !== "TODO·FIXME") continue;
      read(join(root, file))
        .split("\n")
        .forEach((line, i) => {
          if (pattern.test(line)) hits.push(`${file}:${i + 1}`);
        });
    }
    if (hits.length) problems.push({ level, text: `${label} ${hits.length}곳: ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? " …" : ""}` });
  }
  const secrets = tracked.filter((f) => /(^|\/)(\.env(\.(?!example|sample|template)[\w.-]+)?|\.dev\.vars|[\w.-]*\.pem|id_rsa)$/.test(f));
  if (secrets.length) problems.push(fail(`비밀 파일이 커밋돼 있음: ${secrets.join(", ")}`));
  const junk = tracked.filter((f) => /(^|\/)(\.DS_Store|Thumbs\.db|npm-debug\.log|yarn-error\.log|\.eslintcache)$|(^|\/)node_modules\//.test(f));
  if (junk.length) problems.push(warn(`잡파일이 커밋돼 있음: ${junk.slice(0, 5).join(", ")}`));
  const big = changed.filter((f) => statSync(join(root, f)).size > BIG_FILE_BYTES && !/lock/.test(f));
  if (big.length) problems.push(warn(`2MB가 넘는 파일을 더함: ${big.slice(0, 5).join(", ")}`));
  if (existsSync(join(root, ".env.example")) === false && tracked.some((f) => CODE_FILE.test(f)) && envUsed(changed)) {
    problems.push(warn("코드가 환경변수를 읽는데 .env.example 이 없습니다. 받는 사람이 무엇을 채워야 하는지 알 수 없습니다."));
  }
  reportAll("남은 흔적", `바뀐 파일 ${changed.length}개 확인`, problems);
}

function envUsed(files) {
  return files.some((f) => CODE_FILE.test(f) && !TEST_FILE.test(f) && !/\.config\.[cm]?[jt]s$/.test(f) && /\bprocess\.env\.[A-Z]|import\.meta\.env\.(VITE_|NEXT_PUBLIC_|[A-Z]+_)/.test(read(join(root, f)) ?? ""));
}

// ── 제출 검토 기록 ─────────────────────────────────────────
// 검토자는 기록 맨 위에 "판정: 제출 가능 | 보완 필요"와 "대상 커밋: {해시}"를 적는다.
function checkReviews() {
  const required = ["pm", "fe", "be", "qa"].filter((role) => (["fe", "be"].includes(role) ? team[role] === "build" : team[role] !== "off"));
  const dir = join(conyDir, "reviews");
  const files = existsSync(dir) ? readdirSync(dir).sort() : [];
  const problems = [];
  const passed = [];
  for (const role of required) {
    const name = files.filter((f) => new RegExp(`-${role}-submit(\\D|$)`).test(f)).at(-1);
    if (!name) {
      problems.push(fail(`${role} 제출 검토 기록이 없습니다(.cony/reviews/{시각}-${role}-submit.md).`));
      continue;
    }
    const text = read(join(dir, name));
    const verdict = (text.match(/판정[^:\n]*[:：]\s*\**([^\n*]+)/) || [])[1]?.trim() ?? "";
    const commit = (text.match(/대상\s*커밋[^:\n]*[:：]\s*`?([0-9a-f]{7,40})/) || [])[1];
    if (!/^제출\s*가능/.test(verdict)) {
      problems.push(fail(`${role} 판정이 "${verdict || "없음"}"입니다(${name}). 지적을 고친 뒤 다시 검토받으세요.`));
      continue;
    }
    if (!commit) {
      problems.push(fail(`${role} 기록에 "대상 커밋: {해시}"가 없습니다(${name}).`));
      continue;
    }
    const diff = tryGit(["diff", "--name-only", commit, "HEAD", "--", ".", ":(exclude).cony"]);
    if (diff === null) {
      problems.push(fail(`${role} 기록의 대상 커밋 ${commit}을 찾을 수 없습니다(${name}).`));
      continue;
    }
    // 문서만 고친 것은 다시 검토받지 않아도 된다
    const code = lines(diff).filter((f) => !/\.(md|mdx|txt)$/i.test(f));
    if (code.length) {
      problems.push(fail(`${role} 검토(${commit.slice(0, 7)}) 뒤 코드가 바뀌었습니다: ${code.slice(0, 4).join(", ")}${code.length > 4 ? ` 외 ${code.length - 4}개` : ""}. 바뀐 부분을 다시 검토받으세요.`));
      continue;
    }
    passed.push(role);
  }
  reportAll("제출 검토", `${passed.join("·") || "대상 없음"} 제출 가능`, problems);
}

// ── 새 클론 실행 ───────────────────────────────────────────
function installCommand(dir, pkg) {
  const has = (file) => existsSync(join(dir, file));
  if (has("pnpm-lock.yaml")) return ["pnpm", ["install", "--frozen-lockfile"]];
  if (has("yarn.lock")) {
    const berry = has(".yarnrc.yml") || /^yarn@([2-9]|\d{2,})/.test(pkg.packageManager ?? "");
    return ["yarn", ["install", berry ? "--immutable" : "--frozen-lockfile"]];
  }
  if (has("bun.lockb") || has("bun.lock")) return ["bun", ["install", "--frozen-lockfile"]];
  if (has("package-lock.json")) return ["npm", ["ci"]];
  return null;
}

function runStep(cmd, args, cwd) {
  const started = Date.now();
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: STEP_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === "win32",
    // CI=1: 테스트 러너가 감시 모드로 남지 않게 한다. HUSKY=0: 클론에 git hook을 깔지 않는다.
    env: { ...process.env, CI: "1", HUSKY: "0", FORCE_COLOR: "0" },
  });
  const outputText = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  const tail = outputText.split("\n").slice(-30).join("\n");
  const took = durationText(Date.now() - started);
  if (r.error?.code === "ETIMEDOUT") return { ok: false, tail, note: `${durationText(STEP_TIMEOUT_MS)} 안에 끝나지 않음(감시 모드로 도는 명령인지 확인)` };
  if (r.error) return { ok: false, tail, note: `실행하지 못함: ${r.error.message}` };
  return { ok: r.status === 0, tail, note: r.status === 0 ? took : `종료 코드 ${r.status}` };
}

function checkFreshClone() {
  const name = "새 클론";
  const top = tryGit(["rev-parse", "--show-toplevel"]);
  if (!top) return report("fail", name, "git 저장소가 아닙니다.");
  const tmp = mkdtempSync(join(tmpdir(), "cony-submit-"));
  try {
    const cloneDir = join(tmp, "repo");
    try {
      git(["clone", "-q", "--no-hardlinks", top, cloneDir]);
    } catch (error) {
      return report("fail", name, "클론하지 못했습니다.", [String(error.stderr ?? error.message)]);
    }
    const dir = join(cloneDir, relative(top, root));
    const pkgText = read(join(dir, "package.json"));
    if (!pkgText) return report("warn", name, "package.json 이 없어 설치·검증 명령을 돌리지 않았습니다. README의 실행 방법을 직접 따라 해 보세요.");
    const pkg = JSON.parse(pkgText);
    const detail = [];
    const failed = [];
    const ran = [];
    const install = installCommand(dir, pkg) ?? ["npm", ["install"]];
    const noLock = !installCommand(dir, pkg);
    const steps = [["설치", ...install], ...["lint", "typecheck", "test", "build"].filter((s) => pkg.scripts?.[s]).map((s) => [s, install[0], ["run", s]])];
    for (const [label, cmd, args] of steps) {
      const r = runStep(cmd, args, dir);
      ran.push(`${label} ${r.ok ? "통과" : "실패"}`);
      detail.push(`### ${label}: \`${cmd} ${args.join(" ")}\` → ${r.ok ? "통과" : "실패"} (${r.note})`, ...(r.ok ? [] : ["```", r.tail || "(출력 없음)", "```"]));
      if (!r.ok) {
        failed.push(`${label}(${r.note})`);
        if (label === "설치") break;
      }
    }
    if (failed.length) return report("fail", name, `커밋된 내용만으로는 실패: ${failed.join(", ")}`, detail);
    if (noLock) return report("warn", name, `${ran.join(" · ")} · lockfile이 커밋돼 있지 않아 받는 사람의 설치 결과가 다를 수 있습니다.`, detail);
    report("pass", name, ran.join(" · "), detail);
  } finally {
    if (!values.keep) rmSync(tmp, { recursive: true, force: true });
    else console.log(`submit: 클론을 남겨 둠 ${tmp}`);
  }
}

// ── 실행 ───────────────────────────────────────────────────
checkBrief();
checkRequirements();
checkReadme();
checkScripts();
checkTree();
checkFrozen();
checkTraces();
checkReviews();
if (values.quick) console.log("submit: 건너뜀  새 클론 — --quick");
else checkFreshClone();

const fails = results.filter((r) => r.level === "fail");
const warns = results.filter((r) => r.level === "warn");
const passed = fails.length === 0;
const head = tryGit(["rev-parse", "--short", "HEAD"]) ?? "";
const now = new Date();
const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

const reportPath = join(conyDir, "reports", "submit-check.md");
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(
  reportPath,
  [
    "# 제출 전 점검",
    `- 시각: ${stamp} · 커밋: ${head}${values.quick ? " · 빠른 점검(새 클론 실행 안 함)" : ""}`,
    `- 결과: ${passed ? "제출 가능" : "보완 필요"} (실패 ${fails.length} · 경고 ${warns.length})`,
    "",
    "| 항목 | 결과 | 요약 |",
    "|---|---|---|",
    ...results.map((r) => `| ${r.name} | ${{ pass: "통과", warn: "경고", fail: "실패" }[r.level]} | ${r.summary.replace(/\|/g, "\\|")} |`),
    "",
    ...results.filter((r) => r.detail.length).flatMap((r) => [`## ${r.name}`, ...r.detail, ""]),
  ].join("\n"),
);

const cachePath = submitCheckPath(root);
mkdirSync(dirname(cachePath), { recursive: true });
writeFileSync(cachePath, JSON.stringify({ passed, quick: Boolean(values.quick), signature: treeSignature(root), head, at: now.toISOString(), fails: fails.length, warns: warns.length }));
logEvent(root, { type: "submit_check", passed, quick: Boolean(values.quick), fails: fails.length, warns: warns.length });

const deadline = parseDeadline(team.deadline);
const left = deadline ? ` · 마감${deadline > now ? `까지 ${durationText(deadline - now)}` : ` ${durationText(now - deadline)} 지남`}` : "";
if (passed) {
  console.log(`submit: 제출 가능${warns.length ? ` (경고 ${warns.length}건은 보고서의 한계에 적거나 고치세요)` : ""}${values.quick ? " · 새 클론 실행은 아직 안 했습니다" : ""}${left}`);
} else {
  console.log(`submit: 보완 필요 — 실패 ${fails.length} · 경고 ${warns.length} · 전문 .cony/reports/submit-check.md${left}`);
  process.exit(1);
}
