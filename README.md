# opencode-harness

[Victor-Choe/opencode-harness](https://github.com/Victor-Choe/opencode-harness)는 OpenCode V2.5.1용 **멀티 에이전트 설정**과 **실행 통계 플러그인**을 함께 제공합니다. 설정은 기본 에이전트·모델·권한을 지정하고, 플러그인은 실행을 관측할 뿐 모델·권한·재시도 정책을 바꾸지 않습니다.

## 한 번 설치하기

Linux, Node.js 24.22 이상, npm, 로컬 파일 시스템을 기준으로 합니다. 적용할 저장소를 **함께 담은 전용 폴더**에 이 저장소를 일반 clone하세요. 홈 디렉터리나 다른 프로젝트 내부에 설치하지 마세요. 상위 폴더 아래 **모든** 프로젝트에 영향을 줍니다.

```text
workspace/
├── opencode-harness/    ← clone (이름 변경 가능)
│   ├── bundle/          ← 비활성 opencode.jsonc.in + .agent/ 원본
│   └── dist/            ← 설치 시 빌드
├── opencode.jsonc       ← 설치 시 생성 또는 플러그인 등록
├── .agent/              ← roles/, templates/, protocol.md, style.md
├── app/
└── service/packages/api/
```

예: `workspace/`에서 `git clone https://github.com/Victor-Choe/opencode-harness.git` 후 `cd opencode-harness`. clone 루트에서 아래 **한 명령**을 실행합니다.

```sh
node scripts/install.mjs --apply
```

- 쓰기 없이 먼저 보려면 `node scripts/install.mjs --check`. 설치 중에는 같은 설정을 편집하거나 다른 설치를 실행하지 마세요.
- 사전 검사 → clone 안에서 `npm ci --ignore-scripts`와 TypeScript 빌드 → 재검사 → 누락된 지정 파일만 복사 → 설정을 마지막에 게시합니다. npm 설치 훅은 없습니다. 전역 설정·인증·MCP와 다른 저장소는 수정하지 않습니다.
- `../opencode.jsonc`의 `"plugins": ["./opencode-harness"]`는 실제 clone 이름을 사용합니다. npm의 동명 패키지와 무관합니다. 플러그인 ID는 `victor-choe-harness`입니다. 설치 후 clone을 옮기거나 삭제하면 참조가 끊깁니다.
- [V2 설정](https://opencode.ai/docs/config)은 상위 디렉터리까지 탐색합니다. `{file:.agent/...}`와 [플러그인 상대 경로](https://opencode.ai/docs/plugins)는 설정 파일 기준입니다. 형제 저장소나 깊은 하위 폴더에 추가 설치할 필요가 없습니다. 더 가까운 설정이나 `.opencode` 설정, 관리 정책이 우선할 수 있습니다.

## 에이전트와 인증

- 기본 `lead`는 단일 작업을 난이도에 따라 `worker-lite` / `worker` / `worker-hard`에 직접 배정합니다. 의존성이 있는 복합 작업만 `orchestrator`가 조율합니다. `experimental.subagent_depth`는 2입니다.
- `scout`는 탐색, `qa`는 허용된 고정 명령으로 독립 검증, `reviewer`는 읽기 전용 검토를 담당합니다. 계획과 검토 자료는 배포하지 않습니다. 작업 중 생성되는 `.agent/plans/`와 `.review/`는 작업 위치에서 별도로 관리하세요.
- `bundle/opencode.jsonc.in`에서 모델·단계 제한·권한을 먼저 확인하세요. 예를 들어 일반 push는 확인을 요청하고 강제 push와 `sudo`는 차단합니다. 허용된 테스트·빌드도 저장소 코드를 실행하므로 신뢰하는 저장소에서만 사용하세요.
- 모델 사용에는 **각자** OpenAI (`openai`), Claude Agent (`claude-agent`), OpenCode (`opencode`, `opencode-go`) 연결과 해당 모델 사용 권한·구독 또는 크레딧이 필요합니다. 인증은 OpenCode에서 별도로 진행하세요. 모델이 제공되지 않으면 해당 역할이 실패할 수 있으며 자동 대체하지 않습니다.

## 기존 설정과 되돌리기

- 같은 파일은 유지합니다. 설치 전 원본과 같은 설정은 전체 행 `//` 주석·빈 줄·줄바꿈 차이를 허용하고 원문에 등록 한 줄만 추가합니다. 검토한 기존 환경의 QA 안내는 일치하는 해시일 때만 그대로 둡니다.
- 다른 설정 키·기존 플러그인·서식 차이, 별도 `opencode.json`, 관리 파일 충돌, 심볼릭 링크 등은 자동 병합하지 않고 중단합니다. `--check`에서 충돌한 파일을 직접 비교하세요. 재실행 시 clone은 다시 빌드하지만 동일한 상위 파일은 다시 쓰지 않습니다.
- 기존 설정을 바꿀 때 `Backup:`에 표시된 `../.opencode-harness-XXXXXX/opencode.jsonc.before`에 원본을 보관합니다. 설치 출력의 `Create:` 목록과 백업 위치를 기록하세요. 복사 중 I/O 오류가 나면 새 파일 일부가 남을 수 있습니다.
- 되돌릴 때 먼저 현재 설정의 후속 변경을 확인하고 별도 보관하세요. 이후 변경이 없다면 백업을 `../opencode.jsonc`로 복원하고, 최초 설치였다면 이번에 만든 설정만 제거하세요. 후속 변경이 있다면 백업과 비교해 등록 항목만 수동으로 되돌리세요. 마지막으로 참조가 없고 **이번에 만든 뒤 변경되지 않은** `Create:` 파일만 제거합니다. `.agent` 전체나 기존 계획은 삭제하지 마세요.

## 확인하기

`--check`에서 `opencode.jsonc: unchanged`를 확인합니다. 형제 저장소 및 깊은 하위 폴더에서 OpenCode **TUI**의 새 세션 기본값이 `lead`인지 확인하고 `/harness-stats`를 실행합니다. 목록이 갱신되지 않으면 `/reload`를 사용하세요. 처음에는 0건이 정상입니다.

## 통계 읽기

명령은 서버의 읽기 전용 RPC로 통계를 가져와 대화 상자에 표시합니다. 모델을 호출하거나 세션에 메시지를 추가하지 않습니다. GUI·서버 명령 목록에는 등록되지 않습니다.

- **실행 종료**: 관측된 `session.execution.succeeded/failed/interrupted` 합계와 실패·중단 건수입니다. 정상 종료는 작업 성공, 테스트 통과 또는 답변 품질을 뜻하지 않습니다.
- **단계**: `session.step.started`의 `data.started`부터 `ended/failed` 또는 `first-token`의 `created`까지의 차이(ms)입니다. `failed`와 `finish: "error"`를 실패로 셉니다. 서버 시계 변경이나 이벤트 발행 지연의 영향을 받으며, 도구 대기 등도 포함될 수 있어 순수 모델 지연은 아닙니다.
- **도구**: `session.tool.called`부터 `success/failed`까지의 시간입니다. 단계와 도구 시간은 중복될 수 있습니다. **재시도 예약**은 `session.retry.scheduled` 건수이며 실제 재호출 횟수가 아닙니다.
- 평균 옆 괄호는 시간을 측정한 건수입니다. 시작을 놓치면 건수만 세고, 알 수 없는 이름과 시간은 `?`, `—`로 표시합니다. 누적 시간 상위 3개를 에이전트·제공사/모델 조합별, 도구별로 각각 표시합니다.

## 범위와 한계

- 구독 이후 디렉터리와 워크스페이스가 정확히 일치하는 이벤트만 셉니다. 위치가 없거나 다른 이벤트는 제외하며, 이전 세션 이력을 조회하거나 누락분을 복구하지 않습니다.
- OpenCode 자체 DB나 프로젝트가 아닌 **서버 사용자 전용 SQLite** `${XDG_DATA_HOME:-$HOME/.local/share}/opencode-harness/harness.db`에 저장합니다. 이전 플러그인 저장소에서 이관하지 않고 새로 시작합니다. 새 디렉터리 권한은 `0700`, 파일은 `0600`입니다. 권한과 링크는 전용 `opencode-harness/` 디렉터리와 DB 파일(보조 파일 포함)에서만 검사하며, 그 위의 상위 경로는 검사하지 않습니다.
- 프로젝트·디렉터리·워크스페이스 조합별로 실행 종료, 단계 종료, 도구 종료(각각 실패 포함), 재시도 예약 기록을 모두 합쳐 **최근 128행**을 유지합니다. 작업 128개를 뜻하지 않습니다. 같은 이벤트의 부분 관측값은 합쳐 한 번만 셉니다. 진행 중인 단계·도구는 메모리에 최대 256건만 유지합니다.
- 시각, 해시 키, 허용된 식별자(그 외는 `#` 해시 별칭), 상태와 시간만 기록합니다. 프롬프트·응답·코드·도구 인자 및 출력·오류 원문·인증 정보는 읽어 저장하지 않으며 외부로 통계를 보내지 않습니다.
- **일부 기록 누락 경고**는 이번 로드 중 오류가 있었다는 뜻입니다. DB 잠금(대기 한도 100ms)이나 장애로 놓친 기록은 다시 쓰지 않고 다음 이벤트부터 계속 수집합니다. **수집 중단**은 구독이 끝났다는 뜻입니다. 중단 동안의 이벤트는 빠집니다.
- SQLite WAL은 로컬 디스크를 전제로 합니다. 장애 시 최근 기록이 유실될 수 있습니다. 설정을 되돌려도 통계는 남습니다. 삭제가 필요하면 플러그인을 쓰는 모든 호스트에서 해제한 뒤 전용 `harness.db` 및 그 `-wal`, `-shm`, `-journal` 파일만 함께 처리하세요.
- 작업별 성패, 정확한 모델 요청 수, 토큰·비용, 모델 변형별 통계는 제공하지 않습니다.

개발 검증: `npm ci --ignore-scripts`, `npm run typecheck`, `npm test`(빌드 및 격리된 설치·SQLite·명령 테스트). 별도 Bun 1.4.3 환경에서는 빌드 후 `bun --no-install test/bun-smoke.mjs`로 V2 호스트 로더와 `bun:sqlite`를 확인합니다. Node 24에서는 `node:sqlite`를 사용합니다.

### 호스트 동작 확인 근거

[@opencode/core 2.5.1 배포본](https://registry.npmjs.org/@opencode/core/-/core-2.5.1.tgz)의 `package/dist/chunks/` 기준입니다. 다른 버전에서는 달라질 수 있습니다.

- `project-bnqjgdcp.js:83–110`, `project-n8745r9h.js:43–70`, `project-schhwvb8.js:102–108`: 상위 설정 탐색과 설정 파일 기준의 파일·플러그인 상대 경로 해석입니다.
- `database/sqlite.bun.js`(배포본 `package/dist/` 기준)와 `project-y3yt9r1j.js:110–144`: Bun SQLite 및 로컬 플러그인 로딩 경로입니다.
- `project-k40f3mye.js:678–695`, `project-r8hdaqg2.js:383–405,428–444`: 구독마다 새 실시간 큐를 만들며 자동 재생하지 않습니다. 별도 `replay`가 발행하는 이벤트에는 `location`이 없어 제외됩니다.
- `project-p4jxmhbf.js:57–78`, `project-s23yt7a2.js:69–76`, `project-r8hdaqg2.js:289–299`: 단계 시작 시각과 이벤트 생성 시각 모두 `Clock.currentTimeMillis`를 사용합니다.
