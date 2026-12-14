/**
 * The editing commands a Mac text field runs for a key, after Playwright's `macEditingCommands`.
 *
 * On macOS, Chrome leaves editing shortcuts such as ⌘A, ⌘Z, or ⌥⌫ to the native text system, which a
 * headless browser does not have. A key event carrying these commands performs them instead.
 * Commands that insert text are left out: the key's own `text` does that. Copy, cut, and paste
 * are left out too, because viewers use the stream's `copy`, `cut`, and `paste` messages, which
 * reach the viewer's own clipboard.
 */
const COMMANDS: Readonly<Record<string, string | readonly string[]>> = {
    Backspace: "deleteBackward",
    Escape: "cancelOperation",
    ArrowUp: "moveUp",
    ArrowDown: "moveDown",
    ArrowLeft: "moveLeft",
    ArrowRight: "moveRight",
    F5: "complete",
    Delete: "deleteForward",
    Home: "scrollToBeginningOfDocument",
    End: "scrollToEndOfDocument",
    PageUp: "scrollPageUp",
    PageDown: "scrollPageDown",
    "Shift+Backspace": "deleteBackward",
    "Shift+Escape": "cancelOperation",
    "Shift+ArrowUp": "moveUpAndModifySelection",
    "Shift+ArrowDown": "moveDownAndModifySelection",
    "Shift+ArrowLeft": "moveLeftAndModifySelection",
    "Shift+ArrowRight": "moveRightAndModifySelection",
    "Shift+F5": "complete",
    "Shift+Delete": "deleteForward",
    "Shift+Home": "moveToBeginningOfDocumentAndModifySelection",
    "Shift+End": "moveToEndOfDocumentAndModifySelection",
    "Shift+PageUp": "pageUpAndModifySelection",
    "Shift+PageDown": "pageDownAndModifySelection",
    "Control+Tab": "selectNextKeyView",
    "Control+KeyA": "moveToBeginningOfParagraph",
    "Control+KeyB": "moveBackward",
    "Control+KeyD": "deleteForward",
    "Control+KeyE": "moveToEndOfParagraph",
    "Control+KeyF": "moveForward",
    "Control+KeyH": "deleteBackward",
    "Control+KeyK": "deleteToEndOfParagraph",
    "Control+KeyL": "centerSelectionInVisibleArea",
    "Control+KeyN": "moveDown",
    "Control+KeyP": "moveUp",
    "Control+KeyT": "transpose",
    "Control+KeyV": "pageDown",
    "Control+KeyY": "yank",
    "Control+Backspace": "deleteBackwardByDecomposingPreviousCharacter",
    "Control+ArrowUp": "scrollPageUp",
    "Control+ArrowDown": "scrollPageDown",
    "Control+ArrowLeft": "moveToLeftEndOfLine",
    "Control+ArrowRight": "moveToRightEndOfLine",
    "Shift+Control+KeyA": "moveToBeginningOfParagraphAndModifySelection",
    "Shift+Control+KeyB": "moveBackwardAndModifySelection",
    "Shift+Control+KeyE": "moveToEndOfParagraphAndModifySelection",
    "Shift+Control+KeyF": "moveForwardAndModifySelection",
    "Shift+Control+KeyN": "moveDownAndModifySelection",
    "Shift+Control+KeyP": "moveUpAndModifySelection",
    "Shift+Control+ArrowUp": "scrollPageUp",
    "Shift+Control+ArrowDown": "scrollPageDown",
    "Shift+Control+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
    "Shift+Control+ArrowRight": "moveToRightEndOfLineAndModifySelection",
    "Alt+Backspace": "deleteWordBackward",
    "Alt+Escape": "complete",
    "Alt+ArrowUp": ["moveBackward", "moveToBeginningOfParagraph"],
    "Alt+ArrowDown": ["moveForward", "moveToEndOfParagraph"],
    "Alt+ArrowLeft": "moveWordLeft",
    "Alt+ArrowRight": "moveWordRight",
    "Alt+Delete": "deleteWordForward",
    "Alt+PageUp": "pageUp",
    "Alt+PageDown": "pageDown",
    "Shift+Alt+Backspace": "deleteWordBackward",
    "Shift+Alt+Escape": "complete",
    "Shift+Alt+ArrowUp": "moveParagraphBackwardAndModifySelection",
    "Shift+Alt+ArrowDown": "moveParagraphForwardAndModifySelection",
    "Shift+Alt+ArrowLeft": "moveWordLeftAndModifySelection",
    "Shift+Alt+ArrowRight": "moveWordRightAndModifySelection",
    "Shift+Alt+Delete": "deleteWordForward",
    "Shift+Alt+PageUp": "pageUp",
    "Shift+Alt+PageDown": "pageDown",
    "Meta+ArrowUp": "moveToBeginningOfDocument",
    "Meta+ArrowDown": "moveToEndOfDocument",
    "Meta+ArrowLeft": "moveToLeftEndOfLine",
    "Meta+ArrowRight": "moveToRightEndOfLine",
    "Meta+Backspace": "deleteToBeginningOfLine",
    "Shift+Meta+ArrowUp": "moveToBeginningOfDocumentAndModifySelection",
    "Shift+Meta+ArrowDown": "moveToEndOfDocumentAndModifySelection",
    "Shift+Meta+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
    "Shift+Meta+ArrowRight": "moveToRightEndOfLineAndModifySelection",
    "Meta+KeyA": "selectAll",
    "Meta+KeyZ": "undo",
    "Shift+Meta+KeyZ": "redo",
};

/** Modifier bits as the DevTools protocol counts them. */
const ALT = 1;
const CONTROL = 2;
const META = 4;
const SHIFT = 8;

export function macEditingCommands(code: string, modifiers: number): string[] {
    const parts: string[] = [];
    if (modifiers & SHIFT) parts.push("Shift");
    if (modifiers & CONTROL) parts.push("Control");
    if (modifiers & ALT) parts.push("Alt");
    if (modifiers & META) parts.push("Meta");
    parts.push(code);
    const commands = COMMANDS[parts.join("+")];
    if (commands === undefined) return [];
    return typeof commands === "string" ? [commands] : [...commands];
}
