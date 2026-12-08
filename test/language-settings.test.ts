import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

interface I18nModule {
  readonly LANGUAGE_STORAGE_KEY: string;
  getLanguage: () => 'ko' | 'en';
  setLanguage: (language: 'ko' | 'en') => void;
  t: (source: string, values?: Record<string, string | number>) => string;
  applyStaticTranslations: (root?: ParentNode) => void;
}

function compileI18nToTempDir(): string {
  const outDir = mkdtempSync(join(tmpdir(), 'hcom-gui-i18n-'));
  const webDir = resolve(process.cwd(), 'src/web');
  const files = ['language-catalog.ts', 'i18n.ts'];

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
  };

  for (const file of files) {
    const srcPath = join(webDir, file);
    const source = readFileSync(srcPath, 'utf8');
    const result = ts.transpileModule(source, { compilerOptions, fileName: srcPath });
    assert.equal(result.diagnostics?.length ?? 0, 0, `${file} 트랜스파일 진단 오류가 없어야 합니다.`);
    const outPath = join(outDir, file.replace(/\.ts$/, '.js'));
    mkdirSync(outDir, { recursive: true });
    writeFileSync(outPath, result.outputText, 'utf8');
  }

  return outDir;
}

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

class MockElement {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: MockElement[] = [];
  readonly listeners = new Map<string, Array<() => void>>();
  textContent = '';

