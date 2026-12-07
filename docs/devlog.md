# hcom_gui 개발 로그 (Devlog)

## 2026-12-01 — v1.2.0 개발 및 안정성·UX 정비 (`feat/v1.2.0`)

### 1. v1.2.0 핵심 기능 구현 (`d96bf62`)
- **이름 변경**: 프로젝트명(상단 헤더·사이드바)과 워커명(우측 카드) 옆에 편집 아이콘 버튼을 추가하고 `#renameModal` 및 `PATCH /api/projects/:projectId`, `PATCH /api/projects/:projectId/workers/:workerId/settings`로 영속화 + SSE `delta.project`/`delta.worker` 동기화.
- **우클릭 작업 폴더 할당**: 프로젝트 항목 우클릭 → `작업 폴더 할당...` 추가 (`assignProjectFolder`). Electron에서는 네이티브 폴더 선택기, 웹에서는 `#assignFolderModal` 사용. 작업 중에는 `409`로 차단.
- **워커 3색 LED + 플로팅 툴팁**: 워커의 `'작동 중'` 텍스트 표시를 삭제하고 LED 점(`초록: 켜짐`, `주황: 작업중`, `빨강: 꺼짐`) + `#ledHoverTooltip`으로 대체. 실제 작업 수행 중(`working`/`starting`/`needs_attention`)만 주황색 `작업중`으로 구분.
- **오케스트레이터 LED 제거 및 실 CLI 진행 표시**: 사이드바·대화창·설정 모달의 오케스트레이터 LED를 제거하고, 합성 `'접수 중...'` / `'Codex 요청 분석 시작'` 대신 Codex App Server 및 `agy` CLI의 실제 스트림 이벤트(`item/reasoning/*Delta`, `item/agentMessage/delta`, `turn/plan/updated`, `step_update`)를 표시.
- **VS Code 열기 버튼 삭제**: `#openVscodeBtn` 및 `/api/projects/:projectId/open`의 `vscode` 타깃 제거.

### 2. 안정성·장시간 유휴 버그 수정 (`d14584f`)
- **원인 분석**:
  - `already has an active writer` (-32600): 설치형 `hcom_gui.exe`와 `scripts/dev-web.ts`가 동일한 `state.sqlite`의 같은 스레드에 동시 접속해 발생.
  - 5분 타임아웃: Codex App Server 무응답 시 `CodexSession`이 `kill()`된 뒤 `runtime.codex`가 정리되지 않아 연쇄 실패 발생.
- **수정**:
  - `CodexSession.isAlive()` / `AgyOrchestratorSession.isAlive()` 추가 및 죽은 세션 자동 정리·재연결.
  - `runTurn(input, signal)`에 `AbortSignal` 연결로 취소(■) 시 즉시 턴 중단 및 `request:${projectId}` 락 해제.
  - 턴 고정 300초 타임아웃을 스트림 활동 기반 유휴(idle) 타임아웃으로 전환.
  - `ensureCodexSession` 실패 시 `client.close()` 호출로 좀비 프로세스 누수 차단 및 `already has an active writer` 한글 안내 추가.
  - `startFollowLoop` 단절 시 2초 자동 재구독, `runtime.events` 500건 상한, 유휴 `codexParticipant` 생존 재검증, 사용량 폴링 60초→5분 완화, SSE `project.renamed`/`project.folder_assigned` 보강.

### 3. 코드 간결화·UX 개선 및 문서 현행화 (완료)
- `docs/design/architecture.md`, `docs/handoff.md`, `docs/devlog.md`, `README.md` 최신화 (맥락 및 인계 문서 지속 유지, 백엔드 `handoff` API/테이블 보존).
- 프로젝트 삭제(`DELETE /api/projects/:projectId`), 새 대화 시작(`POST /api/projects/:projectId/reset-session`), Electron `X` 버튼 완전 종료 추가.
- 미사용 CSS 56개 규칙(~337줄) 및 프론트 죽은 코드(`statusDotClass`, `expandedDelegations`, `workerChatDrafts`, `workerAutoApplyTimers`, `handleDirectWorkerChat`) 삭제, `#bannerNotice` 플로팅 토스트화, 워커 카드 중복 컨트롤·비활성 '작동 중' 버튼·`worktree` 입력란·강제 재시작(`autoApply`) 제거.
- `npm run typecheck`, `npm run build`, DOM ID 정합성 검사(86개 참조 누락 0건), `npm test` 53/53 통과.

