# hcom_gui 아키텍처 (v1.2.0)

Windows 환경에서 로컬 프로젝트 폴더(Git 저장소 또는 일반 폴더)를 등록해 프로젝트별 `HCOM_DIR`, 오케스트레이터 세션(`Codex` 또는 `Antigravity`), 기본·추가 워커(`Antigravity` 또는 `Codex`)를 격리 실행·재개하는 Electron + Express + SQLite 데스크톱 앱입니다.

## 1. 핵심 기능 및 화면 구성

- **좌측 레일 + 프로젝트 사이드바**: 섹션 분류(우클릭 생성·이동·삭제), 프로젝트 검색, 프로젝트 이름 변경 아이콘, 우클릭 메뉴(작업 폴더 할당·이름 바꾸기·새 대화 시작·프로젝트 삭제), 좌측 하단 실시간 사용량 링 & 설정 모달.
- **중앙 대화 캔버스**:
  - 상단 헤더: 프로젝트명 + 이름 변경 아이콘, 현재 Git 브랜치 배지, `폴더` 열기, `새 대화`(스레드 초기화), 우측 패널 토글.
  - 플랫 대화 피드: 오케스트레이터 LED 없이 실제 CLI 스트림 이벤트(`item/reasoning/*Delta`, `item/agentMessage/delta`, `turn/plan/updated`, `step_update`) 기반 진행 요약, 완료 시 변경 파일(`+`/`-`) Diff 카드, `waiting_user`/`waiting_approval` 인라인 액션.
  - 하단 플로팅 컴포저: 전송 대상(`오케스트레이터` / `직접 · 워커`), 오케스트레이터 AI 전환(`Codex` ↔ `Antigravity`, 세션 ID 보존 + 크로스 엔진 맥락 인계), 모델·추론 강도·권한 선택, 전송/중지 버튼.
- **우측 워커 패널**: 워커별 3색 LED(`초록: 켜짐`, `주황: 작업중`, `빨강: 꺼짐`) + 마우스오버 플로팅 툴팁, 이름 변경 아이콘, 헤더 1클릭 모델·추론·권한 선택, 펼침 시 시작/중지 제어 및 실시간/온디맨드 워커 로그.

## 2. 모듈 구조

| 모듈 | 책임 |
| --- | --- |
| `electron/main.ts` | 단일 인스턴스 락, 네이티브 폴더·설치 파일 선택, 창 닫기(`X`) 시 백엔드·세션 완전 종료, 제자리 `.exe` 업데이터 |
| `src/server/` | `127.0.0.1` 루프백 Express 서버, 토큰(`X-Hcom-Token`)·Origin·CSP 보안, CLI 진단(`diagnostics.ts`), 실시간 모델 카탈로그(`models.ts`), 멀티 프로바이더 사용량(`usage.ts`), 전역·프로젝트 SSE |
| `src/store/index.ts` | `node:sqlite` WAL 저장소 (`projects`, `project_sections`, `codex_sessions`, `workers`, `requests`, `delegations`, `hcom_cursors`, `handoffs`, `project_events`) 및 무손실 스키마 마이그레이션 |
| `src/runtime/index.ts` | `KeyedLock` 슬롯 직렬화, `ProjectManager` 멀티라운드 오케스트레이션(`list_workers`, `delegate_work`, `ask_user`), 프로젝트 이름 변경·폴더 재할당·삭제·세션 초기화, 죽은 세션 자동 복구, 취소 시 `AbortSignal` 즉시 중단, `hcom events --follow` 자동 재연결 |
| `src/codex/index.ts` | Codex App Server stdio JSON-RPC 클라이언트, `isAlive()`, 유휴(idle) 타임아웃, `AbortSignal` 중단 |
| `src/agy/index.ts` | Antigravity CLI(`agy --output-format stream-json`) 오케스트레이터 클라이언트, `isAlive()`, 유휴 타임아웃, `AbortSignal` 중단 |
| `src/hcom/index.ts` | 프로젝트별 `HCOM_DIR`·환경변수 격리(`session-env.ts`), 워커 실행·재개·수동 준비 확인(`settleWorker`, 키 주입 없음), `injectInput`(명시 승인 전용), `readTranscript`, 이벤트 구독 |
| `src/web/` | 순수 DOM(XSS-safe `textContent`) 프론트엔드 (`index.html`, `styles.css`, `app.ts`), 라이트/다크/시스템 테마 |

## 3. 격리·안정성 원칙

- **프로젝트 격리**: Git 저장소는 `git-common-dir`, 일반 폴더는 `dir:<normalizedPath>`로 고유 식별하며, `%LOCALAPPDATA%\hcom_gui\projects\<projectId>\hcom`을 `HCOM_DIR`로 분리하고 부모 세션 환경변수를 제거합니다.
- **오케스트레이터 자율 완수 & 비강제 위임**: `buildDelegateTools(workers)`로 프로젝트 워커 목록을 오케스트레이터에 기본 인지시키되, 워커 강제 기동(`warmUp`)이나 위임 강제 없이 오케스트레이터가 모든 작업을 단독 완수하거나 필요 시 병렬 위임할 수 있습니다. 워커 시작/실행 실패나 시간 초과 시에도 요청을 중단하지 않고 결과를 오케스트레이터에 전달해 직접 마무리합니다.
- **세션 안정성**: 타임아웃/크래시로 종료된 `CodexSession`·`AgyOrchestratorSession`은 `isAlive()` 검사로 즉시 정리하고 다음 요청에서 자동 재연결합니다. `resumeThread` 실패 시 `client.close()`로 자식 프로세스 누수를 막고, 스레드 만료(`not found`)나 중지 워커 유실 시 새 세션으로 자동 폴백합니다.
- **장시간 유휴 대응**: `hcom events --follow` 단절 시 2초 백오프로 자동 재구독하고 `runtime.events`를 500건으로 상한 제한하며, 유휴 만료된 `codexParticipant`를 자동 재등록합니다.
