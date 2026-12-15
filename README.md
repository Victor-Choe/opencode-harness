# opencode-harness

OpenCode V2.5.1용 **멀티 에이전트 설정**(`config/`)과 **로컬 실행 통계 플러그인**(`src/`)을 함께 제공합니다.

- **설정**: 역할별 모델·권한·프롬프트를 워크스페이스 단위로 일괄 적용합니다.
- **플러그인(`victor-choe-harness`)**: 세션 트리 기반 토큰·비용·승급과 작업 품질(`harness_outcome`)을 로컬 SQLite(`data/harness.db`)에 기록하고 `/harness-stats`로 조회합니다.

---

## 빠른 시작

> **전제**: Linux, Node.js 24.22+, npm, 본인 전용 로컬 작업 폴더. 홈 디렉터리·전역 설정·Git 저장소 루트 안에는 설치하지 마세요.

적용할 프로젝트들과 나란히 `opencode-harness` 이름으로 clone합니다.

```text
workspace/
├── opencode-harness/    ← 이 이름 필수 (config/, dist/, data/)
├── opencode.jsonc       → opencode-harness/config/workspace.jsonc
├── .agent/              → roles/*, templates/*, style.md, protocol.md 상대 링크
├── repo-a/
└── repo-b/
```

```sh
cd workspace/opencode-harness

# 1. 교체 대상 미리 확인 (읽기 전용)
node scripts/install.mjs --check

# 2. 빌드 및 상위 폴더 링크 설치 (기존 설정은 자동 백업 후 교체)
npm run setup
```

### 적용 확인
1. `node scripts/install.mjs --check`에서 16개 대상이 모두 `unchanged`인지 확인합니다.
2. `workspace/` 또는 하위 프로젝트에서 OpenCode TUI를 열거나 `/reload`를 실행합니다.
3. 새 세션의 기본 에이전트가 **`lead`**로 잡히는지 확인하고, **`/harness-stats`**로 통계를 열어봅니다. *(처음엔 0건이 정상)*
4. 실제 적용 권한은 작업 위치에서 `opencode debug agents`로 확인할 수 있습니다.

---

## 에이전트 · 모델 · 권한

사용하는 프로바이더: **OpenAI (`openai`)**, **Claude Agent (`claude-agent`)**, **OpenCode Go (`opencode-go`)**. 각 프로바이더 인증은 OpenCode에서 별도로 진행하세요.

| 에이전트 | 모델 | 역할 | 편집 | 셸 | 하위 호출 |
|---|---|---|---|---|---|
| **lead** *(기본)* | `openai/gpt-6.3-astra#medium` | 라우팅·증거 확인·최종 응답 | 차단 | Git 조회 2개 외 확인 | 7종 전체 |
| **orchestrator** | `claude-agent/opus#high` | 복합 작업 조율·계획 | `.agent/plans/*.md` | 차단 | 자신 외 6종 |
| **worker-lite** | `opencode-go/deepseek-v4.1-flash#high` | 고정 검사·빌드·로그·버전 수정 | `VERSION`, `version.txt` | 고정 Git·검사·빌드 | 차단 |
| **worker** | `openai/gpt-6.3-astra#medium` | 일반 구현·버그 수정·테스트 | 허용 | 공통 | 차단 |
| **worker-hard** | `openai/gpt-6.3-astra#xhigh` | 고난도 설계·디버깅·승급 처리 | 허용 | 공통 | 차단 |
| **scout** | `opencode-go/deepseek-v4.1-flash#low` | 읽기 전용 코드·웹 탐색 | 차단 | 차단 | 차단 |
| **qa** | `opencode-go/deepseek-v4.1-flash#high` | 고정 명령 독립 검증 | 차단 | 고정 Git·검사·빌드 | 차단 |
| **reviewer** | `claude-agent/opus#high` | 읽기 전용 독립 코드 리뷰 | 차단 | 고정 Git 조회 | 차단 |

- **내장 에이전트 오버라이드**: `explore` (`deepseek-v4.1-flash#low`), `general` (`deepseek-v4.1-flash#high`), `compaction` (`claude-agent/sonnet#medium`).
- **공통 보호 규칙**:
  - 모든 역할에서 `read`의 `*.env*` 차단 (`*.env.example`만 예외).
  - `sudo *` 및 강제 push(`--force`, `-f`, `--mirror`, `+ref`) 정책 차단.
  - 일반 `git push`/`reset`/`clean`, `rm`, `docker`, `kubectl`, `helm`, `gh` 운영 명령은 매번 확인(`ask`).
