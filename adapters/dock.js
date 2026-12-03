/**
 * Side-panel behaviour for the in-page panels (notes, lectures drawer): while one is open the PAGE is made narrower, so nothing of it
 * hides underneath. Done in the page, not with chrome.sidePanel, because installed app windows (the LMS "app") have no side panel.
 * Classic script; defines window.__lhDock. `set(width)` docks beside a panel that wide (0 = restore the page exactly as it was).
 * - normal content: the <html> element gets that much narrower;
 * - position:fixed elements (headers, chat buttons) measure against the window, so each one that reaches under the panel is moved in;
 * - blocks sized to the window (100vw) are capped to the space left.
 * A window too narrow for both keeps the old overlay.
 */
(() => {
  const MIN_PAGE = 480; // narrower than this the page is unusable: let the panel lie on top
  let wanted = 0, applied = 0, timer = 0, observer = null, sheet = null, nudging = false;
  const touched = new Map(); // element -> [property, old value, old priority][]

  const put = (el, prop, value) => {
    const list = touched.get(el) || [];
    if (!list.some(([p]) => p === prop)) list.push([prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
    touched.set(el, list);
    el.style.setProperty(prop, value, 'important');
  };
  const restore = () => {
    for (const [el, list] of touched) {
      for (const [prop, value, priority] of list) value ? el.style.setProperty(prop, value, priority) : el.style.removeProperty(prop);
    }
    touched.clear();
    sheet?.remove();
  };

  /** Move or narrow whatever still reaches under the panel. Only elements not adjusted yet are measured again. */
  function fit() {
    if (!applied || !document.body) return;
    const view = document.documentElement.ownerDocument.defaultView.innerWidth, edge = view - applied;
    for (const el of document.body.querySelectorAll('*')) {
      if (touched.has(el) || el.id === 'lecture-notes-helper-root') continue;
      const box = el.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0 || box.right <= edge + 1 || box.left >= view) continue;
      const style = getComputedStyle(el);
      if (style.position === 'fixed') {
        if (box.width >= edge * 0.5 && box.left < edge) { // a bar or an overlay: give it the space that is left
          put(el, 'box-sizing', 'border-box');
          put(el, 'width', Math.max(0, edge - Math.max(0, box.left)) + 'px');
          put(el, 'min-width', '0');
          put(el, 'right', 'auto');
          put(el, 'left', Math.max(0, box.left) + 'px');
        } else { // a button or a side box: keep its size, move it clear of the panel
          const shift = box.right - edge + Math.max(0, view - box.right);
          put(el, 'left', Math.max(0, box.left - shift) + 'px');
          put(el, 'right', 'auto');
        }
      } else if (box.width >= view - 24) { // sized to the whole window
        put(el, 'box-sizing', 'border-box');
        put(el, 'max-width', '100%');
        put(el, 'min-width', '0');
      }
    }
  }

  const later = () => { if (!timer) timer = setTimeout(() => { timer = 0; fit(); }, 400); };
  // charts and virtual lists lay themselves out again only on a resize event
  const nudge = () => { nudging = true; window.dispatchEvent(new Event('resize')); nudging = false; };

  function apply() {
    const width = wanted && window.innerWidth - wanted >= MIN_PAGE ? Math.round(wanted) : 0;
    const was = applied;
    restore();
    observer?.disconnect();
    observer = null;
    applied = width;
    if (width) {
      sheet ||= document.createElement('style');
      sheet.textContent = `html{width:calc(100% - ${width}px)!important;min-width:0!important}body{max-width:100%!important;min-width:0!important}`;
      (document.head || document.documentElement).append(sheet);
      fit();
      observer = new MutationObserver(later); // single-page sites draw new headers and pop-ups at any time
      observer.observe(document.body, { childList: true, subtree: true });
    }
    if (width || was) { nudge(); later(); }
  }

  window.addEventListener('resize', () => { if (!nudging && wanted) apply(); });

  window.__lhDock = {
    set(width) {
      const next = Math.max(0, Number(width) || 0);
      if (next === wanted) return;
      wanted = next;
      apply();
    },
    get width() { return applied; }
  };
})();
