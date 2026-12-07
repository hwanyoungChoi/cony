import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

// 실제 패키지 매니저 대신 가짜 pnpm 을 쓴다. `pnpm run X` 는 package.json 의 스크립트 글에 FAIL 이 있으면 실패한다.
// 새 클론에서 도는지 확인하려고, 실행한 폴더를 FAKE_PNPM_LOG 에 남긴다.

const SUBMIT = fileURLToPath(new URL("../plugins/cony/skills/team/submit.mjs", import.meta.url));
const BOARD = fileURLToPath(new URL("../plugins/cony/skills/team/board.mjs", import.meta.url));
const HOOKS = fileURLToPath(new URL("../plugins/cony/hooks/", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "cony-submit-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const fakeBin = join(base, "bin");
mkdirSync(fakeBin);
writeFileSync(
  join(fakeBin, "pnpm"),
  `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (process.env.FAKE_PNPM_LOG) fs.appendFileSync(process.env.FAKE_PNPM_LOG, process.cwd() + " " + args.join(" ") + "\\n");
if (args[0] === "install") process.exit(fs.existsSync("INSTALL_FAIL") ? 1 : 0);
const script = JSON.parse(fs.readFileSync("package.json", "utf8")).scripts[args[1]] ?? "";
if (script.includes("NEEDS:")) {
  const need = script.split("NEEDS:")[1].trim();
  if (!fs.existsSync(need)) { console.log("missing " + need); process.exit(1); }
}
if (script.includes("FAIL")) { console.log("boom from " + args[1]); process.exit(1); }
process.exit(0);
`,
);
chmodSync(join(fakeBin, "pnpm"), 0o755);

const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (dir, message = "feat: 변경") => {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
};

const README = `# 주문 목록

## 실행 방법

\`\`\`bash
pnpm install
pnpm dev
pnpm test
\`\`\`

## 요구사항 대응
| 요구사항 | 구현 |
|---|---|

## 설계 판단

## 한계와 못 한 것
`;

const REQUIREMENTS = `# 요구사항 추적표

| ID | 요구사항 | 출처 | 구분 | 태스크·AC | 상태 | 근거 |
|---|---|---|---|---|---|---|
| R-1 | "목록을 최신순으로" | brief.md | 필수 | 1 · AC-1 | 충족 | src/sort.test.ts "최신순 정렬" |
| R-2 | 서버가 400을 돌려준다 | server.mjs:10 | 암시 | 2 · AC-3 | 충족 | src/index.ts:1 |
| R-3 | "검색이 있으면 좋다" | brief.md | 가점 | - | 제외 | 사용자 결정(ADR-002), README 한계에 적음 |
`;

let count = 0;
function createProject({ team = {}, scripts = { dev: "vite", lint: "eslint .", test: "vitest run", build: "tsc -b" } } = {}) {
  count += 1;
  const dir = join(base, `p${count}`);
  mkdirSync(join(dir, ".cony", "reviews"), { recursive: true });
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, ".gitignore"), "node_modules\n.cony/.cache\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts }, null, 2));
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(join(dir, "README.md"), README);
  writeFileSync(join(dir, "src", "index.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "src", "sort.test.ts"), "test('최신순 정렬', () => {});\n");
  writeFileSync(join(dir, "data", "items.json"), '[{ "id": 1 }]\n');
  writeFileSync(join(dir, ".cony", "team.json"), JSON.stringify({ submission: true, merge: "none", decisions: "user", be: "off", ...team }));
  writeFileSync(join(dir, ".cony", "brief.md"), "# 과제\n목록을 최신순으로 보여준다.\n");
  writeFileSync(join(dir, ".cony", "requirements.md"), REQUIREMENTS);
  git(dir, "init", "-q", "-b", "main");
  const head = commit(dir, "chore: 초기 세팅");
  review(dir, head);
  commit(dir, "docs: 제출 검토");
  return dir;
}

function review(dir, head, { roles = ["pm", "fe", "qa"], verdict = "제출 가능", stamp = "20261207-1000" } = {}) {
  for (const role of roles) {
    writeFileSync(join(dir, ".cony", "reviews", `${stamp}-${role}-submit.md`), `# 제출 검토 — ${role}\n- 판정: ${verdict}\n- 대상 커밋: ${head}\n`);
  }
}

const submit = (dir, ...args) => spawnSync("node", [SUBMIT, ...args], { cwd: dir, encoding: "utf8", env });
const board = (dir, ...args) => spawnSync("node", [BOARD, ...args], { cwd: dir, encoding: "utf8", env });
const report = (dir) => readFileSync(join(dir, ".cony", "reports", "submit-check.md"), "utf8");
const cache = (dir) => JSON.parse(readFileSync(join(dir, ".cony", ".cache", "submit-check.json"), "utf8"));
const write = (dir, rel, text) => writeFileSync(join(dir, rel), text);
const edit = (dir, rel, from, to) => write(dir, rel, readFileSync(join(dir, rel), "utf8").replace(from, to));

describe("submit.mjs: 제출 전 점검", () => {
  test("다 갖추면 통과하고, 검증 명령을 원래 폴더가 아니라 새 클론에서 돌린다", () => {
    const dir = createProject();
    const log = join(base, "pnpm-1.log");
    const r = spawnSync("node", [SUBMIT], { cwd: dir, encoding: "utf8", env: { ...env, FAKE_PNPM_LOG: log } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /submit: 통과 {2}요구사항 — 필수 1\/1 · 암시 1\/1 · 가점 0\/1/);
    assert.match(r.stdout, /submit: 통과 {2}새 클론 — 설치 통과 · lint 통과 · test 통과 · build 통과/);
    assert.match(r.stdout, /submit: 제출 가능/);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(calls.map((l) => l.split(" ").slice(1).join(" ")), ["install --frozen-lockfile", "run lint", "run test", "run build"]);
    assert.ok(calls.every((l) => !l.startsWith(`${dir} `)), "원래 폴더에서 돌리면 커밋하지 않은 파일에 기대게 된다");
    assert.equal(cache(dir).passed, true);
    assert.match(report(dir), /결과: 제출 가능/);
  });

  test("커밋하지 않은 파일에 기대는 검증은 새 클론에서 실패한다", () => {
    const dir = createProject({ scripts: { test: "vitest run NEEDS: src/local-only.ts", lint: "eslint .", build: "tsc" } });
    write(dir, ".gitignore", "node_modules\n.cony/.cache\nsrc/local-only.ts\n");
    write(dir, "src/local-only.ts", "export {};\n");
    review(dir, commit(dir, "chore: 무시 목록"), { stamp: "20261207-1100" });
    commit(dir, "docs: 제출 검토");
    const r = submit(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /실패 {2}새 클론 — 커밋된 내용만으로는 실패: test/);
    assert.match(report(dir), /missing src\/local-only\.ts/);
    assert.equal(cache(dir).passed, false);
  });

  test("필수 요구사항이 충족이 아니거나 근거가 없거나 없는 파일을 근거로 대면 실패", () => {
    const dir = createProject();
    edit(dir, ".cony/requirements.md", "| 필수 | 1 · AC-1 | 충족 | src/sort.test.ts \"최신순 정렬\" |", "| 필수 | 1 · AC-1 | 부분 | src/nope.test.ts |");
    edit(dir, ".cony/requirements.md", "| 충족 | src/index.ts:1 |", "| 충족 | |");
    const r = submit(dir, "--quick");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /실패 {2}요구사항 — 필수 요구사항이 충족이 아님: R-1\(부분\)/);
    assert.match(report(dir), /근거가 비어 있음: R-2/);
    assert.match(report(dir), /근거로 댄 파일이 없음: R-1 → src\/nope\.test\.ts/);
  });

  test("상태를 채우지 않은 행, 원문이 없는 경우", () => {
    const dir = createProject();
    edit(dir, ".cony/requirements.md", "| 충족 | src/index.ts:1 |", "| 확인 중 | src/index.ts:1 |");
    rmSync(join(dir, ".cony", "brief.md"));
    const r = submit(dir, "--quick");
    assert.match(r.stdout, /실패 {2}원문/);
    assert.match(r.stdout, /실패 {2}요구사항 — 상태가 충족·부분·미충족·제외 중 하나가 아님: R-2/);
  });

  test("README에 절이 빠졌거나, 적힌 명령이 package.json에 없으면 실패", () => {
    const dir = createProject({ scripts: { dev: "vite", lint: "eslint .", build: "tsc" } });
    edit(dir, "README.md", "## 한계와 못 한 것\n", "");
    commit(dir, "docs: README");
    const r = submit(dir, "--quick");
    assert.equal(r.status, 1);
    assert.match(report(dir), /절이 없음: 한계와 못 한 것/);
    assert.match(report(dir), /README의 명령이 package\.json scripts에 없음: pnpm test/);
    assert.match(r.stdout, /경고 {2}검증 명령 — test 스크립트가 없습니다/);
  });

  test("커밋하지 않은 변경, debugger, 비밀 파일은 실패. console.log·any는 경고", () => {
    const dir = createProject();
    write(dir, "src/index.ts", "export const a: any = 1;\nconsole.log(a);\n  debugger;\n");
    write(dir, ".env", "KEY=1\n");
    commit(dir, "feat: 흔적");
    write(dir, "src/extra.ts", "export {};\n");
    const r = submit(dir, "--quick");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /실패 {2}작업 트리 — 커밋하지 않은 변경 1개/);
    assert.match(r.stdout, /실패 {2}남은 흔적 — debugger 1곳: src\/index\.ts:3/);
    assert.match(report(dir), /경고: console\.log 1곳: src\/index\.ts:2/);
    assert.match(report(dir), /경고: any 1곳/);
    assert.match(report(dir), /실패: 비밀 파일이 커밋돼 있음: \.env/);
  });

  test("받은 뼈대에 원래 있던 흔적은 세지 않는다(첫 커밋 뒤로 바뀐 파일만 본다)", () => {
    const dir = createProject();
    // 첫 커밋에 있던 src/index.ts 는 그대로, 새 파일만 본다
    write(dir, "src/new.ts", "export const b = 2;\n");
    review(dir, commit(dir, "feat: 새 파일"), { stamp: "20261207-1100" });
    commit(dir, "docs: 제출 검토");
    const r = submit(dir, "--quick");
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /통과 {2}남은 흔적/);
  });

  test("제출 검토: 기록이 없거나, 보완 필요거나, 검토 뒤 코드가 바뀌면 실패. 문서만 바뀐 것은 통과", () => {
    const dir = createProject();
    rmSync(join(dir, ".cony", "reviews", "20261207-1000-qa-submit.md"));
    assert.match(submit(dir, "--quick").stdout, /실패 {2}제출 검토 — qa 제출 검토 기록이 없습니다/);

    review(dir, git(dir, "rev-parse", "HEAD"), { roles: ["qa"], verdict: "보완 필요", stamp: "20261207-1030" });
    assert.match(submit(dir, "--quick").stdout, /실패 {2}제출 검토 — qa 판정이 "보완 필요"입니다/);

    review(dir, git(dir, "rev-parse", "HEAD"), { roles: ["qa"], stamp: "20261207-1100" });
    edit(dir, "README.md", "# 주문 목록", "# 주문 목록 과제");
    commit(dir, "docs: README 제목");
    assert.equal(submit(dir, "--quick").status, 0);

    write(dir, "src/index.ts", "export const a = 2;\n");
    commit(dir, "fix: 값");
    const r = submit(dir, "--quick");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /실패 {2}제출 검토 — pm 검토\([0-9a-f]{7}\) 뒤 코드가 바뀌었습니다: src\/index\.ts/);
  });

  test("off인 역할과 build가 아닌 fe·be는 제출 검토 대상이 아니다", () => {
    const dir = createProject({ team: { fe: "review", qa: "off" } });
    for (const role of ["fe", "qa"]) rmSync(join(dir, ".cony", "reviews", `20261207-1000-${role}-submit.md`));
    const r = submit(dir, "--quick");
    assert.match(r.stdout, /통과 {2}제출 검토 — pm 제출 가능/);
  });

  test("받은 그대로 둬야 하는 파일(frozen)을 고친 커밋이 있으면 실패", () => {
    const dir = createProject({ team: { frozen: ["data/"] } });
    assert.match(submit(dir, "--quick").stdout, /통과 {2}주어진 파일 — data\/ 그대로/);
    write(dir, "data/items.json", '[{ "id": 2 }]\n');
    commit(dir, "test: 테스트 추가");
    const r = submit(dir, "--quick");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /실패 {2}주어진 파일 — 받은 그대로 둬야 하는 파일이 바뀜: data\/items\.json\(수정 [0-9a-f]+\)/);
  });

  test("마감이 있으면 남은 시간을 붙인다", () => {
    const dir = createProject({ team: { deadline: "2099-01-01 00:00" } });
    assert.match(submit(dir, "--quick").stdout, /submit: 제출 가능.*마감까지 \d+일/);
  });
});

