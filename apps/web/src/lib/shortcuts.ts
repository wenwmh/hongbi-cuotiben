/** 当前事件是否来自文本编辑控件。 */
export function isTextEntryShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="spinbutton"]',
    ),
  );
}

/** 当前事件是否来自需要使用自身方向键/快捷键的选项控件。 */
export function isChoiceShortcutTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('select, [role="combobox"]'));
}

/** 当前事件是否来自文本编辑或具有键盘选项导航语义的控件。 */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  return isTextEntryShortcutTarget(target) || isChoiceShortcutTarget(target);
}

/** 全局阅卷快捷键是否应被当前模态或弹层上下文截断。 */
export function hasBlockingShortcutOverlay(root: Document = document): boolean {
  return Boolean(
    root.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
    ),
  );
}

/** 所有工作台全局快捷键共享的基础守卫。 */
export function shouldIgnoreGlobalShortcut(
  event: KeyboardEvent,
  options?: { allowTextEntry?: boolean },
): boolean {
  return (
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    isChoiceShortcutTarget(event.target) ||
    (!options?.allowTextEntry && isTextEntryShortcutTarget(event.target)) ||
    hasBlockingShortcutOverlay()
  );
}
