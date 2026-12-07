import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { durationText, findConyRoot, frozenPatterns, output, parseDeadline, readInput, readTeamConfig } from "./lib.mjs";

const input = readInput();
const root = findConyRoot(input.cwd ?? process.cwd());
if (!root) process.exit(0);

const boardPath = join(root, ".cony", "board.md");
const board = existsSync(boardPath)
  ? readFileSync(boardPath, "utf8").split("\n").slice(0, 80).join("\n")
  : "(보드 없음)";

// 제출 모드는 새 세션에서 이어받을 때 놓치기 쉬워서(절차가 별도 파일에 있다) 여기서 한 번 알린다.
const team = readTeamConfig(root);
const deadline = parseDeadline(team.deadline);
const frozen = frozenPatterns(team);
const submission = team.submission === true
  ? [
      "제출 모드(team.json submission: true)다. 받는 사람이 저장소만 보고 평가한다. /cony:team 을 이어갈 때 팀 스킬 디렉토리의 submission.md 를 먼저 읽는다.",
      "요구사항 추적표는 .cony/requirements.md, 받은 원문은 .cony/brief.md 다. submit.mjs 가 통과해야 보드를 완료로 바꿀 수 있다.",
    ]
  : [];
if (deadline) submission.push(deadline > Date.now() ? `마감 ${team.deadline} (${durationText(deadline - Date.now())} 남음).` : `마감 ${team.deadline} 이 지났다.`);
if (frozen.length) submission.push(`받은 그대로 둬야 하는 파일(수정 금지): ${frozen.join(", ")}`);

output({
  hookSpecificOutput: {
    hookEventName: "SessionStart",
    additionalContext: [
      "이 프로젝트는 cony 하네스를 사용한다. 팀 작업 공간은 .cony/ 이고, 현재 보드는 아래와 같다.",
      "진행 중인 작업을 이어갈 때는 /cony:team 절차를, 진행 상황 질문에는 /cony:status 절차를 따른다.",
      ...submission,
      "",
      board,
    ].join("\n"),
  },
});