- `experimental.subagent_depth`는 `2`입니다. (`lead` → `orchestrator` → 담당자)

---

## 실행 통계 (`/harness-stats`)

TUI에서 `/harness-stats`를 실행하면 서버의 읽기 전용 RPC로 통계를 가져옵니다. **모델을 호출하지 않으며 대화 기록에 남지 않습니다.**

표시 항목은 기록 유무에 따라 선택 메뉴로 제공됩니다:
- **작업 품질 / 품질(에이전트·모델별)**: 라벨 수집률, 성공률, 재작업률, 리뷰 반려율
- **사용량 / 에이전트별 / 모델별 / 트리별 / 세션별**: 토큰(입력·출력·추론·캐시), 비용(USD), 승급(`lite → worker`, `worker → hard`, `lite → hard`) 횟수 및 승급 세션 단계별 비용
- **최근 기록**: 실행 종료·실패·중단, 재시도 예약, 단계/도구 누적 시간 Top 3

### 작업 품질 라벨 (`harness_outcome`)
사용자 수동 입력 없이 지정된 역할이 종료 시 구조화된 라벨만 기록합니다. 결과는 **최초 담당 작업자(`worker-lite` / `worker` / `worker-hard`)와 모델·variant**에 귀속됩니다.

| 호출자 | 허용 상태 | 기록 시점 |
|---|---|---|
| `lead` | `success`, `failed`, `blocked` | 작업별 증거 확인 후 최종 판정 1회 |
| 배정한 `lead` / `orchestrator` | `rework`, `escalated` | 수정 재요청 또는 새 세션 승급 시 |
| `reviewer` | `pass`, `changes_required`, `inconclusive` | 검토 회차별 |
| `qa` | `verified`, `failed`, `unverified` | 검증 회차별 |

### 저장 위치 및 초기화
- 통계 DB는 프로젝트나 `XDG_DATA_HOME`이 아닌 **플러그인 폴더 내부 `data/harness.db`** 한 곳에만 저장됩니다(`data/`는 `0700`, DB는 `0600`, Git 제외).
- **프롬프트·응답·코드·도구 인자/출력·오류 원문·인증 정보는 저장하지 않습니다.**
- **초기화**: 모든 OpenCode 서버/호스트를 중지한 뒤 clone 루트에서 DB 파일만 삭제하세요.

```sh
rm -f -- data/harness.db data/harness.db-wal data/harness.db-shm data/harness.db-journal
```

---

## 세부 문서

<details>
<summary><strong>설치 범위, 업데이트 및 백업·복원</strong></summary>

### 교체 범위
- 대상은 `../opencode.jsonc`와 `../.agent/` 아래 `style.md`, `protocol.md`, `roles/*.md`(8개), `templates/*.md`(5개) **총 16개**입니다. 기존 설정을 병합하지 않고 백업 후 교체합니다.
- `.agent/plans/`, `.review/`, 목록 밖 파일·링크, 다른 저장소·전역 설정·통계 DB는 건드리지 않습니다.
- 올바른 상대 링크는 다시 쓰지 않으며, 다른 이름의 clone·상위 `opencode.json`·충돌 디렉터리·하드 링크가 있으면 빌드 전에 중단합니다.

### 수정과 업데이트
- 링크를 통해 저장하면 `config/` 원본이 바뀝니다. 직접 `config/`에서 수정하세요.
- `config/` 내용 변경은 재설치 없이 반영됩니다(감시 누락 시 TUI `/reload`).
- 플러그인 코드(`src/`)·의존성·관리 파일 목록이 바뀌면 `npm run setup`을 다시 실행합니다.
- `npm run setup`(`node scripts/install.mjs --apply`)은 사전 검사 → 임시 폴더에서 `npm ci --ignore-scripts` 및 TypeScript 빌드 → 재검사 → `node_modules/`·`dist/` 교체 → 링크 생성 순으로 동작합니다. 빌드 실패 시 기존 설치를 유지합니다.

