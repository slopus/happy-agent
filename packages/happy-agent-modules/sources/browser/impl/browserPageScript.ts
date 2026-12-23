/** The isolated world every frame gets. Pages cannot see it, its globals, or its listeners. */
export const BROWSER_WORLD = "happy";
/**
 * The binding the world reports through. It exists only in worlds named `BROWSER_WORLD`.
 *
 * Without `Runtime.enable`, Chrome adds a binding only to worlds that already exist, never to a
 * world a later document creates, so the daemon adds it again to each new document's world and
 * then calls `__happyStart`.
 */
export const BROWSER_BINDING = "__happyReport";

/**
 * Runs in the isolated world of every frame, before the page's own scripts.
 *
 * It never touches the page's JavaScript: it only listens to DOM events, which every world sees,
 * and reports through the binding. `Runtime.enable` is never needed, so the page has no way to
 * tell a debugger is attached.
 *
 * - `focus`: whether typing now goes into a field, and what kind, so a phone can raise its
 *   keyboard (and later, so a password can be filled only into a password field of the right
 *   origin). The frame holding the field reports it; a parent whose focus is an `<iframe>` says
 *   nothing.
 * - `select`: a `<select>` was clicked. Its popup is native UI a viewer cannot see, so the click
 *   is held back and the options are offered to the viewer; `__happyChoose` applies the answer.
 * - `page`: the top frame's favicon.
 * - `ready`: the world exists, so the daemon can evaluate in it.
 *
 * Until the binding arrives nothing can be reported, so the script holds nothing back: it does not
 * intercept a `<select>` it could not offer, and `__happyStart` reports the current state once it
 * can.
 *
 * `__happySelection` reads the selected text for a viewer's copy or cut.
 */
export const BROWSER_PAGE_SCRIPT = `(() => {
    const world = globalThis;
    if (world.__happyInstalled) return;
    world.__happyInstalled = true;
    const connected = () => typeof world.${BROWSER_BINDING} === "function";
    const send = (message) => {
        if (!connected()) return;
        try { world.${BROWSER_BINDING}(JSON.stringify(message)); } catch {}
    };
    const top = window === window.top;
    const textTypes = new Set(["text", "search", "email", "url", "tel", "password", "number",
        "date", "datetime-local", "month", "time", "week"]);
    const deepActive = () => {
        let element = document.activeElement;
        while (element && element.shadowRoot && element.shadowRoot.activeElement)
            element = element.shadowRoot.activeElement;
        return element;
    };
    const attribute = (element, name) => element.getAttribute(name);
    const describe = (element) => {
        if (element instanceof HTMLInputElement) {
            const type = (attribute(element, "type") || "text").toLowerCase();
            return {
                editable: textTypes.has(type) && !element.readOnly && !element.disabled,
                inputType: type,
                inputMode: attribute(element, "inputmode"),
                autocomplete: attribute(element, "autocomplete"),
            };
        }
        if (element instanceof HTMLTextAreaElement)
            return {
                editable: !element.readOnly && !element.disabled,
                inputType: "textarea",
                inputMode: attribute(element, "inputmode"),
                autocomplete: attribute(element, "autocomplete"),
            };
        if (element instanceof HTMLElement && element.isContentEditable)
            return {
                editable: true,
                inputType: "contenteditable",
                inputMode: attribute(element, "inputmode"),
                autocomplete: null,
            };
        return { editable: false, inputType: null, inputMode: null, autocomplete: null };
    };
    let reported = "";
    const reportFocus = () => {
        const active = deepActive();
        // Focus inside a frame is the frame's to report, with its own origin; this document only
        // sees the <iframe> element, and its report could arrive after the frame's.
        if (active instanceof HTMLIFrameElement || active instanceof HTMLFrameElement) return;
        const focus = { type: "focus", ...describe(active), origin: location.origin };
        const key = JSON.stringify(focus);
        if (key === reported) return;
        reported = key;
        send(focus);
    };
    document.addEventListener("focusin", reportFocus, true);
    document.addEventListener("focusout", () => setTimeout(reportFocus, 0), true);

    const selects = new Map();
    let nextSelect = 1;
    document.addEventListener("mousedown", (event) => {
        if (event.button !== 0 || !connected()) return;
        const target = event.composedPath()[0];
        const select = target instanceof HTMLSelectElement ? target
            : target instanceof Element ? target.closest("select") : null;
        if (!select || select.multiple || select.size > 1 || select.disabled) return;
        event.preventDefault();
        select.focus();
        const id = nextSelect++;
        selects.clear();
        selects.set(id, select);
        const options = [...select.options].map((option, index) => {
            const group = option.parentElement instanceof HTMLOptGroupElement
                ? option.parentElement : null;
            return {
                index,
                label: option.label || option.text,
                value: option.value,
                disabled: option.disabled || (group !== null && group.disabled),
                group: group === null ? null : group.label,
            };
        });
        send({ type: "select", selectId: id, options, selectedIndex: select.selectedIndex });
    }, true);
    world.__happyChoose = (id, index) => {
        const select = selects.get(id);
        selects.delete(id);
        if (!select || index === null || index === select.selectedIndex) return;
        if (index < 0 || index >= select.options.length) return;
        select.selectedIndex = index;
        select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
    };
    world.__happySelection = (cut) => {
        const element = deepActive();
        let text = "";
        if ((element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
            && typeof element.selectionStart === "number") {
            if (!(element instanceof HTMLInputElement && element.type === "password"))
                text = element.value.slice(element.selectionStart, element.selectionEnd);
        } else {
            text = String(document.getSelection() ?? "");
        }
        if (cut && text !== "") document.execCommand("delete");
        return text;
    };
    world.__happyViewport = () => JSON.stringify([innerWidth, innerHeight, outerWidth, outerHeight]);
    const reportPage = () => {
        const link = document.querySelector('link[rel~="icon"]');
        send({ type: "page", faviconUrl: link instanceof HTMLLinkElement ? link.href : null });
    };
    if (top && document.readyState === "loading")
        document.addEventListener("DOMContentLoaded", reportPage, { once: true });
    world.__happyStart = () => {
        send({ type: "ready", top });
        if (top && document.readyState !== "loading") reportPage();
        // Only the frame that has focus speaks for it, so an idle iframe cannot clear a field
        // the top page is typing into.
        reported = "";
        if (document.hasFocus()) reportFocus();
    };
    world.__happyStart();
})();`;
