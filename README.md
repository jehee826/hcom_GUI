<div align="center">
  <img src="build/icon.png" alt="" width="88">

  <h1>hcom_gui</h1>

  <p><strong>Codex와 Antigravity를 한곳에서 쓰는 Windows 작업 공간</strong></p>

  <p><a href="https://github.com/jehee826/hcom_GUI/releases/latest"><strong>↓ Windows x64 설치 파일 받기</strong></a></p>
</div>

---

hcom_gui는 Windows에서 Codex와 Google Antigravity를 한 화면에서 실행하고, 프로젝트별로 대화·워커·작업 진행 상황을 격리 관리하는 데스크톱 앱입니다.

## 주요 기능

| 기능 | 설명 |
| --- | --- |
| **프로젝트별 작업 공간** | Git 저장소나 일반 폴더를 등록·이름 변경·섹션 정리·작업 폴더 재할당할 수 있습니다. |
| **오케스트레이터 & 워커** | 오케스트레이터와 워커 각각에 Codex 또는 Antigravity를 선택하고 모델·추론 강도·권한을 제어합니다. |
| **실시간 CLI 진행 & 변경 파일 Diff** | CLI 추론·명령 로그와 변경 파일(`+`/`-`) Diff를 바로 확인하고, 워커 상태 LED(`켜짐`/`작업중`/`꺼짐`)로 진행을 파악합니다. |
| **세션 유지 및 초기화** | 프로젝트별 세션을 자동 이어쓰기하며, 필요 시 새 대화로 초기화하거나 프로젝트를 정리할 수 있습니다. |

## 시작하기

**준비할 것** · Windows x64 PC, [Codex CLI](https://learn.chatgpt.com/docs/codex/cli), [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli), [hcom](https://github.com/aannoo/hcom). 각 CLI를 설치하고 로그인한 뒤 `codex --version`, `agy --version`, `hcom --version`이 실행되면 준비가 끝납니다.

1. [최신 릴리즈](https://github.com/jehee826/hcom_GUI/releases/latest)에서 `hcom_gui-<버전>-x64-setup.exe`를 내려받아 설치합니다.
2. 왼쪽의 **새 프로젝트 등록**에서 작업 폴더를 선택하고 바로 메시지를 보냅니다.
3. 입력창 하단에서 **오케스트레이터** 또는 **개별 워커**를 선택해 지시할 수 있습니다.
4. 우측 **워커** 패널에서 워커를 추가하거나 모델·권한·로그를 확인합니다.

> 첫 사용 전에 각 AI의 작업 권한을 확인하세요. 쓰기가 허용된 세션은 PC의 파일을 수정할 수 있습니다.

---

<details>
<summary><strong>개발자용 · 빌드 및 릴리즈</strong></summary>

### 로컬 개발

[아키텍처 상세](docs/design/architecture.md) · [인계 문서(Handoff)](docs/handoff.md) · [개발 로그(Devlog)](docs/devlog.md)

Node.js 24가 설치된 Windows 환경에서 실행합니다.

```cmd
npm ci
npm run typecheck
npm test
npm run dev:web
```

설치 파일은 Windows에서 `npm run dist`로 빌드합니다. 결과는 `release/` 아래에 생성됩니다.

### 릴리즈 방식

- `develop`은 기본 통합 브랜치이며, 개발은 `feat/...`, `fix/...` 브랜치에서 진행합니다.
- 버전 확정 시 `V1.0.0`, `V1.1.0`, `V1.2.0` 형식의 버전 브랜치를 만들고 릴리즈 후에도 보존합니다.
- `V*` 버전 브랜치가 원격에 최초 생성되면 [GitHub Actions](.github/workflows/release.yml)가 테스트·Windows 빌드를 실행하고 설치 파일과 체크섬을 게시합니다.

</details>

---

## 라이선스 및 오픈소스 고지

- **hcom_gui 라이선스**: [MIT License](LICENSE)
- **기반 프로젝트 고지**: `hcom_gui`는 오픈소스 CLI [aannoo/hcom](https://github.com/aannoo/hcom) (MIT License)을 연동해 동작하는 **독립(비공식) GUI 프로젝트**입니다. `hcom` 소스나 바이너리를 포함하지 않으며, 사용자가 설치한 `hcom` CLI를 호출합니다.
- **서드파티 오픈소스 고지**: 번들된 Electron·Express 및 연동 프로젝트의 상세 라이선스 문구는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에서 확인할 수 있습니다.