### 백업과 복원
- 변경이 발생하면 `../.opencode-harness-XXXXXX/`(`0700`)에 `changes.json`과 교체 전 원본(`.before`)을 보관합니다. 개인 설정이 포함될 수 있으므로 공개/커밋하지 마세요.
- 설치 중 오류가 나면 역순 복구를 시도합니다(원자적 교체는 아니므로 `Rollback incomplete` 시 `changes.json`과 대조 필요).
- 수동 복원 시 모든 호스트를 중지한 뒤, 최근 백업부터 역순으로 `changes.json`의 `file`/`link`를 확인하고 `replace`는 `.before`를 원래 위치로 이동(`mv -T`), `create`는 링크만 `unlink`합니다. 프롬프트부터 처리하고 `../opencode.jsonc`를 마지막에 복원하세요.

</details>

<details>
<summary><strong>내장 에이전트 포함 전체 권한표 및 주의사항</strong></summary>

OpenCode 2.5.1 기본값과 `config/workspace.jsonc`를 합친 결과입니다. `공통` 셸은 일반 명령 허용, 운영·파괴 명령 확인(`ask`), `sudo`/강제 push 차단입니다. `외부`는 `external_directory` 권한입니다.

| 에이전트 | 읽기·검색 | 편집 | 셸 | 하위 호출 | 외부 |
|---|---|---|---|---|---|
| `lead` | 허용 | 차단 | Git 조회 2개 외 확인 | 지정 7종 | 허용 |
| `orchestrator` | 로컬 | `.agent/plans/*.md` | 차단 | 지정 6종 | 차단 |
| `scout` | 로컬·웹 | 차단 | 차단 | 차단 | 차단 |
| `qa` | 로컬 | 차단 | 고정 Git·검사·빌드 | 차단 | 차단 |
| `reviewer` | 로컬 | 차단 | 고정 Git 조회 | 차단 | 차단 |
| `worker-lite` | 로컬 `read`·`glob` | `VERSION`, `version.txt` | 고정 Git·검사·빌드 | 차단 | 차단 |
| `worker`, `worker-hard` | 허용 | 허용 | 공통 | 차단 | 허용 |
| `explore` | 로컬·웹 | 차단 | 공통 | 차단 | 허용 |
| `general` | 허용 | 허용 | 공통 | 차단 | 허용 |
| `build`, `compaction` | 허용 | 허용 | 공통 | 허용 | 허용 |
| `plan` | 허용 | `~/.opencode/plan/` | 공통 | 허용 | 허용 |
| `title`, `summary` | `.env.example`만 | 차단 | 공통 확인 패턴만 확인 | 차단 | 차단 |

- `read`의 `*.env*` 차단은 셸 출력·Git diff·빌드 출력까지 막지 않습니다. `grep`은 경로가 아닌 검색식 기준이므로 `worker-lite`는 `grep`을 닫고 `read`로 로그를 조회합니다.
- `WRITE_SCOPE` / `READ_ONLY` 및 `worker-lite`의 버전 숫자 전용 수정 제한은 프롬프트 규칙입니다. 허용된 테스트·빌드 스크립트 자체의 파일 쓰기는 격리되지 않으므로 신뢰하는 저장소에서만 사용하세요.

</details>

<details>
<summary><strong>통계 계산 기준, 보존 정책 및 한계</strong></summary>

### 품질 지표 정의
- **라벨 수집률** = 최종 판정이 있는 작업 / 관측한 작업 *(미판정 `UNKNOWN`은 진행 중·누락 포함)*
- **성공률** = `success` / (`success` + `failed`) *(`blocked`·미판정 별도 표시)*
- **재작업률** = `rework`가 1회 이상인 최종 판정 작업 / 최종 판정 작업
- **리뷰 반려율** = `changes_required` / (`pass` + `changes_required`) *(검토 회차 기준, `inconclusive` 별도 표시)*
- 같은 작업·종류·회차는 최초 기록만 인정하며, `lead` 최종 판정은 1회만 받습니다. 분모가 없으면 `—`로 표시합니다.

