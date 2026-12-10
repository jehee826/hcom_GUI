import { t } from './i18n.js';

/** 전송할 원문과 커서 위치를 유지하면서 스킬 토큰만 인라인 칩으로 편집한다. */
export class ComposerInput extends HTMLElement {
  private lastStart = 0;
  private lastEnd = 0;
  static observedAttributes = ['disabled'];

  constructor() {
    super();
    this.addEventListener('beforeinput', event => {
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
        event.preventDefault();
        this.insertText('\n');
      }
    });
    this.addEventListener('paste', event => {
      if (event.clipboardData?.files.length) return;
      event.preventDefault();
      this.insertText(event.clipboardData?.getData('text/plain') ?? '');
    });
    for (const kind of ['copy', 'cut'] as const) {
      this.addEventListener(kind, event => {
        const start = this.selectionStart, end = this.selectionEnd;
        if (start === end) return;
        event.preventDefault();
        event.clipboardData?.setData('text/plain', this.value.slice(start, end));
        if (kind === 'cut') this.insertText('');
      });
    }
    this.addEventListener('keydown', event => {
      if (event.isComposing || this.selectionStart !== this.selectionEnd) return;
      if (event.key !== 'Backspace' && event.key !== 'Delete') return;
      for (const chip of this.querySelectorAll<HTMLElement>('[data-skill]')) {
        const start = this.offsetBefore(chip);
        const edge = event.key === 'Backspace' ? start + chip.dataset.skill!.length : start;
        if (this.selectionStart !== edge) continue;
        event.preventDefault();
        event.stopImmediatePropagation();
        chip.remove();
        this.setSelectionRange(start, start);
        this.dispatchEvent(new Event('input', { bubbles: true }));
        break;
      }
    });
  }

  connectedCallback(): void {
    this.attributeChangedCallback();
    this.setAttribute('role', 'textbox');
    this.setAttribute('aria-multiline', 'true');
  }

  attributeChangedCallback(): void {
    this.contentEditable = this.disabled ? 'false' : 'true';
    this.setAttribute('aria-disabled', String(this.disabled));
  }

  get disabled(): boolean { return this.hasAttribute('disabled'); }
  set disabled(value: boolean) { this.toggleAttribute('disabled', value); }
  get placeholder(): string { return this.getAttribute('placeholder') ?? ''; }
  set placeholder(value: string) { this.setAttribute('placeholder', value); }

  private text(node: Node): string {
    if (node instanceof HTMLElement && node.hasAttribute('data-composer-tail')) return '';
    if (node instanceof HTMLElement && node.dataset.skill) return node.dataset.skill;
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node.nodeName === 'BR') return '\n';
    return Array.from(node.childNodes, child => this.text(child)).join('');
  }

  get value(): string { return this.innerHTML === '<br>' ? '' : this.text(this); }
  set value(value: string) {
    this.textContent = value;
    this.ensureTrailingLine();
    this.lastStart = this.lastEnd = value.length;
    if (document.activeElement === this) this.setSelectionRange(value.length, value.length);
  }

  private ensureTrailingLine(): void {
    // 마지막 개행 뒤에도 브라우저가 커서를 놓을 수 있는 빈 줄을 유지한다.
    if (!this.value.endsWith('\n') || this.lastElementChild?.hasAttribute('data-composer-tail')) return;
    const tail = document.createElement('br');
    tail.setAttribute('data-composer-tail', '');
    this.appendChild(tail);
  }

  private offsetBefore(node: Node): number {
    const range = document.createRange();
    range.selectNodeContents(this);
    range.setEndBefore(node);
    return this.text(range.cloneContents()).length;
  }

  private selectionOffset(end: boolean): number {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return end ? this.lastEnd : this.lastStart;
    const selected = selection.getRangeAt(0);
    const node = end ? selected.endContainer : selected.startContainer;
    if (!this.contains(node)) return end ? this.lastEnd : this.lastStart;
    const range = document.createRange();
    range.selectNodeContents(this);
    range.setEnd(node, end ? selected.endOffset : selected.startOffset);
    const offset = this.text(range.cloneContents()).length;
    if (end) this.lastEnd = offset;
    else this.lastStart = offset;
    return offset;
  }

  get selectionStart(): number { return this.selectionOffset(false); }
  get selectionEnd(): number { return this.selectionOffset(true); }

  private pointAt(offset: number): [Node, number] {
    if (offset === this.value.length && this.lastChild instanceof HTMLElement && this.lastChild.hasAttribute('data-composer-tail')) {
      return [this, this.childNodes.length - 1];
    }
    let remaining = Math.max(0, offset);
    const visit = (parent: Node): [Node, number] | undefined => {
      for (const [index, node] of Array.from(parent.childNodes).entries()) {
        const length = this.text(node).length;
        if (remaining > length) { remaining -= length; continue; }
        if (node.nodeType === Node.TEXT_NODE) return [node, remaining];
        if (node instanceof HTMLElement && (node.dataset.skill || node.nodeName === 'BR')) {
          return [parent, index + (remaining > 0 ? 1 : 0)];
        }
        const point = visit(node);
        if (point) return point;
      }
      return undefined;
    };
    return visit(this) ?? [this, this.childNodes.length];
  }

  setSelectionRange(start: number, end: number): void {
    this.lastStart = start; this.lastEnd = end;
    const range = document.createRange();
    range.setStart(...this.pointAt(start));
    range.setEnd(...this.pointAt(end));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  insertText(value: string): void {
    const start = this.selectionStart, end = this.selectionEnd;
    const range = document.createRange();
    range.setStart(...this.pointAt(start)); range.setEnd(...this.pointAt(end));
    range.deleteContents();
    range.insertNode(document.createTextNode(value));
    this.ensureTrailingLine();
    this.setSelectionRange(start + value.length, start + value.length);
    this.dispatchEvent(new Event('input', { bubbles: true }));
  }

  hasSkillAt(start: number): boolean {
    return Array.from(this.querySelectorAll('[data-skill]')).some(chip => this.offsetBefore(chip) === start);
  }

  insertSkill(start: number, end: number, name: string): void {
    for (const chip of this.querySelectorAll<HTMLElement>('[data-skill]')) {
      if (this.offsetBefore(chip) === start && chip.dataset.skill === '/' + name) return;
    }
    const range = document.createRange();
    range.setStart(...this.pointAt(start)); range.setEnd(...this.pointAt(end));
    const chip = document.createElement('span');
    chip.className = 'composer-btw-chip composer-inline-skill';
    chip.dataset.skill = '/' + name;
    chip.contentEditable = 'false';
    chip.textContent = '/' + name;
    chip.title = t('스킬 {name} 제거', { name });
    chip.setAttribute('role', 'button');
    chip.setAttribute('aria-label', chip.title);
    const close = document.createElement('span');
    close.textContent = ' ×';
    close.setAttribute('aria-hidden', 'true');
    chip.appendChild(close);
    chip.addEventListener('mousedown', event => event.preventDefault());
    chip.addEventListener('click', () => {
      const offset = this.offsetBefore(chip);
      chip.remove(); this.focus(); this.setSelectionRange(offset, offset);
      this.dispatchEvent(new Event('input', { bubbles: true }));
    });
    range.deleteContents(); range.insertNode(chip);
  }
}

customElements.define('hcom-composer', ComposerInput);
