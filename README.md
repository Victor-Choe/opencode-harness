# opencode-harness

[Victor-Choe/opencode-harness](https://github.com/Victor-Choe/opencode-harness)는 OpenCode V2.5.1용 **멀티 에이전트 설정**과 **실행 통계 플러그인**을 함께 제공합니다. 설정은 기본 에이전트·모델·권한을 지정하고, 플러그인은 실행을 관측하고 작업 판정을 기록하는 `harness_outcome`을 제공합니다.

## 한 번 설치하기

Linux, Node.js 24.22 이상, npm, 로컬 파일 시스템을 기준으로 합니다. **본인만 쓸 수 있는 전용 작업 폴더**에 적용할 저장소들과 나란히 clone하세요. 설치 범위는 clone의 바로 위 폴더와 그 아래 **모든** 프로젝트입니다. 홈·전역 설정 폴더·다른 Git 저장소 안에는 설치하지 마세요.

```text
workspace/
├── opencode-harness/    ← 이 이름 필수
│   ├── config/          ← Git 원본: workspace.jsonc + .agent/
│   ├── dist/            ← 설치 시 빌드
│   └── data/            ← 최초 사용 시 생성, Git 제외
├── opencode.jsonc       → opencode-harness/config/workspace.jsonc
├── .agent/              ← 디렉터리는 유지, 지정 파일만 상대 링크
│   ├── roles/qa.md      → ../../opencode-harness/config/.agent/roles/qa.md
│   └── plans/           ← 설치 대상 아님
├── app/
└── service/packages/api/
```

예: `workspace/`에서 `git clone https://github.com/Victor-Choe/opencode-harness.git` 후 `cd opencode-harness`. 이후 명령은 모두 clone 루트 기준입니다.

**기존 설정을 병합하지 않고 통째로 교체합니다.** 먼저 `node scripts/install.mjs --check`로 대상과 `create` / `replace` / `unchanged` 목록을 확인하세요. 이 명령은 빌드하거나 쓰지 않습니다. 설정·링크·플러그인 파일을 동시에 편집하거나 설치하지 마세요. 기존 통계를 옮길 경우 아래 **H2 통계 이전**을 먼저 읽으세요.

설치는 **한 명령**입니다.

```sh
npm run setup
```

- `node scripts/install.mjs --apply`도 같은 동작입니다. 사전 검사 → clone 내 임시 폴더에서 `npm ci --ignore-scripts`와 TypeScript 빌드 → 재검사 → npm이 관리하는 `node_modules/`와 빌드 결과 교체 → 프롬프트 링크 → 설정 링크 순입니다. 의존성 설치 스크립트는 실행하지 않습니다. 빌드 실패 시 기존 플러그인과 상위 설정은 유지됩니다.
- [V2 설정](https://opencode.ai/docs/config)은 상위 디렉터리를 탐색합니다. `{file:.agent/...}`와 [플러그인 경로](https://opencode.ai/docs/plugins)는 원본의 실제 경로가 아니라 발견한 `workspace/opencode.jsonc` 기준입니다. `./opencode-harness`는 로컬 폴더이며 npm 동명 패키지와 무관합니다. 플러그인 ID는 `victor-choe-harness`입니다.
- 원본 이름을 `config/workspace.jsonc`로 둔 이유는 `config/` 아래에서 실행해도 같은 설정과 플러그인을 두 번 발견하지 않도록 하기 위해서입니다. clone 루트·형제 저장소·깊은 하위 폴더 모두 별도 등록이 필요 없습니다. 다른 설정에 플러그인을 중복 등록하지 마세요. 가까운 설정이나 `.opencode` 설정, 관리 정책이 우선할 수 있습니다.

## 에이전트와 인증

- 기본 `lead`는 단일 작업을 난이도에 따라 `worker-lite` / `worker` / `worker-hard`에 직접 배정합니다. 의존성이 있는 복합 작업만 `orchestrator`가 조율합니다. `experimental.subagent_depth`는 2입니다.
- `scout`는 탐색, `qa`는 허용된 고정 명령으로 독립 검증, `reviewer`는 읽기 전용 검토를 담당합니다. 계획과 검토 자료는 배포하지 않습니다. 작업 중 생성되는 `.agent/plans/`와 `.review/`는 작업 위치에서 별도로 관리하세요.
- `config/workspace.jsonc`에서 모델·단계 제한·권한을 먼저 확인하세요. 예를 들어 일반 push는 확인을 요청하고 강제 push와 `sudo`는 차단합니다. 허용된 테스트·빌드도 저장소 코드를 실행하므로 신뢰하는 저장소에서만 사용하세요.
- 모델 사용에는 **각자** OpenAI (`openai`), Claude Agent (`claude-agent`), OpenCode Go (`opencode-go`) 연결과 해당 모델 사용 권한·구독 또는 크레딧이 필요합니다. 인증은 OpenCode에서 별도로 진행하세요. 모델이 제공되지 않으면 해당 역할이 실패할 수 있으며 자동 대체하지 않습니다.

### 권한표

OpenCode 2.5.1 기본값과 이 설정을 합친 결과입니다. `공통` 셸은 일반 명령 허용, 일반 push·reset·clean·rm 및 지정 운영 명령 확인, sudo·강제 push 패턴 차단입니다. `외부`는 `external_directory` 권한입니다. 실제 적용값은 해당 작업 위치에서 `opencode debug agents`로 확인하세요.

| 에이전트 | 읽기·검색 | 편집 | 셸 | 하위 호출 | 외부 |
|---|---|---|---|---|---|
| lead | 허용 | 차단 | Git 조회 2개 외 확인 | 지정 7종 | 허용 |
| orchestrator | 로컬 | `.agent/plans/*.md` | 차단 | 지정 6종 | 차단 |
| scout | 로컬·웹 | 차단 | 차단 | 차단 | 차단 |
| qa | 로컬 | 차단 | 고정 Git·검사·빌드 | 차단 | 차단 |
| reviewer | 로컬 | 차단 | 고정 Git 조회 | 차단 | 차단 |
| worker-lite | 로컬 read·glob | `VERSION`, `version.txt` | 고정 Git 조회·검사·빌드 | 차단 | 차단 |
| worker, worker-hard | 허용 | 허용 | 공통 | 차단 | 허용 |
| explore | 로컬·웹 | 차단 | 공통 | 차단 | 허용 |
| general | 허용 | 허용 | 공통 | 차단 | 허용 |
| build, compaction | 허용 | 허용 | 공통 | 허용 | 허용 |
| plan | 허용 | `~/.opencode/plan/` | 공통 | 허용 | 허용 |
| title, summary | 예제 파일만 | 차단 | 공통 확인 패턴만 확인 | 차단 | 차단 |

- 모든 역할에서 `read`의 `*.env*`를 차단하고 `*.env.example`만 예외로 둡니다. 기존 `lead`·일반 작업자 등의 `.env`/`.env.*` 기본값은 확인이었습니다. `read` 규칙은 셸·Git diff·빌드 출력이나 검색 내용까지 차단하지 않습니다. `grep` 권한은 경로가 아닌 검색식에 적용되므로 `worker-lite`는 로그를 `read`로만 조회합니다.
- `worker-lite`는 작업 위치와 그 하위의 두 파일명만 편집할 수 있습니다. 버전 숫자만 바꾸라는 제한과 `WRITE_SCOPE`/`READ_ONLY`는 지시문입니다. 매니페스트 변경, Git 쓰기, `.review/` 자료 관리와 허용 목록 밖 명령은 `worker`에 배정합니다. 빌드·테스트 스크립트 자체의 파일 쓰기는 격리되지 않습니다.
- `lead`는 작업자 3종·scout·qa·reviewer·orchestrator, `orchestrator`는 자신을 제외한 6종을 호출합니다. 깊이 제한과 정책은 별도로 적용됩니다. 표의 내장 역할은 권한 규칙 기준이며 숨은 시스템 역할이 실제로 도구를 호출한다는 뜻은 아닙니다.

## 교체 범위와 업데이트

- 대상은 `../opencode.jsonc`와 `../.agent/` 아래 `style.md`, `protocol.md`, `roles/{lead,orchestrator,qa,reviewer,scout,worker,worker-hard,worker-lite}.md`, `templates/{discovery,escalation,result,review,task}.md` **총 16개**입니다. 기존 로컬 QA 안내, 추가 플러그인·권한·주석 등도 예외 없이 백업 후 교체합니다.
- 일반 파일과 잘못되거나 끊긴 파일 링크는 내용과 무관하게 교체합니다. 링크가 가리키는 파일은 건드리지 않습니다. 올바른 상대 링크는 다시 쓰지 않습니다. `.agent/plans/`, 목록 밖 파일·링크, 다른 저장소·전역 설정·통계 DB는 설치 대상이 아닙니다.
- 다른 이름의 clone, 상위 `opencode.json` 또는 clone 루트의 직접 설정, 관리 디렉터리·원본의 심볼릭 링크, 대상 위치의 디렉터리·하드 링크 등은 중단 사유입니다. 충돌한 별도 설정은 직접 검토하세요. 우회하려고 디렉터리 전체를 지우지 마세요.
- 링크를 통해 저장하면 **Git 원본이 바뀝니다**. 일부 편집기는 링크를 일반 파일로 바꾸므로 `config/`에서 직접 수정하세요. 비밀 정보는 넣지 마세요. 설정·프롬프트 내용 변경은 재설치 없이 반영됩니다. 감시가 놓친 변경은 TUI `/reload`로 다시 읽으세요.
- 자동 업데이트하지 않습니다. `git pull` 전 권한·모델·프롬프트·코드 변경을 검토하고 신뢰하는 변경만 받으세요. 새 관리 파일이나 플러그인 코드·의존성 변경 시 `npm run setup`을 다시 실행합니다. 작업 폴더 전체를 함께 이동하면 상대 링크가 유지되지만 clone만 이동·삭제하거나 이름을 바꾸면 끊깁니다.

## 백업과 복원

- 변경이 있으면 `Backup:`에 표시된 상위 폴더의 `../.opencode-harness-XXXXXX/`(권한 `0700`)에 `changes.json`과 교체 전 파일·링크 자체를 같은 상대 경로에 `.before`를 붙여 보관합니다. 예: `opencode.jsonc.before`, `.agent/roles/qa.md.before`. 백업에는 개인 설정이 있을 수 있으므로 공개하거나 Git에 넣지 마세요.
- 설치 도중 오류가 나면 역순 복구를 시도합니다. 여러 파일을 한꺼번에 바꾸는 원자적 작업은 아닙니다. 강제 종료나 `Rollback incomplete`가 발생하면 백업과 실제 상태를 대조하세요. `changes.json`은 변경 예정 목록이므로 `.before`가 없는 `replace`는 임의로 삭제하지 마세요.
- 복원·해제 전 해당 설정을 사용하는 호스트를 중지하고, 이후 수정이 있다면 따로 보관하세요. 최근 백업부터 역순으로 `changes.json`의 `file`마다 상위 디렉터리가 실제 디렉터리이고 `readlink` 결과가 `link`와 같은지 확인합니다. 다르면 중단하고 수동으로 비교하세요.
- `replace`는 해당 `.before`를 원래 위치로 **이동**합니다(예: `mv -T -- ../.opencode-harness-XXXXXX/.agent/roles/qa.md.before ../.agent/roles/qa.md`, 실제 백업 이름 사용). `create`는 확인한 링크만 `unlink`로 해제합니다. 프롬프트부터 처리하고 `../opencode.jsonc`를 마지막에 복원하세요. `.agent/` 전체나 원본은 지우지 마세요. 예전 설정도 플러그인을 참조한다면 clone을 유지하세요.

## 확인하기

`node scripts/install.mjs --check`에서 16개 모두 `unchanged`인지 확인합니다. 형제 저장소 및 깊은 하위 폴더에서 OpenCode **TUI**의 새 세션 기본값이 `lead`인지 확인하고 `/harness-stats`를 실행합니다. 목록이 갱신되지 않으면 `/reload`를 사용하세요. 처음에는 0건이 정상입니다.

## 통계 읽기

`/harness-stats`는 TUI에서 서버의 읽기 전용 RPC를 한 번 호출합니다. 조회 시 모델을 호출하거나 세션에 메시지를 추가하지 않습니다. 기록에 따라 **작업 품질 / 품질(에이전트·모델별) / 사용량 / 에이전트별 / 모델별 / 트리별 / 세션별 / 최근 기록** 중 하나를 선택합니다. 긴 목록은 12행씩 나눕니다.

### 작업 품질

사용자가 입력할 필요 없이 지정된 에이전트가 `harness_outcome`을 호출합니다. 기록을 위해 도구 호출과 후속 모델 단계가 추가될 수 있습니다. 사용자 요청 한 건과 구현 작업 한 건은 다릅니다. `worker-lite`, `worker`, `worker-hard` 중 하나가 첫 단계를 시작한 세션을 작업 하나로 잡고, **최초 담당 에이전트와 모델·variant**에 결과를 귀속합니다. 조회·리뷰 전용 요청과 작업자 시작이 관측되지 않은 요청은 분모에 없습니다.

| 호출자 | 허용 상태 | 기록 시점 |
|---|---|---|
| lead | `success`, `failed`, `blocked` | 직접·조율 작업별로 증거 확인 후 최종 판정 한 번 |
| 직접 배정한 lead 또는 orchestrator | `rework`, `escalated` | 수정 재요청 또는 새 세션으로 실제 승급 시 |
| reviewer | `pass`, `changes_required`, `inconclusive` | 해당 작업의 각 검토 회차 |
| qa | `verified`, `failed`, `unverified` | 해당 작업의 각 검증 회차 |

나머지 역할은 도구를 사용할 수 없습니다. 실행 컨텍스트에서 호출 역할과 세션을 확인합니다. `task_id`는 중복될 수 있는 짧은 TASK 번호 대신 **최초 작업자의 sessionID**입니다. 에이전트가 검사 요청에 이 ID와 종류별 `round`(1부터)를 전달합니다. 같은 작업·종류·회차는 처음 기록한 값만 인정하고, lead의 최종 판정은 한 번만 받습니다. 같은 작업을 새 회차로 다시 검증하는 것은 별도 판정입니다. QA 실패와 lead의 최종 실패는 별개입니다.

- **라벨 수집률** = 최종 판정이 있는 작업 / 관측한 작업. 미판정(`UNKNOWN`)에는 진행 중이거나 호출을 빠뜨린 작업도 포함됩니다.
- **성공률** = `success` / (`success` + `failed`). 외부 사유로 막힌 `blocked`와 미판정은 따로 표시합니다.
- **재작업률** = 한 번 이상 `rework`가 있는 최종 판정 작업 / 최종 판정 작업. 재시도·승급을 자동으로 재작업으로 보지 않습니다.
- **리뷰 반려율** = `changes_required` / (`pass` + `changes_required`). 검토 **회차** 기준이며 `inconclusive`는 별도 표시합니다.

분모가 없으면 `—`입니다. 판정은 모델이 보고한 값입니다. 미판정 편향과 고위험 작업에 집중되는 리뷰 표본을 감안해 수집률과 분모를 함께 보세요. 기록 실패 시 본 작업은 계속하며, 본문을 파싱해 빠진 판정을 추정하지 않습니다.

### 사용량과 에스컬레이션

- `session.created`의 부모 관계로 루트와 자손을 묶습니다. **세션별**은 해당 세션 자체, **트리별**은 루트와 모든 자손의 합계입니다. 두 화면을 더하지 마세요. ID는 해시 앞 10자로 표시합니다. 단계 종료나 승급이 있는 세션만 표시하며, 루트 하나에 여러 사용자 요청이 포함될 수 있습니다. 생성 이벤트를 놓치면 임시 루트로 표시하며, 나중에 관계가 관측되면 합칩니다.
- `session.step.started`의 에이전트·제공사·모델·variant를 종료 이벤트와 연결합니다. `ended`와 사용량이 제공된 `failed`를 포함합니다. 토큰은 비캐시 입력 + 출력 + 추론 + 캐시 읽기 + 쓰기입니다. 괄호의 캐시는 읽기/쓰기 순입니다. 비용은 **OpenCode가 보고한 USD**입니다. 제공사 값 또는 카탈로그 추정치이며 가격 정보가 없어도 0일 수 있습니다. 실제 청구액이나 구독 잔액과 다를 수 있습니다.
- 시작을 놓친 단계는 `?`로 합산합니다. 사용량 필드가 없거나 유효하지 않으면 해당 항목은 합계에서 제외하고 누락 건수를 표시합니다. `—`는 전부 미보고, `*`는 부분 합계입니다.
- 같은 세션에서 `session.agent.selected`의 `previous → agent`로 승급을 셉니다. 트리별 `승급 a/b/c`는 `lite → worker`, `worker → hard`, `lite → hard`(건너뛰기) 순서입니다. **승급 세션 단계별 비용**은 승급 전 시도를 포함한 해당 세션들의 등급별 합계입니다. 전체 등급별 합계는 에이전트별 화면에 있습니다.
- 불가피하게 새 세션으로 승급하면 배정자가 `status: "escalated"`에 최초 `task_id`와 `next_session_id`를 전달합니다. 같은 부모 아래의 상향 전환만 순서대로 연결합니다. 연결된 세션은 품질 집계에서 한 작업이며 각각의 사용량은 그대로 남습니다. 연결 신호가 없으면 별도 작업으로 남습니다. 직접 hard 배정·재시도·형제 세션 순서는 승급으로 추정하지 않습니다. 승급 자체는 실패 판정이 아닙니다.

### 최근 기록

- **실행 종료**: 관측된 `session.execution.succeeded/failed/interrupted` 합계와 실패·중단 건수입니다. 정상 종료는 작업 성공, 테스트 통과 또는 답변 품질을 뜻하지 않습니다.
- **단계**: `session.step.started`의 `data.started`부터 `ended/failed` 또는 `first-token`의 `created`까지의 차이(ms)입니다. `failed`와 `finish: "error"`를 실패로 셉니다. 서버 시계 변경이나 이벤트 발행 지연의 영향을 받으며, 도구 대기 등도 포함될 수 있어 순수 모델 지연은 아닙니다.
- **도구**: `session.tool.called`부터 `success/failed`까지의 시간입니다. 단계와 도구 시간은 중복될 수 있습니다. **재시도 예약**은 `session.retry.scheduled` 건수이며 실제 재호출 횟수가 아닙니다.
- 평균 옆 괄호는 시간을 측정한 건수입니다. 시작을 놓치면 건수만 세고, 알 수 없는 이름과 시간은 `?`, `—`로 표시합니다. 누적 시간 상위 3개를 에이전트·제공사/모델 조합별, 도구별로 각각 표시합니다.

## 통계 저장과 초기화

OpenCode 자체 DB나 관측 중인 프로젝트가 아닌 **플러그인 clone의 `data/harness.db`** 한 곳에만 저장합니다. 플러그인 모듈 위치 기준이므로 작업 디렉터리·형제 프로젝트·`XDG_DATA_HOME`에 따라 달라지지 않습니다. 다른 경로로 대체 저장하지 않습니다. `data/` 전체와 SQLite 보조 파일은 Git에서 제외됩니다. 강제 추가하거나 clone과 함께 공개하지 마세요.

새 `data/`는 `0700`, DB와 보조 파일은 `0600`입니다. 전용 디렉터리·파일의 소유자와 권한을 확인하고 심볼릭 링크와 다중 하드 링크 파일을 거부합니다. 로컬 디스크를 사용하세요. 권한 오류가 나면 링크를 따라 권한을 바꾸지 말고 실제 경로를 확인하세요.

**기존 clone DB 업그레이드:** `npm run setup`으로 새 모듈까지 빌드합니다. 첫 조회 또는 기록 시 `usage_sessions`·`usage_events`·`task_owners`·`task_marks`와 인덱스를 추가하고 기존 기록은 보존합니다. DB 삭제나 별도 변환은 필요 없습니다. 과거 표본에 없는 사용량과 판정은 소급 계산하지 않습니다. 아래 H2 이전도 과거 `samples`만 가져옵니다.

**초기화:** 이 clone을 사용하는 모든 호스트에서 플러그인을 해제하거나 서버를 중지하세요. TUI 창만 닫아도 백그라운드 서비스는 남을 수 있습니다. DB가 닫혔고 `data/`가 이 clone 안의 실제 디렉터리인지 확인한 뒤, clone 루트에서 아래 파일만 지우세요.

```sh
rm -f -- data/harness.db data/harness.db-wal data/harness.db-shm data/harness.db-journal
```

다시 사용하면 빈 DB로 시작합니다. 이전 기록은 자동으로 가져오지 않습니다. 설치를 되돌려도 DB는 남습니다.

### H2 통계 이전 (선택, 한 번만)

1. 이전 기록이 필요 없다면 이 단계를 건너뛰세요. 이전 DB는 그대로 둡니다. 옮기려면 먼저 이 clone을 쓰는 모든 호스트를 중지하고 기존 `XDG_DATA_HOME`과 사용자 계정을 유지하세요.
2. `npm run setup`으로 새 버전을 빌드한 다음 **호스트를 다시 열기 전에** clone 루트에서 `node scripts/migrate-h2.mjs`를 실행합니다. 대상 DB나 보조 파일이 하나라도 있으면 중단합니다. 기존 기록과 병합하거나 덮어쓰지 않습니다.
3. 이 명령만 `${XDG_DATA_HOME:-$HOME/.local/share}/opencode-harness/harness.db`를 읽기 전용으로 엽니다. SQLite의 단일 조회 시점에 커밋된 WAL까지 포함해 검증한 통계 행만 새 DB에 저장합니다. 조회 이후 추가된 기록은 포함되지 않습니다. WAL 사용 중 DB 파일만 따로 복사하지 마세요.
4. 성공하면 호스트를 다시 열고 원래 프로젝트에서 `/harness-stats`를 확인하세요. 실패하면 기존 DB를 백업으로 유지하고 원본·대상의 권한, 링크, 잠금과 빌드 버전을 확인하세요. 기존 DB를 삭제하거나 새 DB 위에 복사하지 마세요.

## 범위와 한계

- 구독 이후 디렉터리와 워크스페이스가 정확히 일치하는 이벤트만 셉니다. 위치가 없거나 다른 이벤트는 제외하며, 이전 세션 이력을 조회하거나 누락분을 복구하지 않습니다.
- 프로젝트·디렉터리·워크스페이스 조합별로 **사용량과 품질은 최근 128개 루트 트리**를 보존합니다. 가장 오래된 트리와 자손, 관련 이벤트·판정을 함께 지웁니다. 긴 트리는 128행을 넘어도 유지되므로 디스크 사용량은 가변적입니다. 이미 지운 세션을 재개하면 이후 관측분만 남습니다.
- 시간·오류 진단용 `samples`는 실행 종료, 단계 종료, 도구 종료, 재시도 예약을 합쳐 **최근 128행**을 유지합니다. 두 통계의 관측 구간이 다릅니다. 같은 이벤트의 부분 관측값은 합쳐 한 번만 셉니다. 진행 중인 단계·도구는 메모리에 최대 256건만 유지합니다.
- 시각, 해시 키(세션·부모·작업·호출자·이벤트), 허용된 식별자(그 외는 `#` 해시 별칭), 상태·회차·시간, 승급 종류와 사용량 수치만 기록합니다. `harness_outcome`은 정해진 상태·회차와 해시 변환용 ID만 받습니다. 통계 DB에 도구 인자·출력 원문, 제목·프롬프트·응답·코드·오류 원문·인증 정보를 저장하지 않습니다. OpenCode 자체의 도구 호출 내역은 별개입니다.
- **일부 기록 누락 경고**는 이번 로드 중 오류가 있었다는 뜻입니다. DB 잠금(대기 한도 100ms)이나 장애로 놓친 기록은 다시 쓰지 않고 다음 이벤트부터 계속 수집합니다. **수집 중단**은 구독이 끝났다는 뜻입니다. 중단 동안의 이벤트는 빠집니다.
- SQLite WAL을 사용합니다. 장애 시 최근 기록이 유실될 수 있습니다.
- 정확한 모델 요청 수와 사용자가 실제로 결과를 수용했는지는 측정하지 않습니다.

개발 검증: 의존성이 없으면 별도 개발용 clone에서 `npm ci --ignore-scripts`를 실행하세요. `npm run typecheck`와 `npm test`는 사용 중인 `dist/`를 바꾸지 않습니다. 테스트는 임시 빌드와 격리된 설치·DB를 사용합니다. Bun 1.4.3 검증은 개발용 clone에서 `npm run build` 후 `bun --no-install test/bun-smoke.mjs`로 V2 호스트 로더와 `bun:sqlite`를 확인합니다. Node 24에서는 `node:sqlite`를 사용합니다.

### 호스트 동작 확인 근거

[@opencode/core 2.5.1 배포본](https://registry.npmjs.org/@opencode/core/-/core-2.5.1.tgz)의 `package/dist/chunks/` 기준입니다. 다른 버전에서는 달라질 수 있습니다.

- `project-bnqjgdcp.js:83–110`, `project-ad4rmaej.js:197–206,264`: 상위 설정 탐색 시 발견한 경로를 문서 경로로 유지합니다. `project-n8745r9h.js:43–70`, `project-schhwvb8.js:102–108`은 이 경로 기준으로 파일과 플러그인 상대 경로를 해석합니다.
- `database/sqlite.bun.js`(배포본 `package/dist/` 기준)와 `project-y3yt9r1j.js:110–144`: Bun SQLite 및 로컬 플러그인 로딩 경로입니다.
- `project-k40f3mye.js:678–695`, `project-r8hdaqg2.js:383–405,428–444`: 구독마다 새 실시간 큐를 만들며 자동 재생하지 않습니다. 별도 `replay`가 발행하는 이벤트에는 `location`이 없어 제외됩니다.
- `project-p4jxmhbf.js:57–78`, `project-s23yt7a2.js:69–76`, `project-r8hdaqg2.js:289–299`: 단계 시작 시각과 이벤트 생성 시각 모두 `Clock.currentTimeMillis`를 사용합니다.
- `project-mhd7he0a.js:121–141`, `project-1cdmfdeq.js:125–133`: 기존 하위 세션의 담당자를 바꾸면 해당 역할 모델로 전환하고 이전·새 담당자를 발행합니다. `project-g9h3wc5n.js:18–56`, `project-p4jxmhbf.js:223–238`은 토큰 분류와 비용 계산·발행 근거입니다.
