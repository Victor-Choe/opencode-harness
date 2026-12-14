# opencode-harness

[Victor-Choe/opencode-harness](https://github.com/Victor-Choe/opencode-harness)의 OpenCode V2.5.1용 관측 전용 플러그인입니다. 모델·권한·재시도 정책을 바꾸지 않습니다.

## 로컬 설치

1. Node.js 24와 npm으로 **이 폴더에서** 빌드합니다.

   ```sh
   npm ci --ignore-scripts
   npm run build
   ```

2. 관측할 프로젝트의 `opencode.json(c)`에 **빌드한 폴더 경로**를 추가합니다. 기존 `plugins` 항목은 유지하세요.

   ```json
   {
     "plugins": ["/absolute/path/opencode-harness"]
   }
   ```

   설정 파일 기준 상대 경로(예: `./opencode-harness`)도 가능합니다. npm의 동명 패키지와는 무관합니다. 플러그인 ID는 `victor-choe-harness`입니다.

3. OpenCode **TUI**에서 `/harness-stats`를 실행합니다. 목록에 없으면 `/reload`로 설정을 다시 읽습니다. 해제하려면 추가한 경로만 삭제합니다.

## 통계 읽기

명령은 서버의 읽기 전용 RPC로 통계를 가져와 대화 상자에 표시합니다. 모델을 호출하거나 세션에 메시지를 추가하지 않습니다. GUI·서버 명령 목록에는 등록되지 않습니다.

- **실행 종료**: 관측된 `session.execution.succeeded/failed/interrupted` 합계와 실패·중단 건수입니다. 정상 종료는 작업 성공, 테스트 통과 또는 답변 품질을 뜻하지 않습니다.
- **단계**: `session.step.started`의 `data.started`부터 `ended/failed` 또는 `first-token`의 `created`까지의 차이(ms)입니다. `failed`와 `finish: "error"`를 실패로 셉니다. 서버 시계 변경이나 이벤트 발행 지연의 영향을 받으며, 도구 대기 등도 포함될 수 있어 순수 모델 지연은 아닙니다.
- **도구**: `session.tool.called`부터 `success/failed`까지의 시간입니다. 단계와 도구 시간은 중복될 수 있습니다. **재시도 예약**은 `session.retry.scheduled` 건수이며 실제 재호출 횟수가 아닙니다.
- 평균 옆 괄호는 시간을 측정한 건수입니다. 시작을 놓치면 건수만 세고, 알 수 없는 이름과 시간은 `?`, `—`로 표시합니다. 누적 시간 상위 3개를 에이전트·제공사/모델 조합별, 도구별로 각각 표시합니다.

## 범위와 한계

- 구독 이후 디렉터리와 워크스페이스가 정확히 일치하는 이벤트만 셉니다. 위치가 없거나 다른 이벤트는 제외하며, 이전 세션 이력을 조회하거나 누락분을 복구하지 않습니다.
- 프로젝트·위치별로 OpenCode 서버의 로컬 플러그인 저장소에 최근 **128건**(종료·재시도 예약 합산)을 유지합니다. 같은 이벤트의 부분 관측값은 합쳐 한 번만 셉니다. 진행 중인 단계·도구는 메모리에 최대 256건만 유지합니다.
- 시각, 해시 키, 허용된 식별자(그 외는 `#` 해시 별칭), 상태와 시간만 기록합니다. 프롬프트·응답·코드·도구 인자 및 출력·오류 원문·인증 정보는 읽어 저장하지 않으며 외부로 통계를 보내지 않습니다.
- **일부 기록 누락 경고**는 이번 로드 중 오류가 있었다는 뜻입니다. 다음 이벤트부터 계속 수집합니다. 저장소 정리가 실패하면 임시로 행이 더 남을 수 있으며, 정리가 가능해질 때까지 새 기록을 쓰지 않습니다. **수집 중단**은 구독이 끝났다는 뜻입니다. 기존 기록은 조회할 수 있지만 중단 동안의 이벤트는 빠집니다.
- 작업별 성패, 정확한 모델 요청 수, 토큰·비용, 모델 변형별 통계는 제공하지 않습니다.

개발 검증: `npm run typecheck`와 `npm test`(빌드 및 격리된 SDK·이벤트·명령 테스트).

### 호스트 동작 확인 근거

[@opencode/core 2.5.1 배포본](https://registry.npmjs.org/@opencode/core/-/core-2.5.1.tgz)의 `package/dist/chunks/` 기준입니다. 다른 버전에서는 달라질 수 있습니다.

- `project-k40f3mye.js:737–755`, `project-jba32skh.js:49–56`: 키 오름차순, `next`는 마지막 키, `after`는 그 키를 제외합니다. 시각을 역순 키로 바꿔 최신 기록부터 읽습니다.
- `project-k40f3mye.js:678–695`, `project-r8hdaqg2.js:383–405,428–444`: 구독마다 새 실시간 큐를 만들며 자동 재생하지 않습니다. 별도 `replay`가 발행하는 이벤트에는 `location`이 없어 제외됩니다.
- `project-p4jxmhbf.js:57–78`, `project-s23yt7a2.js:69–76`, `project-r8hdaqg2.js:289–299`: 단계 시작 시각과 이벤트 생성 시각 모두 `Clock.currentTimeMillis`를 사용합니다.