## 2026-12-05 — 워커 위임 무한 로딩 버그 수정 (`feat/v1.2.0`)
- **원인**:
  1. `handleCodexToolCall`의 `delegate_work`가 비동기 `await` 이전 동기 락이 없어, 한 턴 내 병렬 `delegate_work` 2건이 동시 통과하며 두 번째 위임이 `active.delegation`을 덮어씀.
  2. 워커가 PowerShell에서 `hcom send @name` 실행 시 스플래팅으로 `scope: "broadcast"`, `delivered_to: ["hula", "varo"]`로 회신됐는데, `isWorkerReply`가 `scope === 'mentions' && delivered_to.length === 1`만 허용해 실제 도착한 회신(`reply_to`, `intent: inform`)을 무시하고 180초 대기 → 뒤따른 요청까지 `accepted` 락 대기.
  3. `warmUpStoppedWorkers`의 `settleWorker`가 이미 작업 수신 후 실행 중(`esc to cancel`)인 워커를 프롬프트 미비어 있음으로 오판해 타임아웃 강제 종료(`kill`).
- **수정**:
  - `ActiveRequestState.delegating` 동기 락 추가로 한 턴 내 병렬 `delegate_work` 경쟁 조건 차단.
  - `isWorkerReply`에서 `scope: 'broadcast'` 포함 `delivered_to.includes(sender.name)` 허용 및 회신 규칙 안내를 `hcom send "@${senderName}"` 큰따옴표로 보강.
  - `settleWorker`에서 `esc to cancel` 감지 시 이미 작업 중인 워커로 인정해 강제 종료 방지, `ensureWorkerLiveForSend` 최신 상태 재조회 보강.

### 추가 구조 개선 (과설계 해소 · 병렬 위임 · 메인 대화창 가시성)
- **`isWorkerReply` 조건 완화** (`src/hcom/index.ts`): `reply_to` 누락·`intent` 누락(`ack`/`request` 제외)·`broadcast`/다중 `delivered_to` 회신도 정상 회신으로 인정.
- **병렬 다중 워커 위임 (`active.delegations[]`)** (`src/runtime/index.ts`): 한 턴에서 서로 다른 워커에게 동시에 `delegate_work`를 호출하고 `Promise.all`로 병렬 대기 후 모든 회신을 취합해 검수 턴에 전달하도록 개선.
- **워커 준비 오판 방지** (`prepareWorkerLaunch`): `settleWorker` 미통과 시에도 실제 `hcom` 참가자가 `processBound && (listening | active)`이면 강제 종료하지 않고 정상 통과.
- **메인 대화창 인라인 워커 카드** (`src/web/app.ts`, `src/web/styles.css`): 오케스트레이터 대화 피드 안에 각 워커 위임 지시·진행 상태·회신 결과를 인라인 카드로 표시.

### 4. 전방위 멈춤·데드락·경합 감사 및 스트레스 테스트 (`test/hang-and-resilience.test.ts`)
- **재진입 데드락 제거**: `ensureCodexSession`(`codex:${projectId}` 락) 내부에서 `ensureCodexParticipant` 호출 시 `allowStartSession: false`로 같은 락 재진입 차단.
- **작업 중 워커 사망 즉시 감지 & LED 보존**: `waitForWorkerReply`에서 작업 시작(`started === true`) 이후에도 `stopped`/`inactive` 이벤트 및 10초 주기 생존 검사로 즉시 실패 처리하고, `handleRequestFailure`가 이미 종료된 워커 상태를 `'ready'`로 덮어쓰던 버그 수정.
- **워커 활동 유휴 타임아웃 연장**: 워커 활동 이벤트 수신 시 `deadline`을 연장(최대 4배 상한)해 긴 정상 작업의 오탐 타임아웃 방지.
- **일시 `follow` 단절 복원력**: `hcom events --follow` 일시 종료 시 최대 3회 자동 재구독하여 대기 중이던 회신을 유실하지 않도록 개선.
- **조기 취소 지원**: `runCodexRequestLoop`/`sendDirectWorkerMessage`가 세션·워커 시작 전 `activeRequest`를 먼저 등록해 준비 중 취소 즉시 반영.
- **`hcom.send` 참가자 만료 자동 재시도 & `working` 고착 방지**: `sendTaskWithRetry`로 1회 자동 재등록 재시도 및 최종 실패 시 워커 `'ready'` 복구.
- **Codex 0.172.0 프로토콜 정합성 & 취소 정교화**: `generate-json-schema`로 스키마 실측 후 `turn/interrupt` 선전송, 취소 시 오류 오분류 방지, `item/permissions/requestApproval` 안전 처리.
- **SQLite / 프론트엔드 보강**: `PRAGMA busy_timeout = 5000` 추가, 프론트엔드 `request.progress` 스트림 델타 제자리 병합(DOM 폭증 방지), SSE 재연결 시 자동 재동기화, 토스트 타이머 단일화 및 상단 오버레이 배치.
- 신규 `test/hang-and-resilience.test.ts` 7개 스트레스 테스트 추가 및 전체 60/60 통과.