### 사용량·승급·최근 기록
- **트리별 vs 세션별**: `session.created`의 부모 관계로 묶습니다. **트리별**은 루트(대화방)와 모든 자손 합계, **세션별**은 개별 세션 합계이므로 두 화면을 더하지 마세요.
- **토큰·비용**: 토큰 = 입력 + 출력 + 추론 + 캐시 읽기 + 캐시 쓰기. 비용은 OpenCode 보고 USD(추정치 포함, 실제 청구액과 다를 수 있음). `—`는 전부 미보고, `*`는 부분 합계입니다.
- **승급**: 같은 세션 내 `session.agent.selected` 전환 또는 배정자의 새 세션 `escalated`(`task_id` + `next_session_id`) 호출만 집계합니다. 트리별 `승급 a/b/c`는 `lite→worker / worker→hard / lite→hard` 순입니다.
- **최근 기록**: `session.step.started`~`ended/failed`/`first-token`, `session.tool.called`~`success/failed` 소요 시간(ms)을 집계합니다. 단계·도구 시간은 중복될 수 있으며 네트워크/도구 대기가 포함됩니다.

### 보존 정책과 한계
- 구독 이후 현재 디렉터리·워크스페이스와 정확히 일치하는 이벤트만 실시간 수집합니다(과거 이력 소급 없음).
- **사용량·품질**: `scope`별 **최근 128개 루트 트리(대화방)** 보존. 대화방 안의 턴 수 제한은 없습니다.
- **최근 기록(`samples`)**: `scope`별 **최근 128행** 보존. 진행 중 단계·도구는 메모리에 최대 256건 유지.
- SQLite WAL + `busy_timeout = 100ms`를 사용합니다. 잠금/오류로 누락된 이벤트는 재시도하지 않고 경고만 표시하며, 장애 시 최근 WAL 기록이 유실될 수 있습니다.
- 정확한 모델 HTTP 요청 수와 사용자의 실제 결과 수용 여부는 측정하지 않습니다.

</details>

<details>
<summary><strong>DB 업그레이드, H2 이전 및 개발 검증</strong></summary>

### 기존 clone DB 업그레이드
`npm run setup` 후 첫 조회/기록 시 `usage_sessions`, `usage_events`, `task_owners`, `task_marks` 테이블과 인덱스를 자동 추가하며 기존 `samples`는 보존합니다(DB 삭제 불필요).

### H2 통계 이전 (선택, 1회성)
1. 이 clone을 쓰는 모든 호스트를 중지하고 `npm run setup`을 완료합니다.
2. 호스트를 다시 열기 전에 `node scripts/migrate-h2.mjs`를 실행합니다. 대상 DB나 보조 파일이 이미 있으면 중단합니다.
3. `${XDG_DATA_HOME:-$HOME/.local/share}/opencode-harness/harness.db`를 읽기 전용으로 열어 커밋된 `samples`만 새 DB로 복사합니다.

### 개발 검증
```sh
npm run typecheck
npm test
npm run build && bun --no-install test/bun-smoke.mjs
```
- 테스트는 임시 빌드와 격리된 DB를 사용하므로 사용 중인 `dist/`를 건드리지 않습니다.
- 런타임에 따라 Bun은 `bun:sqlite`, Node 24는 `node:sqlite`를 사용합니다.

</details>

<details>
<summary><strong>호스트(@opencode/core 2.5.1) 동작 확인 근거</strong></summary>

[@opencode/core 2.5.1 배포본](https://registry.npmjs.org/@opencode/core/-/core-2.5.1.tgz) `package/dist/chunks/` 기준:
- `project-bnqjgdcp.js:83–110`, `project-ad4rmaej.js:197–206,264`, `project-n8745r9h.js:43–70`, `project-schhwvb8.js:102–108`: 상위 설정 탐색 및 발견 경로 기준 `{file:...}`·플러그인 상대 경로 해석.
- `database/sqlite.bun.js`, `project-y3yt9r1j.js:110–144`: Bun SQLite 및 로컬 플러그인 로딩 경로.
- `project-k40f3mye.js:678–695`, `project-r8hdaqg2.js:383–405,428–444`: 구독별 실시간 큐 생성(자동 재생 없음, `replay` 이벤트는 `location` 없음).
- `project-p4jxmhbf.js:57–78`, `project-s23yt7a2.js:69–76`, `project-r8hdaqg2.js:289–299`: 단계 시작 시각과 이벤트 생성 시각 모두 `Clock.currentTimeMillis` 사용.
- `project-mhd7he0a.js:121–141`, `project-1cdmfdeq.js:125–133`, `project-g9h3wc5n.js:18–56`, `project-p4jxmhbf.js:223–238`: 하위 세션 에이전트 전환 이벤트, 토큰 분류 및 비용 발행.

</details>
