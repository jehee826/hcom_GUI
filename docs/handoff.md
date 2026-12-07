# hcom_gui 인계 문서 (Handoff)

다른 에이전트나 개발자가 바로 이어서 작업할 수 있도록 현재 프로젝트의 목적, 상태, 제약, 다음 작업을 정리한 문서입니다.

## 1. 프로젝트 목적
- Windows에서 Codex CLI와 Google Antigravity CLI(`agy`)를 프로젝트 단위로 격리 실행하고, 한 화면에서 오케스트레이션·워커 위임·직접 대화·변경 파일 Diff·실시간 CLI 진행 로그를 제어하는 Electron 데스크톱 앱(`hcom_gui`).

## 2. 현재 상태 (브랜치: `feat/v1.2.0`)
- 기준 릴리즈: `v1.1.0` (`main` 병합 완료, 버전 브랜치 `V1.0.0`, `V1.1.0` 보존).
- `package.json` 버전은 사용자 최종 완료 확인 전까지 `1.1.0` 유지 (릴리즈 확정 시 `V1.2.0` 브랜치 생성 후 `1.2.0` + `.github/release-notes/1.2.0.md` 반영).
- 구현 완료된 v1.2.0 기능:
  1. 프로젝트·워커 이름 변경 아이콘(사각형+연필 SVG) 및 `PATCH /api/projects/:projectId` / `PATCH .../workers/:workerId/settings`
  2. 프로젝트 우클릭 작업 폴더 할당(`assignProjectFolder`, 작업 중 409 차단)
  3. 워커 `'작동 중'` 텍스트 삭제 → 3색 LED(`초록: 켜짐`, `주황: 작업중`, `빨강: 꺼짐`) + 마우스오버 플로팅 툴팁
  4. 오케스트레이터 LED 삭제 및 합성 `'접수 중...'` 제거 → 실제 CLI 스트림 이벤트 표시
  5. `VS Code로 열기` 버튼 및 백엔드 `vscode` 타깃 삭제
  6. 세션 자동 복구(`isAlive`), 취소 시 `AbortSignal` 즉시 턴 중단, 활동 기반 유휴 타임아웃, `resumeThread` 실패 시 프로세스 누수 방지, `startFollowLoop` 자동 재구독, 유휴 사용량 폴링 5분 완화
  7. 프로젝트 삭제(`DELETE /api/projects/:projectId`), 새 대화(세션 초기화, `POST /api/projects/:projectId/reset-session`), Electron 창 `X` 버튼 완전 종료
  8. 죽은 CSS 56개 규칙(~337줄) 및 프론트 죽은 코드 삭제, `#bannerNotice` 플로팅 토스트화, 워커 카드 중복 컨트롤·`worktree` 입력란·강제 재시작(`autoApply`) 제거
  9. 전방위 디버깅 완료: 전역 SSE `/api/events` 401 인증 버그, `renderMarkdownSafe` 무한 루프 + `.md-h1~3` 스타일 복원, Git 한글 경로 `-c core.quotepath=false` + 바이너리 Diff 보호, CLI 진단 타임아웃/캐시 보강, 프로젝트 전환·로그 슬롯·Diff·사용량 경합 차단, 다크 모드 전환 잔상 제거(`theme-switching`) 및 모달 버튼 줄바꿈 수정.
  10. 과설계 제거 및 원본 `hcom` 네이티브 단순화: `warmUpStoppedWorkers` 삭제, `buildDelegateTools(workers)` 기반 오케스트레이터 워커 자동 인지 및 자율 위임(강제 없음), 워커 시작/실행 실패 시 `Promise.allSettled` 기반 오케스트레이터 직접 완수 폴백, PTY 키 주입 해킹(`clearBannerOverlay`/`probeInputEcho`/`clearJammedInput`/`isJammedTerminal`) 전면 제거, 유실 워커·만료 Codex 스레드 자동 폴백, `server.keepAliveTimeout` 65초 안정화 — `npm test` 65/65 전원 통과.

## 3. 핵심 규칙 및 주의사항
- `main`에 직접 커밋 금지. 반드시 작업 브랜치(`feat/...`, `fix/...`) 사용, 버전 확정 시 `V1.x.x` 브랜치 생성.
- 커밋 메시지는 한글로 작성하고 AI 공동 작성자 트레일러를 넣지 않음.
- `docs/handoff.md`, `docs/devlog.md`, `docs/design/architecture.md`와 백엔드 `handoff` 테이블/API는 맥락 보존을 위해 유지·최신화.
- 웹 UI는 XSS 방지를 위해 `innerHTML` 대신 `createElement`/`textContent`만 사용.
- Windows 환경 검증 시 `npm run typecheck`, `npm run build`, `npm test` 전원 통과 확인 후 `node scripts/dev-web.ts --no-build`로 확인(단, 설치형 `hcom_gui.exe`와 동시 실행 시 동일 `state.sqlite` 스레드 충돌 주의).
