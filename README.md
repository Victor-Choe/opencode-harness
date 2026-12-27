# opencode-harness

OpenCode V2.5.1용 **멀티 에이전트 설정**(`config/`)과 **작업 지원·통계 플러그인**(`src/`)을 함께 제공합니다.

- **설정**: 역할별 모델·권한·프롬프트를 워크스페이스 단위로 일괄 적용합니다.
- **플러그인(`victor-choe-harness`)**: 반복 실패를 감지하고 체크포인트(`harness_checkpoint`), 격리 작업(`harness_worktree`), 읽기 전용 다중 저장소 Git 도구(`harness_repos`·`harness_status`·`harness_diff`·`harness_changes`)를 지원합니다. 세션 트리 기반 토큰·비용·승급과 작업 품질(`harness_outcome`)은 로컬 SQLite(`data/harness.db`)에 기록하고 `/harness-stats`로 조회합니다.

## 설계 철학

**개별 모델의 점수보다 팀이 작업을 얼마나 정확하고 빠르게 끝내는지가 중요합니다.** 저비용 모델이 구현을 넓게 맡고, 고성능 모델은 어려운 판단과 검토에 집중합니다.

1. **독립적인 작업은 병렬로 진행합니다.** 서로의 결과를 기다릴 필요가 없고 수정 범위가 겹치지 않으면 작업자에게 나눠 맡깁니다. 같은 코드를 고쳐야 한다면 한 명이 맡습니다.
2. **작업에 맞는 모델을 쓰고 불필요한 위임은 줄입니다.** Astra는 최종 판단과 난제 해결, Opus는 복잡한 작업의 분해와 독립 리뷰, Ember는 탐색과 단순 검사를 맡습니다. 작업 배정이나 위험 판단이 애매할 때만 JEV의 분류를 참고합니다.
3. **작업자의 실수를 검증 과정에서 잡습니다.** 먼저 완료 조건을 정하고 테스트로 실제 동작을 확인합니다. 구현 담당자가 일상 검사를 실행하고, 독립 실행이 필요하면 변경을 구현하지 않은 별도 검증 작업자 세션에 맡기며, 위험도가 높은 변경은 독립 리뷰를 거칩니다.
4. **반복 규칙은 플러그인으로 옮깁니다.** 실패 횟수 집계와 검증 회차 관리처럼 코드로 처리할 수 있는 일은 모델이 기억할 필요가 없게 합니다. 실패 원인과 대응 방법은 모델이 판단합니다.
5. **개선 효과는 작업 전체로 평가합니다.** 비슷한 작업끼리 최종 성공률·완료 시간·재작업률을 비교합니다. 첫 응답이 빨라도 재작업과 통합에 더 오래 걸리면 속도 개선으로 보지 않습니다.

---

## 빠른 시작

> **전제**: Linux, Node.js 24.22+, npm, Git, 본인 전용 로컬 작업 폴더. 홈 디렉터리 자체나 전역 설정 폴더, Git 저장소 루트를 `workspace/`로 쓰지 마세요. MCP까지 설치하려면 `uv`도 필요하며 Go 프로젝트가 있으면 Go 툴체인도 필요합니다.

적용할 프로젝트들과 나란히 `opencode-harness` 이름으로 clone합니다.

```text
workspace/
├── opencode-harness/    ← 이 이름 필수 (config/, dist/, data/)
├── opencode.jsonc       → opencode-harness/config/workspace.jsonc
├── .opencode/opencode.jsonc  ← 선택 설치한 MCP 등록
├── .agent/              → roles/*, templates/*, style.md, protocol.md 상대 링크
├── repo-a/
└── repo-b/
```

```sh
cd /path/to/workspace
git clone https://github.com/Victor-Choe/opencode-harness.git
cd opencode-harness

# 1. 의존성 설치 전에도 실행 가능. 링크 교체 대상과 MCP 기본 경로 확인
npm run check:setup
```

### 기존 설정이 있는 경우

설치 기준은 **clone의 상위 폴더**(`workspace/`)입니다. `check:setup`은 읽기 전용이며 설정을 병합하거나 파일을 만들지 않습니다.

| 기존 파일 | 설치 동작 |
|---|---|
| `workspace/opencode.json` | `Conflicting config`로 **빌드 전 중단**. 원본을 이동·수정하지 않으며 `setup:all`의 MCP 단계도 실행되지 않습니다. 두 확장자가 모두 있어도 중단합니다. |
| `workspace/opencode.jsonc` | `replace`이면 `setup` 시 `workspace/.opencode-harness-XXXXXX/opencode.jsonc.before`에 백업하고 **하네스 링크로 교체**합니다. 기존 설정은 병합되지 않습니다. 이미 올바른 링크면 유지합니다. |
| `workspace/repo-a/opencode.json` 또는 `.jsonc` | 변경하지 않습니다. 그 프로젝트에서 OpenCode를 열면 하위 설정이 같은 항목을 재정의할 수 있습니다. |
| `workspace/.opencode/opencode.jsonc` | `setup`은 변경하지 않습니다. MCP 설치 시 이 파일에 없는 `codenav`·`astgrep`만 추가합니다. |
| `workspace/.opencode/opencode.json` | MCP 설치기가 읽거나 병합하지 않습니다. 별도 `.jsonc`가 생길 수 있으므로 동명 서버 충돌을 먼저 확인하세요. |