### 5. UI/UX 유지 전체 디버깅 및 Electron 44 라이브 E2E 검증
- **전역 SSE 인증 401 버그 수정 (`src/server/index.ts`)**: `GET /api/events?token=...`가 SSE 쿼리 토큰 허용 조건에서 누락되어 앱 기동마다 401 실패하던 문제를 수정하고, `/api/projects/:projectId/events` 스트림 종료 가드(`res.writableEnded`) 추가.
- **마크다운 렌더러 브라우저 무한 루프 수정 및 스타일 복원 (`src/web/app.ts`, `src/web/styles.css`)**: 속성이 붙은 코드펜스(```` ```ts title="x" ````)나 빈 헤딩(`### `)에서 `renderMarkdownSafe`가 무한 루프에 빠지던 치명 버그를 수정하고, `fa22b8e` 정리 시 누락된 `.md-h1`/`.md-h2`/`.md-h3` 스타일 복원.
- **Git 한글 경로·바이너리 보호 (`src/projects/git.ts`)**: `runGit`에 `-c core.quotepath=false`, 15초 타임아웃, 10MB 버퍼 상한을 추가해 한글 파일명 옥탈 이스케이프 버그 수정 및 untracked 바이너리 파일 Diff 미리보기 차단 추가.
- **CLI 진단 Windows 콜드스타트 보강 (`src/server/diagnostics.ts`)**: `probeBinaryAsync` 타임아웃 4초→12초 확대 및 일시 실패 시 캐시 TTL 10초 단축, 타임아웃 한국어 안내 추가. `HcomAdapter.listActive` JSON 파싱 예외 래핑(`src/hcom/index.ts`), `switchOrchestratorEngine` 참가자 검증 시각 초기화(`src/runtime/index.ts`).

### 6. 병렬 위임 전수 리뷰 결함 6건 수정
- **형제 워커 승인 상태 덮어쓰기 차단 (`src/runtime/index.ts`)**: `waitForWorkerReply`에서 `waiting_approval` 해제 시 `req.pendingApproval?.workerId === requestContext.workerId`인 경우에만 해제하도록 가드 추가.
- **병렬 `Promise.all` fail-fast 중단 (`src/runtime/index.ts`)**: 병렬 대기 중 한 워커 실패 또는 루프 예외 발생 시 `abortController.abort()`를 즉시 호출해 나머지 형제 `waitForWorkerReply` 루프가 타임아웃까지 잔류하지 않도록 차단.
- **`request.codex_reviewing` SSE 발행 정합성 (`src/runtime/index.ts`)**: 개별 워커 회신 시에는 `request.worker_working`을 발행하고, 배치의 모든 워커 회신이 모인 직후 DB `codex_reviewing` 갱신과 함께 `request.codex_reviewing` 이벤트를 정확히 1회 발행.
- **Antigravity(`agy`) 오케스트레이터 병렬 `delegate_work` 지원 (`src/agy/index.ts`)**: `extractAgyToolCalls()`로 다중 `hcom_tool_call` 블록 및 JSON 배열 파싱 지원, `runTurn`에서 `Promise.all` 병렬 실행.
- **병렬 위임 재시작 복구 (`src/runtime/index.ts`)**: `resumePendingRequest`가 마지막 1건이 아닌 최신 라운드의 미검수 `sent`/`replied` 위임 전체를 복구해 `runCodexRequestLoop`에 전달하도록 개선.
- **`#` 접두사 `reply_to` 정규화 및 워커 개명 인라인 카드 동기화 (`src/hcom/index.ts`, `src/web/app.ts`)**: `reply_to: "#275"` 형태를 `.replace(/^#/, '')`로 정규화하고, 워커 이름 변경 SSE 수신 시 해당 워커 위임을 포함한 요청 그룹을 즉시 재렌더하도록 보강.
- **HTTP 서버 keep-alive `ECONNRESET` 경합 방지 (`src/server/index.ts`)**: `server.keepAliveTimeout = 65_000`, `server.headersTimeout = 66_000`으로 상향해 Node 기본 5초 유휴 종료와 클라이언트(브라우저/`undici`) 풀 재사용 간 간헐적 `ECONNRESET` 제거.

## 2026-12-06 — 과설계 제거 · 오케스트레이터 자율 완수 · 원본 hcom 네이티브 단순화 (`feat/v1.2.0`)
- **오케스트레이터 자율 완수 및 강제 위임·강제 워커 기동 제거 (`src/runtime/index.ts`, `src/agy/index.ts`)**:
  - 모든 사용자 요청마다 정지된 워커를 강제로 띄우던 `warmUpStoppedWorkers` / `warmUpPromises` 삭제. 워커는 사용자가 켠 상태를 유지하고, 오케스트레이터가 실제로 `delegate_work`를 호출할 때만 필요에 따라 자동 시작.
  - `buildDelegateTools(workers)`로 프로젝트에 등록된 워커 목록(`workerId`, 이름, AI, 모델)을 도구 설명에 기본 포함해 오케스트레이터가 첫 턴부터 워커 존재를 자연스럽게 인지하도록 개선. 동시에 "오케스트레이터 단독 완수 가능, 위임은 자율 선택(강제 아님)"을 명확히 안내.
  - `delegate_work` 워커 시작 실패 시 RPC 예외 대신 `{ success: false }` 도구 결과로 반환하고, 병렬 대기(`Promise.allSettled`)에서 일부/전체 워커가 실패·시간 초과해도 요청 전체를 중단하지 않고 형제 워커를 보호하며 실패 통지를 오케스트레이터 검수 턴으로 전달해 직접 완수 가능하도록 전환(명시적 사용자 취소만 즉시 중단).
  - `ensureCodexSession`에서 `hcom.startCodex`를 best-effort로 처리해 hcom 참가자 등록 일시 실패가 오케스트레이터 단독 작업을 막지 않도록 보강.
- **원본 `hcom` 네이티브 워커 라이프사이클 및 PTY 키 주입 해킹 제거 (`src/hcom/index.ts`, `src/runtime/index.ts`, `src/codex/index.ts`, `electron/main.ts`)**:
  - 작업 중 워커를 갑자기 취소시키거나 입력칸을 오염시키던 `clearBannerOverlay`(`ESC`, `' \x08'`), `probeInputEcho`(`'x'`, `Ctrl+U`), `clearJammedInput`/`isJammedTerminal`(`Ctrl+U`/`Ctrl+L`), `settleWorker`의 45초 `Ctrl+L`+에코 프로브 루프를 전면 제거.
  - `hcom --headless --json --go`가 `readiness: 'ready'`를 반환하면 추가 PTY 폴링 없이 즉시 통과하고, `starting` 상태일 때만 키 주입 0회의 수동 `settleWorker`로 준비 완료·신뢰 프롬프트만 확인.
  - 중지된 워커 기록 유실/만료 시 `startWorker`가 새 세션으로 자동 폴백, 만료된 Codex 스레드(`thread not found`) 시 `startThread`로 자동 폴백, 이미 회신이 도착한 뒤 `probeWorker` 일시 실패 시 회신 보존, `stopWorker`/`stopWorkerByName` 종료 확인 유예 및 `requestProgress` 메모리 상한(40건) 정리.
  - `CodexSession.serverRequest` 도구 호출 완료 후 유휴 타이머 재갱신, `electron/main.ts`의 하드코딩 기본 모델(`gpt-6.1-sol`) 제거.
- **프론트엔드 상태 경합·누수·시각 디테일 수정 (`src/web/app.ts`, `src/web/styles.css`)**:
  - 빠른 프로젝트 전환/파일 Diff/사용량 조회 경합 방지(`activeRefreshSeq`, `fileDiffReqSeq`, `usageReqSeq`), `patchWorkerLiveSlot`/`patchWorkerLogSlot` 교차 프로젝트 DOM 오염 차단.
  - 프로젝트 이름 변경 시 중앙 웰컴 카드 제목 즉시 동기화, 작업 폴더 할당 시 사이드바·워커 상태 즉시 재동기화(`project.folder_assigned`), 프로젝트 삭제 시 메모리 맵·`composerTarget` 정리, 전송 실패 시 입력 프롬프트 복원, `loadOlderBtn` 오류 후 영구 비활성화 수정, 모달/클릭/스크롤 시 `#ledHoverTooltip` 자동 숨김.
  - 작업 폴더 할당 모달 `찾아보기` 버튼 줄바꿈 방지(`.input-row .btn`), 다크 모드 전환 시 버튼·활성 항목 120ms 흰 잔상 제거(`html.theme-switching`) 및 다크 모드 `.effort-fast-btn`/`.modal-backdrop` 대비 보강.
- **검증**: 신규 `test/debug-regressions.test.ts` 4건 추가, `npm run typecheck`, `npm run build`, `dist/` JS 구문 검사, 격리 Electron 44 라이브 E2E 20/20(콘솔·페이지·HTTP 오류 0건 + 스크린샷 육안 검증), `npm test` 65/65 전원 통과.
