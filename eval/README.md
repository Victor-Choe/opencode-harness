# 오프라인 평가

Node 24.10 이상(`node:sqlite`의 `setAuthorizer` 필요). 저장소 루트에서 실행한다.
도구는 모델·네트워크를 호출하지 않으며 하네스 DB를 읽거나 쓰지 않는다.
라우팅 6문항, 구현 2문항, 근거 판단 4문항으로 구성된다.
라우팅 문항은 최초 담당자 선정, 작업자 결과 처리, 별도 검증 작업자 요청 여부 중 하나만 묻는다.
**`synthetic-a/b`는 예시용 합성 답안이다. 실제 모델 성능을 측정한 결과가 아니다.**

```sh
npm run -s eval -- export
npm run -s eval -- grade eval/synthetic-a.json
npm run -s eval -- compare eval/synthetic-a.json eval/synthetic-b.json
```

## 실제 후보 비교

1. `export`의 JSON을 저장한다(`> prompts.json`). 각 후보에 같은 `cases[].prompt`를 한 문항씩 새 세션에서 수동으로 입력한다. 역할 지침과 실행 조건은 비교 대상 외에는 고정한다. 도구 실행은 끄고 정답·샘플·저장소는 노출하지 않는다.
2. 후보별로 UTF-8 JSON 파일을 만든다. `version`과 `hash`는 내보낸 값을 그대로 복사한다. `profile`은 `^[a-z0-9][a-z0-9._-]{0,63}$`(예: `p1-123456abcdef`), 선택 항목 `model`·`config`는 `^[\w][\w./#-]{0,127}$`이다.
3. `outputs`에 `{"id":"문항 ID","answer":응답값}`을 넣는다. 문자열·배열·객체를 이중 인코딩하지 않는다. JSON이 아닌 응답은 원문 문자열로, 응답이 없는 문항은 항목을 생략한다. 예시 틀:

```json
{"version":3,"hash":"<export의 hash>","profile":"trial-a","outputs":[]}
```

4. `npm run -s eval -- grade trial-a.json`으로 채점한다. `npm run -s eval -- compare trial-a.json trial-b.json`은 **원본 답안** 두 개를 다시 채점해 문항별 상태와 합계 차이(B−A)를 보여 준다. JSON은 stdout, 요약은 stderr다.

## 판정과 한계

- `pass` 정답, `fail` 오답, `missing` 미제출, `invalid` 형식 오류·금지 SQL·실행 오류·시간 초과. 분모는 항상 12다. 파일 오류(64 KiB 초과, 중복 키, 알 수 없거나 중복된 ID 등) 또는 현재 코퍼스 버전·SHA-256 불일치 시 처리를 거부한다.
- 버전 3의 해시는 문항·정답·테스트 데이터와 채점 코드(`cli.ts`, `sql.ts`)를 포함한다. 문항·채점 기준·해시 계산 방식은 같아 버전 3을 유지했지만 TypeScript 전환으로 코드 내용과 해시가 바뀌었다. 이전 버전이나 이전 해시의 답안은 채점·비교할 수 없다. 현재 `export`로 다시 평가한다.
- SQL은 `SELECT`/`WITH`로 시작하는 단일 조회(4,096바이트 이하, `? @ $ :` 제외)만 허용한다. 하위 쿼리·CTE·복합 쿼리를 포함해 어느 위치에서든 `LIMIT` 키워드를 쓰면 `invalid`다. 문자열·주석·따옴표나 대괄호로 감싼 식별자 안의 `limit`이나 더 긴 이름의 일부는 키워드로 보지 않는다.
- 결과가 맞아도 가장 바깥쪽에 `ORDER BY`가 없거나 동점일 때 팀 이름순으로 정렬하지 않으면 `fail`이다. 새 메모리 DB 두 개에서 결과를 확인하고, 동점 순서가 우연히 맞지 않도록 마지막에 역순 정렬 키를 추가해 다시 검사한다. 별도 프로세스의 총 제한 시간은 5초다. 초과 시 stderr에 `i1: SQL timeout`을 표시한다. JS·셸 응답은 실행하지 않는다.
- 접근 규칙은 18개 입력 조합을 모두 검사한다. 근거 판단 문항의 `PASS`·`FAIL`은 판정을 입증하는 실행 기록 ID만 한 번씩 인용한다. `UNVERIFIED`는 근거 부족을 보여 주는 기록이 있어도 `evidence`에 `[]`를 쓴다.
- 작은 고정 문항에서 나온 차이에 통계적 유의성을 부여하지 않는다. 제한 시간에 가까운 SQL은 실행 환경에 영향을 받는다. 실제 에이전트의 도구 사용·비용·지연 시간은 평가하지 않는다.
