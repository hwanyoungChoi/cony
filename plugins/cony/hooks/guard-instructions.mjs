import { existsSync } from "node:fs";
import { basename, dirname, relative } from "node:path";

import { findConyRoot, frozenPatterns, isFrozenPath, logEvent, output, readInput, readTeamConfig, rememberRoot } from "./lib.mjs";

const input = readInput();
const filePath = input.tool_input?.file_path;
if (!filePath) process.exit(0);

const root = findConyRoot(dirname(filePath));
if (!root) process.exit(0);
rememberRoot(input.session_id, root);

const rel = relative(root, filePath).split("\\").join("/");
if (rel === ".cony/board.md") rememberRoot(input.session_id, root, "lead");
const isProtected = basename(filePath) === "CLAUDE.md" || rel.startsWith(".claude/");
if (!isProtected) {
  // team.json frozen: 받은 그대로 둬야 하는 파일. 처음 만드는 것은 막지 않는다(받은 자료를 넣는 일).
  if (!existsSync(filePath) || !isFrozenPath(rel, frozenPatterns(readTeamConfig(root)))) process.exit(0);
  logEvent(root, { type: "hook", hook: "guard-instructions", decision: "deny", file: rel, frozen: true });
  output({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `[cony] ${rel} 은(는) team.json의 frozen에 있는, 받은 그대로 둬야 하는 파일입니다. 값이 규칙에 어긋나거나 테스트에 걸려도 이 파일을 고쳐서 풀지 마세요. 코드가 그 값을 어떻게 다룰지 정하고(결정 필요), 그 판단을 README의 가정·한계에 적습니다. 정말 바꿔야 하면 사용자에게 확인하세요.`,
    },
  });
  process.exit(0);
}

// "ask" 는 auto 모드에서 자동 승인될 수 있어 보호가 되지 않는다.
logEvent(root, { type: "hook", hook: "guard-instructions", decision: "deny", file: rel });
output({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: `[cony] ${rel} 은(는) 사람이 정한 내용만 들어가는 지침 파일이라 Claude가 수정할 수 없습니다. 사용자가 원한 변경이면 바꿀 내용을 제시하고 사용자가 직접 수정하게 하세요. 팀 작업 중이면 보고서의 "규칙 제안"에 적으세요.`,
  },
});