기존 설정을 유지하려면 `.json`을 단순히 `.jsonc`로 바꾸지 마세요. 프로젝트 안에 있는 설정은 그대로 두고 **프로젝트와 나란히** 하네스를 설치하세요. 워크스페이스 루트 설정까지 유지해야 한다면 자동 교체를 진행하지 말고 전용 작업 폴더를 사용하세요. [OpenCode V2 설정 우선순위](https://opencode.ai/docs/config)에 따라 `.opencode/`의 설정은 일반 폴더의 설정보다 나중에 적용됩니다.

### 설치 선택

이 clone을 사용 중인 OpenCode 호스트를 모두 중지한 후 아래 **둘 중 하나만** 실행합니다.

```sh
# A. 하네스만 설치 (MCP 설치·등록 없음)
npm run setup

# B. 하네스 설치 후 코드 탐색 MCP 2개도 설치
npm run setup:all
```

나중에 MCP만 추가하거나 MCP 단계에서 실패했다면 `npm run setup:tools`를 실행하세요. 두 단계는 독립적이라 MCP 설치 실패가 앞서 완료된 하네스 설치를 되돌리지는 않습니다. `npm run check:tools`는 설치 후 등록 경로와 실행 파일을 검사합니다.

> **기존 설치 업데이트**: 링크된 설정과 프롬프트는 새 플러그인을 활성화하기 전에도 반영됩니다. 명령이 보여도 도구가 없을 수 있습니다. 플러그인 변경은 위처럼 모든 호스트를 중지하고 `npm run setup` 후 다시 열어야 적용됩니다. 도구가 없으면 호출을 반복하지 않고 각 역할의 기존 Git 명령을 사용하며, 계획만 수동으로 관리하고 격리는 시작하지 않습니다.

### 적용 확인
1. `npm run check:setup`에서 16개 대상이 모두 `unchanged`인지 확인합니다.
2. **`workspace/` 루트**에서 OpenCode TUI를 엽니다. 다른 디렉터리에서 세션을 열면 통계가 나뉩니다.
3. 에이전트 선택기에서 **`lead`**(기본, 위임 중심) 또는 **`solo`**(직접 개발)를 선택합니다. 기존 세션은 별도로 선택한 모델이 유지될 수 있습니다. **`/harness-stats`**에서 사용량을 확인합니다.
4. 실제 적용 권한은 작업 위치에서 `opencode debug agents`로 확인할 수 있습니다.

---

## 어떤 기능이 언제 동작하나요?

| 구분 | 기능 |
|---|---|
| 기본 | `#1` 설정 프로필별 통계, `#3` 역할별 컨텍스트 예산 |
| 자동 점검 | 위임 시 작업자·리뷰어·검증 세션 혼용 방지, 품질 라벨의 생략된 회차 배정 |
| 조건부 | `#2` 요청이나 검증 공백에 따른 별도 검증 작업자 실행, `#6` 여러 저장소나 낯선 프로젝트의 지식 지도 조회, `#7` 계획이 필요하거나 긴 작업의 체크포인트 저장 |
| 자동 감지·권고만 | `#5` 같은 실패가 반복되면 접근 변경이나 중단·보고를 권고합니다. 호출을 막거나 작업을 취소·승급하지 않습니다. |
| 직접 요청 | `#4` 오프라인 평가, `#8` 변경 없는 저장소 한 곳의 Git worktree 격리 |

다음은 `lead`에게 보내는 요청입니다. `/harness-stats`와 달리 모델을 호출합니다.

- `/harness-resume`은 목록만, `/harness-resume fix-1.md`는 점검만 합니다. “`fix-1.md`의 변경과 미완료 작업을 확인하고 이상이 없으면 이어서 진행해 줘”처럼 재개를 명시하세요.
- `/harness-isolate repo-a 입력 검증 수정` 또는 “`repo-a` 입력 검증을 별도로 작업할 경로와 브랜치를 먼저 제안해 줘.” **자동 승인 모드에서는 worktree 권한 요청도 자동 승인됩니다.** 직접 확인하려면 먼저 자동 승인을 끄세요.

<details>
<summary><strong>반복 실패: 언제 경고하고, 무엇을 놓치나요?</strong></summary>

`shell`, `read`, `glob`, `grep`, `edit`, `write`, `patch`의 도구 오류와 완료된 셸의 0이 아닌 종료 코드를 봅니다. 같은 세션·에이전트·도구·입력에서 오류나 종료 코드와 출력이 같아야 합니다. 색상 코드·시각·소요 시간·UUID·주소·일부 임시 이름은 정규화하지만 실패한 테스트 수 등이 바뀌면 새로 셉니다.

| 기준 | 접근 변경 권고 | 같은 접근 중단·보고 권고 |
|---|---|---|
| 세션 내 마지막 `edit`·`write`·`patch` 성공 이후 | 2회째 | 3회째 |
| 편집 여부와 무관한 누적 횟수 | 3회째 | 5회째부터 3회마다(5, 8, 11…) |

- 겹치면 중단 권고가 우선입니다. 작업자는 근거와 `GUARD: repeated failure`를 보고하고, 종료 후 상위 에이전트가 승급 여부를 판단합니다. 권한·외부 조건 부족은 `BLOCKED`입니다. `lead` 본인의 실패는 사용자에게 알립니다.
- 같은 호출의 성공이나 에이전트 교체는 두 횟수를 초기화합니다. 새 프롬프트에서 `lead`는 초기화하고 하네스 하위 역할은 각각 최대 1회만 남깁니다. 횟수는 메모리에만 있어 재시작하거나 보관 한도(맵별 256건)를 넘어 밀려나면 사라집니다. 셸로 파일을 바꿔도 편집 성공으로 보지 않습니다.
- 겹쳐 실행한 같은 실패, 권한·제공자 오류로 식별한 경우, 중단·시간 초과·시그널, 백그라운드 완료는 세지 않습니다. 출력 없는 종료 코드 1과 `grep`·`rg`·`diff`·`cmp` 등으로 판별한 코드 1도 제외합니다. 명령 문자열로 판별하므로 오인할 수 있습니다. Code Mode 경고는 같은 세션의 다음 직접 호출 결과에 붙습니다.

</details>

<details>
<summary><strong>체크포인트: 저장 내용과 재개 전 확인 순서</strong></summary>

계획 작업의 `orchestrator`가 첫 수정·외부 작업 전, 주요 단계 후, 인계 전에 기존 `.agent/plans/<이름>.md`에 JSON 블록 하나를 저장합니다. `save`와 `close`에는 현재 `rev`가 필요합니다(첫 저장은 0). 완료·포기 시 `completed`·`abandoned`로 닫으면 다시 저장할 수 없습니다.

- 버전·개정 번호·상태·시각, 작업과 다음 단계, 외부 작업별 상태(`planned`, `started`, `done`, `unknown`)를 남깁니다. 설명은 비밀 정보 없이 짧은 한 줄로 적습니다.
- `list`는 열린 목록·손상 의심 목록·닫힌 건수를, `check`는 아래 세 그룹의 비교와 미완료 항목을 보여 줍니다. 둘 다 읽기 전용입니다. 파일 원문·패치·로그·프롬프트를 백업하거나 변경을 되돌리지 않습니다.

| 재개 전 확인 | 저장값과 대조할 대상 |
|---|---|
| 공유 파일 | 블록 밖 계획 본문과 지정한 `.agent/plans/`·`.review/` 파일의 해시 |
| 원본 저장소별 | 경로·브랜치·HEAD·변경 수와 해시(미추적 포함, 무시 파일 제외), 현재 변경 경로 |
| 격리 worktree별 | 같은 Git 상태와 변경 경로, 등록·잠금 및 원본 저장소·기준 커밋·브랜치 일치 여부 |

**쓰기 전에** 세 그룹의 차이와 누락을 검토하고, `done`이 아닌 작업은 실제 결과를 확인하세요. 자동으로 재실행하지 않습니다. 블록을 직접 고치지 마세요. 저장 도중 `<이름>.md.lock`이 남으면 자동 해제하지 않습니다. 쓰는 프로세스가 없는지 확인하고 원본과 잠금 파일을 보존·비교해 복구할 내용을 확인한 뒤에만 잠금을 수동으로 치우고 `check`로 개정 번호를 다시 확인하세요.

</details>

<details>
<summary><strong>격리 작업: 생성 승인부터 병합·삭제까지, 거절 시 대처</strong></summary>

1. 변경이 없는 원본 저장소 **한 곳**과 작업을 지정합니다. `lead`가 `.agent/worktrees/<repo>--<id>`와 `harness/<id>`를 제안합니다. 승인하면 원본 HEAD에서 새 브랜치를 만들고 Git worktree 잠금 사유에 소유 표시와 기준 커밋을 기록합니다. 자동 stash·커밋·설치나 로컬 파일 복사는 없습니다.
2. `create` 결과의 절대 경로(`workdir`)를 쓰기 범위의 경계로 삼고, `handoff` 규칙을 모든 담당자에게 전달합니다. 계획이 있으면 규칙도 남겨 재개할 때 다시 전달합니다. 규칙이 없으면 격리 작업을 중단합니다. 세션은 워크스페이스 루트에 두며 루트 `.agent`와 `.review`는 **공유**됩니다. 정적 검사만 합니다. 서비스 실행·설치·마이그레이션·비밀 정보 사용·의존성 복사·기본 worktree 도구 사용은 금지합니다.
3. 격리 경로에서 커밋 전 diff를 검토하고 별도 동의가 있을 때만 해당 브랜치에 커밋합니다. **사용자가 직접 병합**합니다. `list`는 연결 목록을, `check`는 경로·브랜치·기준 커밋·HEAD·추가 커밋 수, 격리 작업본의 변경·미추적·무시 항목 수(무시 디렉터리는 묶어서 계산)와 작업 진행 상태, 원본의 변경·미추적 항목과 작업 진행 상태(무시 파일은 검사하지 않음), 원본 HEAD가 격리 HEAD를 포함하는지(`contained`)를 보여 줍니다.
4. 병합 후 양쪽을 재확인하고 별도 삭제 승인을 받습니다. 잠금 해제 → 강제 옵션 없는 `git worktree remove` 직전에 작업본의 HEAD·브랜치·상태(무시 파일 포함)를 다시 확인해 바뀌었으면 원래 잠금을 복원하고 삭제하지 않습니다. 삭제 후 브랜치 끝과 병합 여부를 재확인한 뒤 `git branch -d`를 실행합니다. 다시 확인과 삭제 사이의 짧은 틈에 생긴 변경은 막지 못합니다.

| 거절·중단 사유 | 안전한 대응 |
|---|---|
| 잘못된 작업·인자·경로·ID | `list`·`check`·`create`·`remove` 중 하나와 원본 상대 경로를 사용합니다. `list` 외에는 영문 소문자·숫자를 단일 `-`로 연결한 1~48자 ID가 필요합니다. |
| 워크스페이스 루트·일반 하위 폴더·`.git`·기존 연결 작업본, 경로 누락·링크·소유자 불일치, 잘못된 Git 관리 경로 | 본인 소유의 실제 디렉터리와 자체 `.git` 디렉터리가 있는 원본 최상위를 지정합니다. 절대 경로·`.`·`..`·옵션 형태는 쓰지 않습니다. |
| HEAD 커밋 없음, Git 필터 설정(`clean`·`smudge`·`process`)이나 추적 파일의 `filter` 속성(`.gitattributes`, 로컬 필터 설정 없이도), 저장소 config 훅(`hook.<name>.command`), 서브모듈, 숨긴 인덱스 항목(`assume-unchanged`·`skip-worktree`) | 격리와 체크포인트의 저장소 캡처 모두 거절됩니다. 해당 설정과 로컬 변경을 직접 확인합니다. |
| 생성 시 원본의 추적·미추적 변경, 진행 중인 병합·리베이스 등이나 Git 잠금, 대상이 다른 체크아웃 안에 있음, 경로·등록·브랜치 충돌 | 기존 작업을 보존하고 먼저 마무리합니다. 대상 위치를 점검하고 이름이 겹치면 새 ID를 씁니다. |
| 승인 거부·중단, 승인 중 HEAD·기준 커밋 변경, 검사 중 상태 변경, 삭제 직전(잠금 해제 후) 작업본 HEAD·브랜치·변경·미추적·무시 파일·진행 중 작업 변경 | 중단하고 양쪽을 다시 확인합니다. 삭제 직전 변경이면 원래 잠금을 복원하고 아무것도 삭제하지 않으며, 새 승인이 필요합니다. |
| 삭제 시 작업본 누락·이동, 잠금 해제·소유 표시·등록 역참조·브랜치 불일치, 양쪽 중 진행 중인 Git 작업, 격리 쪽 변경·미추적·무시 파일 또는 미병합 HEAD | 파일을 밖에 보존하고 등록과 이력을 확인합니다. 원본 HEAD에 격리 HEAD가 포함되어야 합니다. |
| Git 실패·시간 초과·출력 한도 초과·상태 해석 실패, 생성·삭제 일부만 완료 | 재시도 전에 남은 경로·브랜치·잠금을 확인합니다. 제거 실패 시 재잠금을 시도하지만 보장하지 않습니다. 브랜치만 남았다면 포함 여부를 확인한 뒤에만 수동으로 `git branch -d`를 검토합니다. |

**squash 병합 후**: 파일 내용이 같아도 격리 브랜치의 원래 커밋이 원본 HEAD의 이력에 포함되지 않으므로 `remove`가 거절됩니다. 원본에서 `git log --oneline HEAD..harness/<id>`로 빠진 커밋을 직접 검토하세요. 이력을 합쳐도 되는 경우에만 사용자가 해당 브랜치를 일반 병합하고, `check`에서 `contained: true`를 확인한 뒤 삭제를 별도로 승인하세요. 그렇지 않으면 작업본과 브랜치를 보존합니다.

**수동 대안**: 원본에서 `git worktree list --porcelain`, `git branch`, 각 작업본에서 `git status --short --ignored`로 확인하세요. 강제 삭제나 다른 도구로 우회하지 말고, 필요하면 격리를 보류하고 사용자가 직접 준비한 별도 작업본에서 범위를 다시 합의하세요.

</details>

---

## 읽기 전용 Git 도구

워크스페이스의 여러 저장소를 읽기 전용으로 조회하는 플러그인 도구입니다. 저장소 config 훅·필터·외부 diff·textconv·pager·서브모듈 status·지연 fetch를 실행하지 않으며 인덱스도 갱신하지 않습니다. 민감한 이름이나 비밀스러운 내용은 내용을 숨기고 이름만 보여 줍니다(휴리스틱 판별).

| 도구 | 기능 |
|---|---|
| `harness_repos` | 워크스페이스 체크아웃과 등록된 연결 worktree 발견. 선택적 `inventory`에 저장소 이름 배열을 주면 현재 파일·검사 힌트도 조회 |
| `harness_status` | 전체 또는 선택 저장소별 브랜치·HEAD·진행 작업·staged/unstaged/deleted/untracked/conflicted 개수와 선택적 경로 목록 |
| `harness_diff` | 한 저장소의 요약과 선택적 패치. 모드 `staged`·`unstaged`·`combined`(기본, 안전한 미추적 파일 포함). 패치 요청 시 호출자의 `read` 권한을 따르며 `next`를 `cursor`로 넘겨 페이지를 이어서 읽음 |
| `harness_changes` | `capture`로 메모리 기준선을 저장하고 ID를 반환, `compare`로 비교. 기준선에 캡처된 저장소만 비교하며 나중에 생긴 체크아웃·worktree는 포함하지 않음. 변경이 누구에게서 왔는지 귀속하지 않음 |

**권한**: 네 도구는 전역 차단이며 `lead`, `solo`, `orchestrator`, `scout`, `worker-lite`, `worker`, `worker-hard`, `reviewer`에게만 허용됩니다. 권한 resource는 `harness_repos`·`harness_status`가 절대 워크스페이스 루트, `harness_diff`가 `<mode> <절대 저장소 경로>`, `harness_changes`가 `<capture|compare> <절대 루트>`입니다. 셸·편집·읽기 권한 규칙은 넓어지지 않습니다.

**한계**:
- 탐색 깊이 8, 저장소 32개, 호출당 12초, Git 명령당 3초/4 MiB, 나열 파일 64개. 패치는 파일 한쪽당 128 KiB, 페이지 8,192바이트(`next` → `cursor`).
- 발견 결과의 `truncated`는 `false` 또는 도달한 한계(`depth`, `directories`, `entries`, `repos`, `time`, `skipped`)입니다. 깊은 작업 공간에서는 `depth`만으로도 정상입니다.
- 미추적 파일 수는 모든 파일을 세므로 plain `git status`보다 클 수 있습니다.
- 추적 파일은 검사 후 Git이 다시 열기 때문에 같은 사용자가 그 사이에 바꾸는 것은 막지 못합니다. 미추적 파일은 고정된 디스크립터로 읽습니다.
- 기준선 16개, 30분, 변경 경로 1,024개, 파일당 1 MiB. 기준선은 플러그인 재로드 시 사라지며 작성자를 밝히지 않습니다.
- Linux 전용(`/proc/self/fd`). 전역 Git ignore 설정은 적용하지 않습니다.
- 이유와 함께 `skipped`로 표시: 필터, includes 설정, 저장소 config 훅, partial clone, 분할·숨김 인덱스, 대체 저장소(alternate stores), 서브모듈 내용. 비밀 내용 판별은 휴리스틱입니다.
- **대체**: 도구가 없거나 저장소가 `skipped`이면 각 역할에 이미 허용된 Git 명령을 사용합니다. `reviewer`는 기존 고정 명령을 그대로 유지합니다.

---

## 에이전트 · 모델 · 권한

사용하는 프로바이더: **OpenAI (`openai`)**, **Claude Agent (`claude-agent`)**, **OpenCode API (`opencode`)**, **OpenCode Go (`opencode-go`)**. Ember 1.1 Free는 `opencode`, DeepSeek V4.1 Flash는 `opencode-go`에서 제공합니다.

| 에이전트 | 모델 | 역할 | 편집 | 셸 | 하위 호출 |
|---|---|---|---|---|---|
| **lead** *(기본)* | `openai/gpt-6.3-astra` | 라우팅·단순 수정·증거 확인·최종 응답 | 허용(단순 수정) | Git 조회 2개 외 확인 | 6종 전체 |
| **solo** | `openai/gpt-6.3-astra` | 직접 탐색·구현·검사·응답 | 허용 | 공통 | `scout`, `reviewer`, `orchestrator` |
| **orchestrator** | `claude-agent/opus` | 복합·장기 작업 조율, 계획·체크포인트 관리 | `.agent/plans/*.md` | 차단 | 자신 외 5종 |
| **worker-lite** | `opencode-go/muse-ember-1.1` | 고정 검사·빌드·로그·버전 수정 | `VERSION`, `version.txt` | 고정 Git·검사·빌드 | 차단 |
| **worker** | `openai/gpt-6.3-astra` | 일반 구현·버그 수정·테스트 | 허용 | 공통 | 차단 |
| **worker-hard** | `openai/gpt-6.3-astra` | 고난도 설계·디버깅·승급 처리 | 허용 | 공통 | 차단 |
| **scout** | `opencode-go/muse-ember-1.1` | 읽기 전용 코드·웹 탐색 | 차단 | 차단 | 차단 |
| **reviewer** | `claude-agent/opus` | 읽기 전용 독립 코드 리뷰 | 차단 | 고정 Git 조회 | 차단 |

- **내장 에이전트 오버라이드**: `explore` (`opencode-go/muse-ember-1.1`), `general` (`opencode-go/deepseek-v4.1-flash`), `compaction` (`claude-agent/opus`).
- **체크포인트·격리 도구**는 `lead`와 `orchestrator`만 사용합니다. 일반 편집·셸 권한과 별개입니다.
- **Solo**는 간단한 조회는 직접 하고, 별도로 조사할 만한 호출 경로·영향 범위·기존 패턴·관련 테스트·공개 문서는 **Scout**에 질문을 좁혀 맡깁니다. 그동안 겹치지 않는 작업을 진행하고, Scout가 제시한 파일·행이나 URL을 재사용해 판단에 중요한 근거와 공백만 확인합니다. 여러 담당자가 필요한 대규모 작업만 Orchestrator로 보냅니다.
- **Solo 직접 리뷰**는 최종 답변에 판정·수정 내용·남은 공백을 요약합니다. 직접 구현과 리뷰의 사용량은 각각 `solo`와 `reviewer`에 잡힙니다. [직접 작업 통계](#solo-직접-작업-harness_solo)는 작업자 성공률·리뷰 반려율과 분리합니다. 리뷰 라벨이 없다고 리뷰를 하지 않았다는 뜻은 아닙니다.
- **Git 도구 4종**은 [읽기 전용 Git 도구](#읽기-전용-git-도구)의 역할별 권한을 따릅니다.
- **공통 보호 규칙**:
  - 모든 역할에서 `read`의 `*.env*` 차단 (`*.env.example`만 예외).
  - `sudo *` 및 강제 push(`--force`, `-f`, `--mirror`, `+ref`) 정책 차단.
  - 일반 `git push`/`reset`/`clean`, `rm`, `docker`, `kubectl`, `helm`, `gh` 운영 명령은 매번 확인(`ask`).
- `experimental.subagent_depth`는 `2`입니다. (`lead` 또는 `solo` → `orchestrator` → 담당자)

### 위임 규칙과 플러그인이 확인하는 범위

- **병렬 배정**: 최초 요청과 추가 요청마다 진행 중인 작업의 파일·공유 자원과 겹치는지 확인합니다. 독립적으로 시작할 수 있는 작업은 별도 작업자에게 동시에 맡깁니다. 같은 작업의 보완은 기존 담당자에게, 조율 중인 범위의 변경은 기존 `orchestrator`에게 돌려보냅니다.
- `lead`와 `orchestrator`는 `TASK`마다 쓰기 범위(`WRITE_SCOPE`, 별도 검증 세션은 `NONE`)와 인수 조건(`ACCEPTANCE`)을 명시합니다. 플러그인은 양식이나 쓰기 범위를 검사하지 않습니다.
- **대량 배정 시범 규칙**: 비슷한 작업을 대량 배정할 때 아직 검증하지 않은 공통 가정이 있으면 `orchestrator`가 실제 작업 1건을 먼저 맡기고 공통 인수 조건으로 결과를 확인합니다. 가정을 검증하고 필요하면 작업 지시를 보완한 뒤 나머지를 배정합니다. 이미 확인한 내용은 반복하지 않고, 무관한 작업은 병렬로 진행합니다.
- **두 번째 이후 수정 요청**: `lead`와 `orchestrator`는 같은 작업의 실패 원인을 비교합니다. 같은 원인이면 근거·추정 원인·달라진 접근법을 전달하거나 기존 승급·차단 기준을 따릅니다. 별개 문제는 정상적으로 수정 요청합니다. 횟수 제한이나 자동 승급은 없습니다.
- `subagent`로 기존 세션을 다시 쓸 때 호스트가 **같은 부모의 해당 자식**으로 확인한 경우에만 작업자 그룹(3종)·`reviewer`·이전 `qa` 세션 사이의 역할 변경을 거절합니다. 역할 조회 실패·시간 초과나 작업자 간 등급 변경은 차단하지 않습니다. 담당자 선정, 한 단계씩 승급할지 여부, 검증과 리뷰의 독립성 확인은 여전히 배정자의 책임입니다.

### 별도 검증 작업자는 언제 실행하나요?

- 별도의 `qa` 에이전트는 없습니다. 구현 담당자가 일상 검사를 실행합니다. 독립 테스트가 명시적으로 요청되었거나, 고위험 통합의 실행 결과가 불확실하거나, 주요 동작 변경에서 중요한 오류·경계·회귀 사례의 증거가 부족할 때 `lead`와 `orchestrator`는 변경을 구현하지 않은 새 `worker` 세션에 `TASK`를 보냅니다. 단순 반복 검사는 생략합니다.
- 검증 전용 세션은 `WRITE_SCOPE: NONE`으로 검증만 수행하고 인수 조건별 기대값과 실제 결과, 관련 테스트를 보고합니다. 코드만 읽고 추론한 내용은 실행 결과와 구분합니다.
- 검증 전용 세션은 승급이 아니며 승급으로 연결하지 않습니다. 세션의 최종 라벨은 검사 완료 여부를 나타내며, 검사 대상 코드의 통과 여부를 뜻하지 않습니다.
- 확인된 실패는 구현 담당자에게 `rework`로 돌려보내고, 범위 안에서 가능한 수정·테스트 추가를 맡깁니다. 누락된 증거는 실패가 아닙니다. 결과와 공백은 리뷰어에게 전달하며 별도 검증은 필수 독립 리뷰를 대체하지 않습니다.

### 공통 개발 도구 (Linux / WSL)

`npm run setup:all` 또는 하네스 설치 후 `npm run setup:tools`로 추가하는 **로컬 MCP는 두 개**입니다. 등록 파일은 `workspace/.opencode/opencode.jsonc`이며 전역 OpenCode 설정에 등록하지 않습니다.

| MCP | 기능 | 새 설치의 기본 실행 파일 |
|---|---|---|
| `codenav` | LSP 기반 정의·참조·심볼 탐색, 진단 | `~/.local/share/opencode-harness/navigation/node_modules/lsp-mcp-server/dist/index.js` (Node로 실행) |
| `astgrep` | AST 패턴으로 코드 구조 검색 | `~/.local/share/opencode-harness/bin/ast-grep-server` |

LSP 설정은 `workspace/opencode-harness/data/navigation/lsp-mcp/config.json`, `ast-grep` CLI는 `~/.local/share/opencode-harness/navigation/node_modules/.bin/ast-grep`입니다. 기존에 같은 이름으로 등록했다면 실제 경로는 다를 수 있습니다. 등록 파일의 `mcp.servers`에서 `cwd`와 `command`를 확인하세요. 다른 위치의 전역·프로젝트 설정까지 합쳐서 중복 여부를 검사하지는 않습니다.

- `workspace/.opencode/opencode.jsonc`에 빠진 `codenav`와 `astgrep`만 추가하며 `codemode: false`로 직접 노출합니다. 기존 서버 설정은 유지하므로, 이전 환경의 절대 경로가 있는 파일을 복사하지 말고 새 WSL에서 설치하세요.
- 워크스페이스 루트와 바로 아래 프로젝트에서 언어 설정을 찾습니다. Pyright와 TypeScript 언어 서버를 설치하고 `go.mod`/`go.work`가 있으면 `gopls`도 설치합니다. 프로젝트 추가 후 `npm run setup:tools`를 다시 실행하세요.
- Python 프로젝트(`pixi.toml` 포함)에서는 Pyright용 `python`과 `ruff`를 **각각** `.venv/bin` → `.pixi/envs/dev/bin` → `.pixi/envs/default/bin` 순서로 찾습니다. 환경을 만들거나 바꿨다면 `npm run setup:tools`로 하네스가 관리하는 Pyright 설정을 갱신하세요. 기존 사용자 지정 `codenav` 설정은 덮어쓰지 않습니다.
- `npm run check:tools`는 설치·등록 경로만 확인합니다. 프로젝트에 Ruff 설정이 있지만 실행 파일이 없으면 `WARN`만 표시합니다. ESLint나 필수 도구가 없으면 검사가 실패합니다. 프로젝트 의존성은 자동 설치하지 않으므로 각 저장소의 잠금 파일과 환경에 맞춰 설치하세요(예: Pixi `dev` 환경은 `pixi install -e dev`, uv는 `uv sync --frozen`). MCP 연결은 워크스페이스에서 `opencode mcp list`로 확인하세요.

- `codenav`: [lsp-mcp-server](https://github.com/ProfessioneIT/lsp-mcp-server) `1.1.28`. 정의·참조·파일/워크스페이스 심볼·진단만 허용합니다. 절대 경로와 1부터 시작하는 행·열을 사용합니다. 파일을 먼저 조회하면 언어 서버가 시작됩니다. 워크스페이스 심볼은 실행 중인 서버의 의존성도 포함할 수 있습니다.
- `astgrep`: [ast-grep-mcp](https://github.com/ast-grep/ast-grep-mcp)의 `ast-grep-server`를 [공식 CLI](https://ast-grep.github.io/)와 연결합니다(`AST_GREP_PATH`). `find_code`에 검색할 하위 디렉터리의 절대 경로와 언어를 지정합니다. 기본 20건, 최대 50건입니다.
- `build`, `lead`, `solo`, `orchestrator`, `scout`, `worker`, `worker-hard`, `reviewer`에서 사용합니다. 훅은 요청 경로를 워크스페이스 내부로 제한합니다. 언어 서버 자체의 파일 접근을 격리하지는 않습니다.

### 컨텍스트 예산과 지식 지도

- 역할별 읽기·보고 분량은 **권장 기준**입니다. 예를 들어 `worker`의 기준은 큰 파일 첫 조회 100줄, 결과 보고 20줄, 검사당 로그 8줄입니다. 필요한 추가 읽기, 판정 근거, 정확한 오류 메시지, 제약·실패·미검증 사항이 분량보다 우선합니다. 설정의 `steps`와 권한은 강제됩니다.
- 이미 읽은 내용은 재사용하되 변경·누락이 의심되면 해당 심볼·구간·diff를 다시 봅니다. 긴 로그는 결과와 실패 사례, 진단에 필요한 발췌를 남기고 인계에는 결정, 변경 경로, 근거, 남은 위험과 다음 작업을 전달합니다. 압축 뒤 불확실한 실행 결과부터 확인하고 부작용이 있는 동작은 반복하지 않습니다.
- 여러 저장소에 걸친 정보나 낯선 프로젝트 지식이 필요할 때만 워크스페이스 루트의 `.agent/knowledge/INDEX.md`에서 시작해 관련 링크만 읽습니다. 지도가 없거나 읽을 수 없거나 최신 코드와 다르면 코드를 따릅니다. 지도는 선택 사항이며 설치 대상이 아닙니다.
- **실시간 지식 갱신**: 도구 설명에 `Optional inventory`가 있을 때만 `harness_repos`에 예를 들어 `{"inventory":["opencode-harness"]}`를 전달합니다. 호출 시점의 체크아웃 목록과 선택한 저장소의 주요 파일 후보, `package.json`의 정해진 검사·빌드 스크립트 이름만 반환합니다. `read` 권한과 호출자 위치를 적용하고 128 KiB를 넘는 매니페스트나 링크는 건너뜁니다. 스크립트 내용을 출력하거나 실행하지 않습니다. 이름만으로 안전한 검사라고 판단하지 마세요.
- 지도와 조회 결과를 대조하되 `skipped`·`unknown`·`truncated`는 삭제 근거가 아닙니다. 수동 문서나 서비스 간 계약은 자동으로 덮어쓰지 않습니다. 실제 연결은 양쪽 코드에서 확인하세요.
- 프롬프트 변경은 재설치 없이 새 세션에 적용됩니다. 토큰 절감량은 측정하지 않았습니다.

---

## 실행 통계 (`/harness-stats`)

TUI에서 `/harness-stats`를 실행하면 서버의 읽기 전용 RPC로 통계를 가져옵니다. **모델을 호출하지 않으며 대화 기록에 남지 않습니다.**

표시 항목은 기록 유무에 따라 선택 메뉴로 제공됩니다:
- **작업 품질 / 품질(에이전트·모델별)**: 라벨 수집률, 성공률, 재작업률, 리뷰 반려율
- **품질 · 프로필별**: 설정별 첫 시도 성공률과 최종 성공률, 차단·미판정 건수
- **Solo 직접 작업 / Solo 작업별**: 직접 구현 결과, 직접 리뷰 반려율, 작업별 경과 시간과 Scout 관측 여부에 따른 토큰 비교
- **작업자 시간·재작업**: 작업별 경과 시간, 단계 시간 합, 첫 수정 요청 이후에 시작한 작업자 단계 토큰
- **압축**: 성공한 압축 건수, 비교 가능한 쌍 수, 압축 전후 평균 입력 토큰(캐시 읽기·쓰기 포함)
- **사용량 / 에이전트별 / 모델별 / 트리별 / 세션별**: 토큰(입력·출력·추론·캐시), 비용(USD), 승급(`lite → worker`, `worker → hard`, `lite → hard`) 횟수 및 승급 세션 단계별 비용
- **최근 기록**: 실행 종료·실패·중단, 재시도 예약, 단계/도구 누적 시간 Top 3
- **실행 진단**: 아래 네 항목은 플러그인을 불러온 뒤부터 메모리에만 집계합니다. 재로드 시 초기화되며 DB 형식이나 기존 판정 기준은 바뀌지 않습니다.

### 실행 진단과 복구

- **검증 근거**: 최근 8개 작업의 최종 보고와 같은 작업자 세션 또는 Solo 실행에서 관측한 `test`, `build`, `typecheck`, `lint`의 마지막 종료 코드를 나란히 봅니다. npm·pnpm·yarn·bun의 단독 실행만 인식하며 편집 도구가 파일을 변경하면 이전 관측을 지웁니다. 복합 명령, 셸을 통한 파일 변경, 다른 세션의 검사 등은 추적하지 않습니다. `미관측`은 실패가 아니며 종료 코드 0도 화면·인수 조건 검증을 보장하지 않습니다.
- **전달 확인**: 일반 요청에서는 공통 지침 제목이 조립된 시스템 메시지에 있는지 셉니다. `/harness-probe`는 별도 모델 응답을 요청합니다(비용 발생 가능). 해당 요청에만 임의 코드를 추가하고 2분 내 같은 세션에서 그대로 답하면 `/harness-stats`의 전달 확인 횟수가 늘어납니다. 전체 지침 준수를 보장하는 검사는 아닙니다.
- **빈 응답**: `stop`으로 끝났지만 본문·도구 호출이 없는 단계와 호스트의 `empty-response` 소진을 구분합니다. 완료 본문은 공백과 진단 코드 일치 여부만 검사합니다. OpenCode 2.6.7의 자체 이어쓰기에 별도 재시도를 더하지 않습니다.
- **압축 실패**: 같은 세션에서 취소가 아닌 압축 실패를 관측한 뒤 10분 안에 `/harness-recover`를 실행하면 다음 압축에 한 번만 로컬 발췌를 제공합니다(대기 30초). 최초·최근 사용자 글과 마지막 답변에서 각 600자까지 가져오므로 **일부 맥락이 사라질 수 있습니다.** 원래 대화를 보존해야 하면 먼저 세션을 분기하세요. 모델 호출 없이 요약을 제공하되 만료·발췌 불가·다른 플러그인의 선처리 시 호스트의 기본 압축 경로를 따릅니다. 기존 체크포인트와 실제 변경 상태는 `/harness-resume`으로 확인하고 미완료 작업을 자동 재실행하지 마세요.

### 압축 전후와 실패 사유

- 압축 시작 직전 종료한 단계와 압축 종료 뒤 처음 시작한 단계가 같은 세션·역할·모델·variant이고 정상 종료와 토큰을 확인한 경우만 비교합니다. 요약용 `compaction` 단계는 비교 대상에서 제외합니다. 본문·요약문은 읽지 않습니다. 입력량의 관측값이지 컨텍스트 창 크기나 절감량이 아닙니다.
- 중간 상태는 구독자별 메모리에 최대 256세션만 둡니다. 재로드, 단계 누락, 연속 압축 등으로 비교할 수 없어도 관측된 성공 건수에 포함합니다. 압축 자체를 사용량 단계로 추가하지 않으며 같은 완료 이벤트는 한 번만 셉니다.
- `harness_outcome`과 `harness_solo`의 설명에 `Optional reason`이 있을 때만 `lead`·`solo`가 최종 `failed`·`blocked`에 확인한 사유 한 가지를 선택합니다. `implementation`(구현), `verification`(검증), `requirements`(요구사항), `permission`(권한), `environment`(환경·의존성), `provider`(모델·서비스), `context`(컨텍스트·단계 한도) 중 선택합니다. 최초 기록 후 변경하지 않으며, 생략·기존 기록은 미상입니다.
- 작업자와 Solo의 실패·차단 사유를 각각 표시합니다. **보고한 분류**이며 실행 오류·도구 실패·리뷰 반려로 작업 실패를 추정하지 않습니다.

### Solo 직접 작업 (`harness_solo`)

- `solo`만 사용합니다. 직접 구현할 때 탐색 전에 `action: start`로 시작하고, 반환된 `run`으로 같은 작업의 최종 결과(`success`, `failed`, `blocked`)를 한 번 기록합니다. 단순 질문·리뷰만 하는 요청·위임한 작업은 제외합니다. 도구가 없거나 기록을 건너뛰어도 작업을 중단하거나 재시도하지 않습니다.
- `reviews`에는 해당 작업의 직접 리뷰 판정(`pass`, `changes_required`, `inconclusive`)을 회차별로 전달합니다. `[]`는 리뷰 없음, 생략은 미상입니다. 판정별 건수만 보관합니다. **Solo의 자체 보고**이지 리뷰어의 독립 라벨이나 사용자 수용 여부가 아닙니다. 성공률과 반려율의 분모는 각각 성공+실패, 통과+반려입니다.
- 같은 대화에서 새 작업을 시작하면 이전 미완료 작업은 미판정으로 남고 뒤늦은 최종 판정은 받지 않습니다. 경과 시간은 시작부터 최종 기록까지로, 대기 시간 및 통계 호출 자체의 부담도 포함될 수 있습니다.
- `start`를 호출한 단계는 시작 시각보다 앞서므로 제외되며, 최종 판정 뒤의 응답 단계도 제외됩니다. 플러그인이 아직 관측하지 못한 세션에서는 시작 기록을 건너뛸 수 있습니다.
- 이 구간에 시작한 Solo 본인과 직속 Scout의 관측 단계만 비교합니다. 토큰은 입력+출력+추론+캐시 쓰기입니다. 리뷰어·손자 세션은 제외합니다. 미판정, Solo 단계 미관측, 확인된 시각·토큰 누락은 평균에서 뺍니다. `*`는 부분 합계입니다. 미관측은 호출하지 않았다는 증거가 아니며, 두 집단의 난도와 수집 범위가 달라 **차이를 절감량으로 해석할 수 없습니다.**

### 작업자 시간과 재작업

- 기존 작업과 승급된 후속 세션을 최초 작업자에 묶습니다. 경과 시간은 최초 작업자 단계 시작~마지막 관측 단계 종료, 단계 합은 시작과 종료가 모두 관측된 단계별 소요 시간의 합입니다. 경과 시간에는 재개 전 대기가, 단계 합에는 도구 대기나 중복이 포함될 수 있습니다.
- 최초 `rework` 라벨을 저장한 시각부터 시작한 작업자 단계의 토큰을 캐시 포함으로 더합니다. 같은 라벨의 재전송은 기준 시각을 바꾸지 않습니다. 부모·리뷰어 토큰은 제외하며, 라벨 이후의 검증 등도 포함하므로 순수 수정 비용은 아닙니다. 수정 요청을 보낼 때 라벨을 먼저 기록해야 이후 단계가 집계됩니다.
- 과거 시각·판정을 추정하지 않습니다. 시간 기록이 전혀 없는 작업은 시간 화면에 나오지 않습니다. 시각이 일부만 있거나 수정 이후 단계가 관측되지 않았거나 토큰이 누락된 작업은 `—`로 표시하고 수정 이후 합계에서 제외합니다. 기존 보존 범위와 함께 삭제됩니다.

### 작업 품질 라벨 (`harness_outcome`)
사용자 수동 입력 없이 지정된 역할이 종료 시 구조화된 라벨만 기록합니다. 결과는 **최초 담당 작업자(`worker-lite` / `worker` / `worker-hard`)와 모델·variant**에 귀속됩니다.

| 호출자 | 허용 상태 | 기록 시점 |
|---|---|---|
| `lead` / `solo` | `success`, `failed`, `blocked` | 위임한 작업자별 증거 확인 후 최종 판정 1회 |
| 배정한 `lead` / `orchestrator` | `rework`, `escalated` | 수정 재요청 또는 새 세션 승급 시 |
| `reviewer` | `pass`, `changes_required`, `inconclusive` | 검토 회차별 |

이전 `qa` 세션이 기록한 `verified`·`failed`·`unverified` 라벨은 삭제하지 않고 통계에 계속 집계합니다.

- **구버전과 함께 쓰는 동안**: 새 프롬프트는 도구 설명에 `Omitted rounds are assigned.`가 있을 때만 회차를 생략합니다. 설명에 이 문구가 없으면 배정자는 수정 요청에 `round`, 리뷰 요청에는 `ROUND`를 작업별·종류별로 1부터 늘려 보냅니다. 리뷰어는 받은 값을 `round`로 전달합니다. 구버전은 생략을 1회차로 처리하므로 두 번째부터 기록이 누락될 수 있습니다. 새 플러그인도 기존 프롬프트가 지정한 회차를 우선합니다.
- **새 플러그인**: `rework`·리뷰에서 생략한 회차는 최초 작업자 세션과 종류별로 지금까지 기록한 가장 큰 회차 다음 번호입니다. 같은 호출자 세션의 같은 어시스턴트 메시지에서 다시 생략하면 첫 기록의 회차를 재사용합니다. **새 메시지에서 생략하면 판정이 같아도 새 회차**입니다. 회차가 중요할 때는 직접 지정하세요. 특히 한 리뷰에서 A의 2회차와 B의 1회차를 함께 다루면 작업별로 `ROUND`를 구분해 전달하고 각각 `round: 2`, `round: 1`로 기록합니다. 메시지 ID가 없으면 자동 배정을 건너뜁니다. 최종 판정과 `escalated`는 항상 1회차입니다.
- **라벨은 판정을 막지 않습니다.** 수정 요청인지, 어떤 작업에 어떤 판정을 내릴지는 에이전트가 결정합니다. 여러 작업을 함께 검사해도 실제로 확인한 최초 작업자 세션 ID별로 기록합니다. 새 세션으로 승급했다면 배정자가 직접 `escalated`로 연결합니다. `lead`는 `orchestrator`가 보고한 작업까지 포함해 판정이 끝난 작업마다 최종 라벨을 한 번씩 기록합니다. `Skipped:` 뒤에 건너뛴 이유가 나오면 재시도하지 않고 진행합니다.

### 설정 프로필 비교

`/harness-stats` → **품질 · 프로필별**에서 설정 변경 전후의 성공률을 비교합니다. 처음 관측한 작업자 단계에서 설정을 조회해 프로필을 고정합니다. 세션을 재개하거나 승급해도 최초 프로필로 집계합니다.

- **프로필 ID**: 설정된 역할들의 프로바이더·모델·variant, 참조를 해석한 시스템 프롬프트, 추가 지침(`instructions` 문자열 또는 `selected`·`unselected` 쌍), `steps`, 권한 규칙(순서 포함)을 SHA-256으로 해시합니다. 현재 설정에 `qa`가 없어도 프로필을 계산하며, `qa`가 있는 이전 설정은 같은 ID를 유지합니다. 요청 설정과 **플러그인 코드**는 제외하며 프로필 정보로는 ID(`p1-` + 해시의 앞 12자리 16진수)만 저장합니다.
- **variant**: 설정 비교와 ID 계산에서 생략과 명시적 `default`를 동일하게 처리합니다. 둘 다 생략했을 때의 기존 ID를 사용하므로 `default`를 명시한 설정만 새로 계산한 ID가 달라집니다. `p1-` 접두사와 저장된 기록은 그대로 유지합니다.
- **`unknown`**: 작업 품질 화면에서 모델 불일치(프로바이더·모델·variant), 조회 불가, 시간 초과, 설정 불완전(누락·미해석 참조 등), 원인 미기록(과거 기록 등)을 구분합니다. 원문 오류 없이 고정된 사유 코드만 남기며, 프로필별 화면에서는 모두 `unknown`으로 묶습니다. 나중에 소급 적용하지 않습니다.
- 단계 시작과 설정 조회 사이에 프롬프트·`steps`·권한이 바뀌면 변경을 감지할 수 없어 새 설정으로 집계될 수 있습니다.

### 저장 위치 및 초기화
- 통계 DB는 프로젝트나 `XDG_DATA_HOME`이 아닌 **플러그인 폴더 내부 `data/harness.db`** 한 곳에만 저장됩니다(`data/`는 `0700`, DB는 `0600`, Git 제외).
- **프롬프트·응답·코드·도구 인자/출력·오류 원문·인증 정보는 저장하지 않습니다.**
- **초기화**: 모든 OpenCode 서버/호스트를 중지한 뒤 clone 루트에서 DB 파일만 삭제하세요.

```sh
rm -f -- data/harness.db data/harness.db-wal data/harness.db-shm data/harness.db-journal
```

## 오프라인 평가

[평가 가이드](eval/README.md)에 따라 합성 문항 12개를 내보내고(`export`), 후보별로 같은 문항을 새 세션에서 수동 실행한 뒤 답안을 채점(`grade`)·비교(`compare`)합니다. 평가 도구는 모델을 호출하거나 하네스 DB에 접근하지 않습니다. 예시 답안은 실제 모델 성능 측정 결과가 아닙니다.

---

## 세부 문서

<details>
<summary><strong>설치 범위, 업데이트 및 백업·복원</strong></summary>

### 교체 범위
- `npm run setup` 대상은 `../opencode.jsonc`와 `../.agent/` 아래 `style.md`, `protocol.md`, `roles/*.md`(8개), `templates/*.md`(5개) **총 16개**입니다. 기존 설정을 병합하지 않고 백업 후 교체합니다.
- `config/.agent/roles/qa.md`는 더 이상 관리 대상이 아니며 참조되지 않는 폐기 표시 원본으로만 남습니다. 기존 `.agent/roles/qa.md` 링크나 사용자 파일은 만들지도, 바꾸지도, 삭제하지도 않습니다.
- `.agent/plans/`, `.review/`, 목록 밖 파일·링크, 다른 저장소·전역 설정·통계 DB는 건드리지 않습니다.
- 올바른 상대 링크는 다시 쓰지 않으며, 다른 이름의 clone·상위 `opencode.json`·충돌 디렉터리·하드 링크가 있으면 빌드 전에 중단합니다.

### 수정과 업데이트
- 링크를 통해 저장하면 `config/` 원본이 바뀝니다. 직접 `config/`에서 수정하세요.
- `config/` 내용 변경은 재설치 없이 반영됩니다(감시 누락 시 TUI `/reload`).
- 플러그인 코드(`src/`)·의존성·관리 파일 목록이 바뀌면 모든 호스트를 중지하고 `npm run setup`을 다시 실행합니다. 빌드 대상은 `scripts/install.mjs`의 모듈 목록을 따르며 `git-tools.ts`, `inspect.ts`, `patch.ts`를 포함합니다.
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
| `lead` | 허용 | 허용(단순 수정) | Git 조회 2개 외 확인 | 지정 6종 | 허용 |
| `solo` | 허용 | 허용 | 공통 | 지정 3종 | 허용 |
| `orchestrator` | 로컬 | `.agent/plans/*.md` | 차단 | 지정 5종 | 차단 |
| `scout` | 로컬·웹 | 차단 | 차단 | 차단 | 차단 |
| `reviewer` | 로컬 | 차단 | 고정 Git 조회 | 차단 | 차단 |
| `worker-lite` | 로컬 `read`·`glob` | `VERSION`, `version.txt` | 고정 Git·검사·빌드 | 차단 | 차단 |
| `worker`, `worker-hard` | 허용 | 허용 | 공통 | 차단 | 허용 |
| `explore` | 로컬·웹 | 차단 | 공통 | 차단 | 허용 |
| `general` | 허용 | 허용 | 공통 | 차단 | 허용 |
| `build`, `compaction` | 허용 | 허용 | 공통 | 허용 | 허용 |
| `plan` | 허용 | `~/.opencode/plan/` | 공통 | 허용 | 허용 |
| `title`, `summary` | `.env.example`만 | 차단 | 공통 확인 패턴만 확인 | 차단 | 차단 |

| 플러그인 도구 | `lead`·`orchestrator` | `solo`·`reviewer` | 나머지 |
|---|---|---|---|
| `harness_outcome` | 역할별 라벨 허용 | 역할별 라벨 허용 | 차단 |
| `harness_solo` | 차단 | `solo`만 직접 작업 기록 허용 | 차단 |
| `harness_checkpoint` | `list`·`check`·`save`·`close` 허용 | 차단 | 차단 |
| `harness_worktree` | `list`·`check` 허용, `create`·`remove` 각각 확인(`ask`) | 차단 | 차단 |

- `read`의 `*.env*` 차단은 셸 출력·Git diff·빌드 출력까지 막지 않습니다. `grep`은 경로가 아닌 검색식 기준이므로 `worker-lite`는 `grep`을 닫고 `read`로 로그를 조회합니다.
- `harness_repos`·`harness_status`·`harness_diff`·`harness_changes`의 역할별 권한과 한계는 [읽기 전용 Git 도구](#읽기-전용-git-도구)에 있습니다.
- `WRITE_SCOPE` / `READ_ONLY` 및 `worker-lite`의 버전 숫자 전용 수정 제한은 프롬프트 규칙입니다. 허용된 테스트·빌드 스크립트 자체의 파일 쓰기는 격리되지 않으므로 신뢰하는 저장소에서만 사용하세요.

</details>

<details>
<summary><strong>통계 계산 기준, 보존 정책 및 한계</strong></summary>

### 품질 지표 정의
- **라벨 수집률** = 최종 판정이 있는 작업 / 관측한 작업 *(미판정 `UNKNOWN`은 진행 중·누락 포함)*
- **최종 성공률** = 모든 `success` / (`success` + `failed`) *(전체·에이전트별·모델별 화면의 성공률과 같은 기준)*
- **첫 시도 성공률** = 재작업·승급·이전 QA 실패·리뷰 반려 기록이 없는 `success` / (`success` + `failed`). 관련 기록이 누락되면 과대평가될 수 있습니다.
- 두 성공률 모두 `blocked`와 미판정은 분모에서 제외하고 별도로 집계합니다.
- **재작업률** = `rework`가 1회 이상인 최종 판정 작업 / 최종 판정 작업
- **리뷰 반려율** = `changes_required` / (`pass` + `changes_required`) *(검토 회차 기준, `inconclusive` 별도 표시)*
- 같은 작업·종류·회차는 최초 기록만 인정하며, `lead` 최종 판정은 1회만 받습니다. 분모가 없으면 `—`로 표시합니다.

### 사용량·승급·최근 기록
- **트리별 vs 세션별**: `session.created`의 부모 관계로 묶습니다. **트리별**은 루트(대화방)와 모든 자손 합계, **세션별**은 개별 세션 합계이므로 두 화면을 더하지 마세요.
- **토큰·비용**: 토큰 = 입력 + 출력 + 추론 + 캐시 읽기 + 캐시 쓰기. 비용은 OpenCode 보고 USD(추정치 포함, 실제 청구액과 다를 수 있음). `—`는 전부 미보고, `*`는 부분 합계입니다.
- **승급**: 같은 세션 내 `session.agent.selected` 전환 또는 배정자의 새 세션 `escalated`(`task_id` + `next_session_id`) 호출만 집계합니다. 트리별 `승급 a/b/c`는 `lite→worker / worker→hard / lite→hard` 순입니다.
  - 새 세션 생성을 관측한 뒤 첫 작업자 단계 전에 받은 `escalated`는 보류하고 첫 작업자 단계에서 연결합니다. `lead` 최종 판정 뒤에는 새 승급을 받지 않지만 이미 보류한 승급은 취소하지 않습니다.
  - 보류 중에는 배정자의 마지막 유효한 `escalated` 호출로 대상을 바꿉니다. 새 대상이 이미 작업을 시작했다면 즉시 연결합니다. 잘못된 호출은 기존 보류를 유지하며, 교체된 세션이 뒤늦게 시작하면 별도 작업으로 집계합니다.
  - 새 세션을 관측하지 못했거나 부모가 다르면 보류하지 않습니다. 연결이 충돌하거나 승급 방향이 맞지 않거나 새 세션에서 작업자 외 역할이 먼저 실행되면 연결하지 않습니다. 역할 미상(`?`)인 사용량만으로는 보류를 취소하지 않습니다.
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
통계 변경을 적용하려면 이 clone을 사용하는 모든 OpenCode 호스트를 중지하고 clone 루트에서 `npm run setup`을 실행한 뒤 호스트를 다시 엽니다. 첫 조회/기록 시 없는 테이블(`usage_sessions`, `usage_events`, `task_owners`, `task_marks`, `task_profiles`, `pending_escalations`, `non_worker_starts`, `task_runs`, `step_times`, `rework_times`, `solo_tasks`, `compactions`, `failure_causes`)과 인덱스를 자동 추가하며 기존 기록은 보존합니다(DB 삭제 불필요). 회차 중복 방지용 `task_runs`에는 원본 세션·메시지 ID가 아닌 해시와 종류·회차를 기록하고, 해당 라벨 삭제 시 함께 지웁니다.

### H2 통계 이전 (선택, 1회성)
1. 이 clone을 쓰는 모든 호스트를 중지하고 `npm run setup`을 완료합니다.
2. 호스트를 다시 열기 전에 `node scripts/migrate-h2.mjs`를 실행합니다. 대상 DB나 보조 파일이 이미 있으면 중단합니다.
3. `${XDG_DATA_HOME:-$HOME/.local/share}/opencode-harness/harness.db`를 읽기 전용으로 열어 커밋된 `samples`만 새 DB로 복사합니다.

### 개발 검증
```sh
npm run typecheck
npm test

# clone 루트에서 Bash로 실행 (설치된 node_modules와 Bun 필요)
(
  set -e
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  cp -a package.json tsconfig.json src scripts test node_modules "$tmp/"
  cd "$tmp"
  node node_modules/typescript/bin/tsc
  bun --no-install test/bun-smoke.mjs
)
```
- `npm test`는 임시 빌드·격리된 DB와 테스트용 Git 저장소를 사용합니다. 위 Bun 검사는 임시 복사본에서 플러그인 로딩·도구 등록·반복 실패 경고·DB 재연결·TUI 조회를 확인하며 설치된 `dist/`를 바꾸지 않습니다.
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