describe("board.mjs: 제출 모드 게이트", () => {
  const SPEC = "# 과제\n\n## 태스크\n- [ ] 1. 목록\n- [ ] 2. 편집\n";
  function withBoard(options) {
    const dir = createProject(options);
    mkdirSync(join(dir, ".cony", "specs"));
    write(dir, ".cony/specs/a.md", SPEC);
    board(dir, "--init", "--goal", "과제", "--spec", "specs/a.md");
    return dir;
  }

  test("제출 전 점검 없이는 완료로 바꿀 수 없고, 통과하면 된다. 그 뒤 코드가 바뀌면 다시 막는다", () => {
    const dir = withBoard();
    let r = board(dir, "--status", "완료");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /제출 전 점검을 돌린 기록이 없습니다/);

    assert.equal(submit(dir, "--quick").status, 0);
    r = board(dir, "--status", "완료");
    assert.match(r.stderr, /--quick 으로만 돌렸습니다/);

    assert.equal(submit(dir).status, 0);
    // .cony/ 만 바뀐 커밋(보고서, 보드)은 통과를 무효로 하지 않는다
    commit(dir, "docs: 보고서");
    r = board(dir, "--status", "완료");
    assert.equal(r.status, 0, r.stderr);

    write(dir, "src/index.ts", "export const a = 3;\n");
    commit(dir, "fix: 마지막 수정");
    r = board(dir, "--status", "완료");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /제출 전 점검 뒤에 내용이 바뀌었습니다/);
  });

  test("제출 모드가 아니면 점검 없이 완료할 수 있다", () => {
    const dir = withBoard({ team: { submission: false } });
    assert.equal(board(dir, "--status", "완료").status, 0);
  });

  test("frozen 파일을 고친 커밋이 있으면 태스크를 DONE으로 옮길 수 없다", () => {
    const dir = withBoard({ team: { frozen: ["data/**"] } });
    board(dir, "--task", "1=progress:fe");
    board(dir, "--task", "1=review:qa");
    write(dir, ".cony/reviews/20261207-1200-qa-task-1.md", "# 검증\n판정: 통과\n");
    write(dir, "data/items.json", "[]\n");
    commit(dir, "test: 데이터 정리");
    const r = board(dir, "--task", "1=done");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /받은 그대로 둬야 하는 파일\(team\.json frozen\)이 바뀌었습니다: data\/items\.json/);
  });

  test("마감까지 남은 시간을 보여 주고, 남겨 둔 시간 안에 새 태스크를 시작하면 알린다", () => {
    const soon = new Date(Date.now() + 30 * 60_000);
    const pad = (n) => String(n).padStart(2, "0");
    const deadline = `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())} ${pad(soon.getHours())}:${pad(soon.getMinutes())}`;
    const dir = withBoard({ team: { deadline } });
    const r = board(dir, "--task", "1=progress:fe");
    assert.match(r.stdout, /마감까지 (29|30)분/);
    assert.match(r.stdout, /남겨 둔 60분 안입니다\. 새 태스크를 시작하지 말고/);
    const far = withBoard({ team: { deadline: "2099-01-01 00:00" } });
    assert.doesNotMatch(board(far, "--task", "1=progress:fe").stdout, /남겨 둔/);
  });
});

describe("guard-instructions: 받은 그대로 둘 파일", () => {
  const hook = (file) => {
    const r = spawnSync("node", [join(HOOKS, "guard-instructions.mjs")], { input: JSON.stringify({ tool_input: { file_path: file } }), encoding: "utf8", env: { ...env, TMPDIR: base } });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };

  test("frozen 파일 수정은 막고, 새로 만드는 것과 다른 파일은 둔다", () => {
    const dir = createProject({ team: { frozen: ["data/", "server.mjs"] } });
    const denied = hook(join(dir, "data", "items.json"));
    assert.equal(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /받은 그대로 둬야 하는 파일/);
    assert.equal(hook(join(dir, "data", "new.json")), null);
    assert.equal(hook(join(dir, "src", "index.ts")), null);
    assert.ok(!existsSync(join(dir, "server.mjs")));
    assert.equal(hook(join(dir, "server.mjs")), null);
  });
});
