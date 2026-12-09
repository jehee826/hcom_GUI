(() => {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const pathInput = $('#installPath');
  const overlay = $('#cancelOverlay');
  const nextButton = $('#nextBtn');
  const pauseButton = $('#pauseBtn');
  const bridge = window.installerBridge;
  let installing = false;
  let screen = 'welcome';
  let percent = 0;
  let timer = null;
  let paused = false;
  let resumeAfterDialog = false;
  let previousFocus = null;
  let configReady = false;
  let operation = 'install';

  const announce = message => { $('#previewStatus').textContent = message; };
  const stopTimer = () => { clearInterval(timer); timer = null; };
  const setPaths = () => {
    $$('.chosen-path').forEach(node => { node.textContent = pathInput.value.trim(); });
  };

  function applyOperationCopy() {
    const updating = operation === 'update';
    const action = updating ? '업데이트' : '설치';
    const copy = {
      windowTitle: 'hcom_gui ' + action,
      optionsTab: action + ' 옵션',
      firstStep: action + ' 준비',
      lastStep: action + ' 및 시작',
      welcomeEyebrow: updating ? '작업 공간의 새로운 버전' : '프로젝트의 새로운 시작',
      welcomeTitle: updating ? '작업 공간을\n업데이트하세요.' : '새로운 작업 공간을\n준비하세요.',
      optionsTitle: action + ' 환경을\n확인해 주세요.',
      optionsLead: '앱을 ' + action + '할 위치와 시작 옵션을 선택하세요.',
      launchTitle: action + ' 후 hcom_gui 실행',
      launchNote: action + '가 끝나면 바로 작업을 시작합니다.',
      progressEyebrow: action + ' 진행 중',
      progressTitle: updating ? '작업 공간을\n업데이트하고 있습니다.' : '작업 공간을\n준비하고 있습니다.',
      progressLead: action + '가 완료될 때까지 잠시만 기다려 주세요.',
      doneTitle: updating ? '업데이트가 끝났습니다.' : '준비가 끝났습니다.',
      doneLead: updating ? '업데이트를 마쳤습니다.\n이어서 프로젝트 작업을 시작하세요.' : '프로젝트를 등록하고,\n첫 번째 대화를 시작해 보세요.',
      errorTitle: action + '를 마치지\n못했습니다.',
      closedTitle: action + ' 창을 닫았습니다.',
      cancelTitle: action + ' 화면을 닫을까요?',
      cancelNote: '나중에 다시 ' + action + '를 시작할 수 있습니다.',
    };
    $$('[data-copy]').forEach(node => { node.textContent = copy[node.dataset.copy]; });
    $$('[data-operation]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.operation === operation));
    });
    $('.installer-window').setAttribute('aria-label', 'hcom_gui ' + action + '창' + (bridge ? '' : ' 시안'));
    $('#closeBtn').setAttribute('aria-label', action + '창 닫기');
    $('.setup-steps').setAttribute('aria-label', action + ' 단계');
    $('.progress-track').setAttribute('aria-label', action + ' 진행률');
  }

  function renderProgress() {
    $('.installer-window').dataset.previewPaused = String(paused || !overlay.hidden);
    $('#progressPercent').textContent = percent + '%';
    $('#progressFill').style.width = percent + '%';
    $('.progress-track').setAttribute('aria-valuenow', String(percent));
    const phase = percent < 28 ? 0 : percent < 80 ? 1 : 2;
    $('#progressLabel').textContent = paused ? '일시 정지 중' : (operation === 'update' ? '업데이트 중…' : '설치 중…');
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
    const operationControl = $('.preview-operation');
    if (operationControl) operationControl.inert = false;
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
    const action = operation === 'update' ? '업데이트' : '설치';
    const captions = {
      welcome: [action + ' 준비', action + ' 준비가 되면 계속 진행하세요.'],
      options: [action + ' 시작', ''],
      progress: [action + ' 중…', action + ' 과정을 재현하는 중입니다.'],
      done: [$('#launchAfter').checked ? 'hcom_gui 시작' : '닫기', ''],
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
      if (!bridge) startTimer();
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
    if (bridge && installing) {
      announce('파일 적용이 끝날 때까지 기다려 주세요. 적용 중에는 창을 닫을 수 없습니다.');
      return;
    }
    if (screen === 'closed') return;
    if (screen === 'done') {
      if (bridge) { void finish(false); return; }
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
    const operationControl = $('.preview-operation');
    if (operationControl) operationControl.inert = true;
    $('#keepBtn').focus();
  }

  function keepGoing() {
    dismissDialog();
    if (resumeAfterDialog && screen === 'progress') startTimer();
  }

  async function finish(launch) {
    nextButton.disabled = true;
    try { await bridge.finish(launch); }
    catch (error) { announce(error.message); nextButton.disabled = false; }
  }

  async function install() {
    if (!validatePath() || installing) return;
    installing = true;
    $('#closeBtn').disabled = true;
    showScreen('progress');
    try {
      await bridge.install({ installPath: pathInput.value.trim(), desktopShortcut: $('#desktopShortcut').checked });
      showScreen('done');
    } catch (error) {
      showScreen('error');
      $('#error .lead').textContent = '문제를 확인한 뒤 다시 시도해 주세요.';
      $('#error .error-detail strong').textContent = '설치를 완료하지 못했습니다.';
      $('#error .error-detail p').textContent = error.message;
      announce(error.message);
    } finally {
      installing = false;
      $('#closeBtn').disabled = false;
      $('.progress-track').classList.remove('is-indeterminate');
    }
  }
  if (bridge) {
    document.documentElement.dataset.installer = 'true';
    bridge.onClose(requestClose);
    bridge.onProgress(value => {
      percent = value.percent;
      renderProgress();
      $('#progressLabel').textContent = value.message;
      $('#progressPercent').textContent = value.phase === 'install' ? '잠시만 기다려 주세요' : percent + '%';
      $('.progress-track').classList.toggle('is-indeterminate', value.phase === 'install');
      if (value.phase === 'install') $('.progress-track').removeAttribute('aria-valuenow');
    });
  }

  $$('[data-screen]').forEach(button => {
    button.addEventListener('click', () => showScreen(button.dataset.screen));
  });
  $$('[data-operation]').forEach(button => {
    button.addEventListener('click', () => {
      if (operation === button.dataset.operation) return;
      operation = button.dataset.operation;
      applyOperationCopy();
      showScreen('welcome');
    });
  });
  nextButton.addEventListener('click', () => {
    if (screen === 'welcome') showScreen('options');
    else if (screen === 'options' && validatePath()) { if (bridge) void install(); else showScreen('progress'); }
    else if (screen === 'error') {
      if (bridge) { void install(); return; }
      if (validatePath()) {
        $('#failToggle').checked = false;
        showScreen('progress');
      } else {
        showScreen('options');
        pathInput.focus();
      }
    } else if (screen === 'done') {
      const launch = $('#launchAfter').checked;
      if (bridge) { void finish(launch); return; }
      showScreen('closed');
      announce(launch
        ? '실행 버튼 동작을 확인했습니다. 미리보기이므로 실제 앱은 실행하지 않았습니다.'
        : (operation === 'update' ? '업데이트' : '설치') + ' 완료 후 닫기 동작을 확인했습니다. 실제 파일은 변경하지 않았습니다.');
    }
  });
  $('#backBtn').addEventListener('click', () => showScreen(screen === 'options' ? 'welcome' : 'options'));
  $('#errorPathBtn').addEventListener('click', () => {
    showScreen('options');
    pathInput.focus();
    pathInput.select();
  });
  $('#changePathBtn').addEventListener('click', async () => {
    if (bridge) {
      try {
        const folder = await bridge.chooseFolder();
        if (folder) { pathInput.value = folder; setPaths(); }
      } catch (error) { announce(error.message); }
      return;
    }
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
    if (bridge) { void finish(false); return; }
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

  applyOperationCopy();
  showScreen('welcome');
  const configPromise = bridge ? bridge.info() : fetch('/api/preview-config').then(response => {
      if (!response.ok) throw new Error('미리보기 설정을 불러오지 못했습니다.');
      return response.json();
    });
  configPromise
    .then(config => {
      pathInput.value = config.installPath;
      if (bridge) {
        operation = config.operation;
        applyOperationCopy();
        pathInput.readOnly = operation === 'update';
        $('#changePathBtn').disabled = operation === 'update';
        $('#errorPathBtn').hidden = operation === 'update';
        document.title = 'hcom_gui ' + (operation === 'update' ? '업데이트' : '설치');
        showScreen('welcome');
      }
      $$('.version-label').forEach(node => { node.textContent = 'v' + config.version; });
      $$('.data-path').forEach(node => { node.textContent = config.dataPath; });
      configReady = true;
      nextButton.disabled = screen === 'progress';
      setPaths();
    })
    .catch(error => announce(bridge ? error.message : '미리보기 설정을 불러오지 못했습니다. 페이지를 새로고침해 주세요.'));
})();
