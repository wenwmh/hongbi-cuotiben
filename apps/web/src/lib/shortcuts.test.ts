import { describe, expect, it, afterEach } from 'vitest';
import {
  hasBlockingShortcutOverlay,
  isEditableShortcutTarget,
  shouldIgnoreGlobalShortcut,
} from './shortcuts';

function dispatchResult(
  target: Element,
  init: KeyboardEventInit = {},
  options?: { allowTextEntry?: boolean },
): boolean {
  let ignored = false;
  target.addEventListener('keydown', (event) => {
    ignored = shouldIgnoreGlobalShortcut(event as KeyboardEvent, options);
  });
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, ...init }));
  return ignored;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('统一工作台快捷键上下文守卫', () => {
  it('屏蔽原生输入、contenteditable 与 Radix combobox，包括嵌套子元素', () => {
    document.body.innerHTML = `
      <input id="text" />
      <div id="editor" contenteditable="true"><span id="nested"></span></div>
      <button id="select" role="combobox">选择</button>
      <button id="plain">普通按钮</button>
    `;
    expect(isEditableShortcutTarget(document.querySelector('#text'))).toBe(true);
    expect(isEditableShortcutTarget(document.querySelector('#nested'))).toBe(true);
    expect(isEditableShortcutTarget(document.querySelector('#select'))).toBe(true);
    expect(isEditableShortcutTarget(document.querySelector('#plain'))).toBe(false);
    expect(dispatchResult(document.querySelector('#text')!)).toBe(true);
    expect(dispatchResult(document.querySelector('#nested')!)).toBe(true);
    expect(dispatchResult(document.querySelector('#select')!)).toBe(true);
    expect(dispatchResult(document.querySelector('#plain')!)).toBe(false);
    expect(dispatchResult(document.querySelector('#text')!, { altKey: true }, { allowTextEntry: true })).toBe(false);
    expect(dispatchResult(document.querySelector('#select')!, { altKey: true }, { allowTextEntry: true })).toBe(true);
  });

  it('Dialog、AlertDialog、Menu、Listbox 任一存在时阻止后台改分快捷键', () => {
    const button = document.createElement('button');
    document.body.append(button);
    for (const role of ['dialog', 'alertdialog', 'menu', 'listbox']) {
      const overlay = document.createElement('div');
      overlay.setAttribute('role', role);
      document.body.append(overlay);
      expect(hasBlockingShortcutOverlay()).toBe(true);
      expect(dispatchResult(button)).toBe(true);
      overlay.remove();
      expect(hasBlockingShortcutOverlay()).toBe(false);
    }
  });

  it('尊重 IME、重复按键和已消费事件', () => {
    const button = document.createElement('button');
    document.body.append(button);
    expect(dispatchResult(button, { isComposing: true })).toBe(true);
    expect(dispatchResult(button, { repeat: true })).toBe(true);
    let ignored = false;
    button.addEventListener('keydown', (event) => event.preventDefault());
    button.addEventListener('keydown', (event) => {
      ignored = shouldIgnoreGlobalShortcut(event as KeyboardEvent);
    });
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }));
    expect(ignored).toBe(true);
  });
});
