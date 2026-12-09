(() => {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const pathInput = $('#installPath');
  const overlay = $('#cancelOverlay');
  const nextButton = $('#nextBtn');
  const pauseButton = $('#pauseBtn');
  let screen = 'welcome';
  let percent = 0;
  let timer = null;
  let paused = false;
  let resumeAfterDialog = false;
  let previousFocus = null;
  let configReady = false;

  const announce = message => { $('#previewStatus').textContent = message; };
  const stopTimer = () => { clearInterval(timer); timer = null; };
  const setPaths = () => {
    $$('.chosen-path').forEach(node => { node.textContent = pathInput.value.trim(); });
  };

  function renderProgress() {
    $('.installer-window').dataset.previewPaused = String(paused || !overlay.hidden);
    $('#progressPercent').textContent = percent + '%';
    $('#progressFill').style.width = percent + '%';
    $('.progress-track').setAttribute('aria-valuenow', String(percent));
    const phase = percent < 28 ? 0 : percent < 80 ? 1 : 2;
    $('#progressLabel').textContent = paused ? '일시 정지 중' : '설치 중…';
    $$('[data-task]').forEach((node, index) => {
      node.classList.toggle('active', index === phase);
      node.classList.toggle('passed', index < phase);
    });
    pauseButton.textContent = paused ? '계속 진행' : '일시 정지';
  }

  function startTimer() {
    stopTimer();
    timer = setInterval(() => {
      percent = Math.min(100, percent + 2);
      renderProgress();
      if ($('#failToggle').checked && percent >= 62) {
        showScreen('error');
      } else if (percent === 100) {
        showScreen('done');
      }
    }, 140);
  }

  function dismissDialog(restoreFocus = true) {
    overlay.hidden = true;
    $('.installer-window').dataset.previewPaused = String(paused);
    $('.window-layout').inert = false;
    $('.titlebar').inert = false;
    $('.preview-toolbar').inert = false;
    $('.preview-heading').inert = false;
    if (restoreFocus && previousFocus instanceof HTMLElement) previousFocus.focus();
  }

  function showScreen(name) {
    stopTimer();
    dismissDialog(false);
    screen = name;
    paused = false;
    $('.installer-window').dataset.currentScreen = name;
    $('.installer-window').dataset.previewPaused = 'false';
    announce('');
    $$('[data-view]').forEach(node => { node.hidden = node.dataset.view !== name; });
    $$('[data-screen]').forEach(node => {
      node.setAttribute('aria-pressed', String(node.dataset.screen === name));
    });
    const step = name === 'welcome' ? 0 : name === 'options' ? 1 : 2;
    $$('[data-step]').forEach((node, index) => {
      node.classList.toggle('active', index === step && name !== 'closed');
      node.classList.toggle('passed', index < step || name === 'done');
      if (index === step && name !== 'closed') node.setAttribute('aria-current', 'step');
      else node.removeAttribute('aria-current');
    });
    const captions = {
      welcome: ['설치 준비', '설치 준비가 되면 계속 진행하세요.'],
      options: ['설치 시작', '설치 위치와 시작 옵션을 확인해 주세요.'],
      progress: ['설치 중…', '설치 과정을 재현하는 중입니다.'],
      done: [$('#launchAfter').checked ? 'hcom_gui 시작' : '닫기', '프로젝트와 대화 데이터는 유지됩니다.'],
      error: ['다시 시도', '문제를 확인하고 다시 진행하세요.'],
      closed: ['', ''],
    };
    $('#nextBtn span').textContent = captions[name][0];
    $('#footerHint').textContent = captions[name][1];
    nextButton.disabled = name === 'progress' || !configReady;
    $('#backBtn').hidden = name !== 'options' && name !== 'error';
    $('#cancelBtn').hidden = name === 'done';
    $('.setup-footer').hidden = name === 'closed';
    pauseButton.disabled = name !== 'progress';
    pauseButton.textContent = '일시 정지';
    setPaths();
    if (name === 'progress') {
      percent = 0;
      renderProgress();
      startTimer();
    }
    // 화면 전환 뒤에도 키보드 사용자가 새 콘텐츠부터 읽을 수 있게 한다.
    const heading = $('[data-view="' + name + '"] h2');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }

  function validatePath() {
    const value = pathInput.value.trim();
    const valid = /^[a-zA-Z]:[\\/]/.test(value)
      && !/[<>:"|?*\x00-\x1f]/.test(value.slice(2));
    $('#pathError').hidden = valid;
    $('#pathError').textContent = valid ? '' : 'C:\\처럼 드라이브 문자로 시작하는 설치 위치를 입력해 주세요.';
    pathInput.setAttribute('aria-invalid', String(!valid));
    if (!valid) pathInput.focus();
    return valid;
  }

  function requestClose() {
    if (screen === 'closed') return;
    if (screen === 'done') {
      showScreen('closed');
      return;
    }
    previousFocus = document.activeElement;
    resumeAfterDialog = screen === 'progress' && !paused;
    stopTimer();
    overlay.hidden = false;
    $('.installer-window').dataset.previewPaused = 'true';
    $('.window-layout').inert = true;
    $('.titlebar').inert = true;
    $('.preview-toolbar').inert = true;
    $('.preview-heading').inert = true;
    $('#keepBtn').focus();
  }

  function keepGoing() {
    dismissDialog();
    if (resumeAfterDialog && screen === 'progress') startTimer();
  }

  $$('[data-screen]').forEach(button => {
    button.addEventListener('click', () => showScreen(button.dataset.screen));
  });
  nextButton.addEventListener('click', () => {
    if (screen === 'welcome') showScreen('options');
    else if (screen === 'options' && validatePath()) showScreen('progress');
    else if (screen === 'error') {
      if (validatePath()) {
        $('#failToggle').checked = false;
        showScreen('progress');
      } else {
        showScreen('options');
        pathInput.focus();
      }
    } else if (screen === 'done') {
      const launch = $('#launchAfter').checked;
      showScreen('closed');
      announce(launch
        ? '실행 버튼 동작을 확인했습니다. 미리보기이므로 실제 앱은 실행하지 않았습니다.'
        : '설치 완료 후 닫기 동작을 확인했습니다. 실제 설치는 하지 않았습니다.');
    }
  });
  $('#backBtn').addEventListener('click', () => showScreen(screen === 'options' ? 'welcome' : 'options'));
  $('#errorPathBtn').addEventListener('click', () => {
    showScreen('options');
    pathInput.focus();
    pathInput.select();
  });
  $('#changePathBtn').addEventListener('click', () => {
    pathInput.focus();
    pathInput.select();
    announce('미리보기에서는 설치 위치를 직접 입력해 주세요. 실제 폴더 선택창은 열지 않습니다.');
  });
  pathInput.addEventListener('input', () => {
    $('#pathError').hidden = true;
    pathInput.removeAttribute('aria-invalid');
    setPaths();
  });
  pauseButton.addEventListener('click', () => {
    if (screen !== 'progress') return;
    paused = !paused;
    if (paused) stopTimer();
    else startTimer();
    renderProgress();
  });
  $('#closeBtn').addEventListener('click', requestClose);
  $('#cancelBtn').addEventListener('click', requestClose);
  $('#keepBtn').addEventListener('click', keepGoing);
  $('#confirmCancelBtn').addEventListener('click', () => {
    showScreen('closed');
    announce('설치창 닫기 동작을 확인했습니다. 현재 실행 중인 앱에는 영향을 주지 않습니다.');
  });
  $('#restartBtn').addEventListener('click', () => showScreen('welcome'));
  $('#themeBtn').addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme !== 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    $('#themeBtn').setAttribute('aria-pressed', String(dark));
    $('#themeBtn').textContent = dark ? '라이트 테마 보기' : '다크 테마 보기';
  });
  document.addEventListener('keydown', event => {
    if (overlay.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      keepGoing();
    } else if (event.key === 'Tab') {
      const first = $('#keepBtn');
      const last = $('#confirmCancelBtn');
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  showScreen('welcome');
  fetch('/api/preview-config')
    .then(response => {
      if (!response.ok) throw new Error('미리보기 설정을 불러오지 못했습니다.');
      return response.json();
    })
    .then(config => {
      pathInput.value = config.installPath;
      $$('.version-label').forEach(node => { node.textContent = 'v' + config.version; });
      $$('.data-path').forEach(node => { node.textContent = config.dataPath; });
      configReady = true;
      nextButton.disabled = screen === 'progress';
      setPaths();
    })
    .catch(() => announce('미리보기 설정을 불러오지 못했습니다. 페이지를 새로고침해 주세요.'));
})();