  constructor(tagName: string, attrs: Record<string, string> = {}, textContent = '') {
    this.tagName = tagName;
    this.textContent = textContent;
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  appendChild(child: MockElement): MockElement {
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  trigger(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn();
    }
  }

  querySelectorAll(selector: string): MockElement[] {
    const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(selector);
    const attrName = attrMatch?.[1];
    const matched: MockElement[] = [];
    const walk = (node: MockElement): void => {
      for (const child of node.children) {
        if (attrName && child.attrs.has(attrName)) {
          matched.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return matched;
  }
}

test('i18n 모듈은 Node 환경 안전 로드, 언어 저장/재로딩, 예외 처리, 보간 및 정적 DOM 번역을 수행한다', async () => {
  const outDir = compileI18nToTempDir();
  const i18nUrl = pathToFileURL(join(outDir, 'i18n.js')).href;
  const origStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

  const restoreGlobals = () => {
    if (origStorage) Object.defineProperty(globalThis, 'localStorage', origStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (origDocument) Object.defineProperty(globalThis, 'document', origDocument);
    else delete (globalThis as Record<string, unknown>).document;
  };

  try {
    // 1. window/document/localStorage 없는 Node 환경에서도 안전하게 import 가능
    delete (globalThis as Record<string, unknown>).localStorage;
    delete (globalThis as Record<string, unknown>).document;
    const nodeMod = await import(`${i18nUrl}?case=node`) as I18nModule;
    assert.equal(nodeMod.LANGUAGE_STORAGE_KEY, 'hcom_gui_language');
    assert.equal(nodeMod.getLanguage(), 'ko');

    // 두 구현 경로에서 새로 추가한 키와 번역 사전이 어긋나지 않아야 한다.
    const { EN_DICTIONARY } = await import(pathToFileURL(join(outDir, 'language-catalog.js')).href) as {
      EN_DICTIONARY: Record<string, string>;
    };
    const appSource = ts.createSourceFile('app.ts', readFileSync('src/web/app.ts', 'utf8'), ts.ScriptTarget.Latest, true);
    const uiKeys = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't'
        && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        uiKeys.add(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(appSource);
    const html = readFileSync('src/web/index.html', 'utf8');
    for (const match of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]*)"/g)) {
      uiKeys.add(match[1]!.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    }
    for (const key of uiKeys) {
      assert.ok(Object.hasOwn(EN_DICTIONARY, key), `영어 번역 누락: ${key}`);
    }
    const placeholders = (text: string): string[] => [...new Set(text.match(/\{[a-zA-Z0-9_]+\}/g) ?? [])].sort();
    for (const [key, translation] of Object.entries(EN_DICTIONARY)) {
      assert.deepEqual(placeholders(translation), placeholders(key), `번역 보간 키 불일치: ${key}`);
    }

    // 2. 저장/재로딩 및 잘못된 값 fallback
    const storage = createMemoryStorage({ [nodeMod.LANGUAGE_STORAGE_KEY]: 'fr' });
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
    const mockDoc = {
      documentElement: { lang: 'ko' },
      querySelectorAll: () => [],
    };
    Object.defineProperty(globalThis, 'document', { value: mockDoc, configurable: true });

    const mod1 = await import(`${i18nUrl}?case=reload1`) as I18nModule;
    assert.equal(mod1.getLanguage(), 'ko');

    mod1.setLanguage('en');
    assert.equal(storage.getItem(mod1.LANGUAGE_STORAGE_KEY), 'en');
    assert.equal(mockDoc.documentElement.lang, 'en');

    // 새 모듈 인스턴스 재로딩 시 저장된 영어 설정 유지
    const mod2 = await import(`${i18nUrl}?case=reload2`) as I18nModule;
    assert.equal(mod2.getLanguage(), 'en');

    // 3. localStorage 접근 예외 시에도 메모리 상태로 정상 동작
    const brokenStorage: Storage = {
      get length() { return 0; },
      clear() { throw new Error('denied'); },
      getItem() { throw new Error('denied'); },
      key() { return null; },
      removeItem() { throw new Error('denied'); },
      setItem() { throw new Error('denied'); },
    };
    Object.defineProperty(globalThis, 'localStorage', { value: brokenStorage, configurable: true });
    const modErr = await import(`${i18nUrl}?case=err`) as I18nModule;
    assert.equal(modErr.getLanguage(), 'ko');
    modErr.setLanguage('en');
    assert.equal(modErr.getLanguage(), 'en');
    assert.equal(modErr.t('언어'), 'Language');

    // 4. ko <-> en 왕복, 신규 키, {value} 텍스트 보간 및 미등록 문구 보존
    Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
    const mod = await import(`${i18nUrl}?case=roundtrip`) as I18nModule;
    mod.setLanguage('en');
    assert.equal(mod.t('언어'), 'Language');
    assert.equal(mod.t('앱 언어'), 'App language');
    assert.equal(mod.t('한국어'), 'Korean');
    assert.equal(mod.t('영어'), 'English');
    assert.equal(
      mod.t('화면 언어를 변경합니다. AI 응답과 대화 내용은 변경하지 않습니다.'),
      'Changes the UI language. AI responses and conversation content are not modified.',
    );
    assert.equal(mod.t('등록되지 않은 문구 {count} ({keep})', { count: 3 }), '등록되지 않은 문구 3 ({keep})');
    assert.equal(mod.t('안녕 {name}', { name: '<b>test</b>' }), '안녕 <b>test</b>');

    mod.setLanguage('ko');
    assert.equal(mod.getLanguage(), 'ko');
    assert.equal(mod.t('언어'), '언어');
    assert.equal(mod.t('설정'), '설정');

    // 5. 정적 DOM 속성 번역 시 자식 노드와 이벤트 리스너를 파괴하지 않음
    const root = new MockElement('div');
    const heading = new MockElement('span', { 'data-i18n': '새 대화' }, '새 대화');
    const input = new MockElement('input', { 'data-i18n-placeholder': '프로젝트 이름·경로 검색...' });
    const img = new MockElement('img', { 'data-i18n-alt': '설정' });
    const settingsBtn = new MockElement('button', {
      'data-i18n-title': '설정 (Ctrl+,)',
      'data-i18n-aria-label': '설정',
    });
    const svgChild = new MockElement('svg');
    settingsBtn.appendChild(svgChild);
    let clicked = 0;
    settingsBtn.addEventListener('click', () => { clicked += 1; });

    root.appendChild(heading);
    root.appendChild(input);
    root.appendChild(img);
    root.appendChild(settingsBtn);

    mod.setLanguage('en');
    mod.applyStaticTranslations(root as unknown as ParentNode);

    assert.equal(mockDoc.documentElement.lang, 'en');
    assert.equal(heading.textContent, 'New chat');
    assert.equal(input.getAttribute('placeholder'), 'Search project name or path...');
    assert.equal(img.getAttribute('alt'), 'Settings');
    assert.equal(settingsBtn.getAttribute('title'), 'Settings (Ctrl+,)');
    assert.equal(settingsBtn.getAttribute('aria-label'), 'Settings');
    assert.equal(settingsBtn.children[0], svgChild);
    settingsBtn.trigger('click');
    assert.equal(clicked, 1);

    mod.setLanguage('ko');
    mod.applyStaticTranslations(root as unknown as ParentNode);
    assert.equal(mockDoc.documentElement.lang, 'ko');
    assert.equal(heading.textContent, '새 대화');
    assert.equal(settingsBtn.getAttribute('title'), '설정 (Ctrl+,)');
  } finally {
    restoreGlobals();
    rmSync(outDir, { recursive: true, force: true });
  }
});
