/**
 * Injected into the page the user wants questions from (chrome.scripting.executeScript { files }). CLASSIC SCRIPT, no imports.
 * Defines two globals in the extension's isolated world of that page:
 *   __v2sExtract(maxImages, maxBytes, rects|null) -> { title, url, text, images }   read the page, or only what lies inside viewport `rects`
 *   __v2sPick(maxImages, maxBytes)                -> Promise<{ regions } | null>     overlay: the user drags over the question area(s),
 *                                                    scrolls and adds more, then presses Done (null = cancelled)
 * - Walks the DOM in reading order and keeps block structure (one question / option per line).
 * - Equations come back as LaTeX (KaTeX / MathJax / MathML), never as doubled glyph soup.
 * - Pictures (diagrams, equation images, canvases, inline SVG) are marked in the text as [Captured image N: alt] and returned as data URLs.
 * - It never records which option is ticked or what the student typed: the AI must solve every question itself.
 * When the user selected an area, page-furniture guesses are off (they chose it); on a whole-page read they stay on.
 */
(() => {
  const state = globalThis.__v2sState ||= { tags: 0 };

  async function extract(maxImages, maxBytes, rects) {
    const picked = !!(rects && rects.length);
    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'HEAD',
      'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'BUTTON', 'VIDEO', 'AUDIO']);
    const BLOCK = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE',
      'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'LI', 'MAIN', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL', 'LABEL', 'LEGEND']);
    const images = [];
    const seen = new Set();
    const out = [];
    const push = s => { if (s) out.push(s); };
    const nl = () => { if (out.length && !/\n$/.test(out[out.length - 1])) out.push('\n'); };
    // Selection geometry (viewport coordinates, taken at the moment of the call).
    const hit = r => rects.some(q => r.left + r.width / 2 >= q.x && r.left + r.width / 2 <= q.x + q.w && r.top + r.height / 2 >= q.y && r.top + r.height / 2 <= q.y + q.h);
    const touches = r => rects.some(q => r.right >= q.x && r.left <= q.x + q.w && r.bottom >= q.y && r.top <= q.y + q.h);
    const visible = el => {
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
    };
    const tex = el => {
      const ann = el.querySelector('annotation[encoding="application/x-tex"]');
      if (ann) return ann.textContent.trim();
      const math = el.tagName === 'MATH' ? el : el.querySelector('math');
      if (math) return (math.getAttribute('alttext') || math.textContent || '').trim();
      return '';
    };
    const addImage = (info, alt, el) => {
      if (images.length >= maxImages) return;
      info.tag = ++state.tags;
      images.push(info);
      el?.setAttribute('data-v2s-img', String(info.tag)); // lets the extension find the element again to crop a screenshot
      push(`[Captured image ${images.length}${alt ? ': ' + alt.replace(/\s+/g, ' ').trim().slice(0, 160) : ''}]`);
    };
    const walk = node => {
      if (node.nodeType === 3) {
        const text = node.nodeValue.replace(/\s+/g, ' ');
        if (!text.trim()) { push(text); return; }
        if (picked) {
          const range = document.createRange();
          range.selectNodeContents(node);
          if (![...range.getClientRects()].some(hit)) return;
        }
        push(text);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node, tag = el.tagName;
      if (SKIP.has(tag) || !visible(el)) return;
      if (picked) {
        const b = el.getBoundingClientRect();
        if (b.width * b.height > 0 && !touches(b)) return; // wholly outside the selected area
      }
      if (el.classList.contains('katex') || el.classList.contains('katex-display')) {
        if (picked && !hit(el.getBoundingClientRect())) return;
        const t = tex(el);
        push(t ? (el.classList.contains('katex-display') ? '\n$$' + t + '$$\n' : '$' + t + '$') : el.textContent);
        return;
      }
      if (tag === 'MJX-CONTAINER' || el.classList.contains('MathJax') || el.classList.contains('MathJax_Display') || tag === 'MATH') {
        if (picked && !hit(el.getBoundingClientRect())) return;
        const sib = el.nextElementSibling;
        const script = sib && sib.tagName === 'SCRIPT' && /^math\/tex/.test(sib.type) ? sib.textContent : '';
        const t = script || tex(el) || el.getAttribute('aria-label') || el.querySelector('assistive-mml')?.textContent || el.textContent;
        push(t ? '$' + t.trim() + '$' : '');
        return;
      }
      if (el.classList.contains('MathJax_Preview') || el.classList.contains('MJX_Assistive_MathML')) return;
      if (tag === 'IMG') {
        const r = el.getBoundingClientRect();
        if (picked && !hit(r)) return;
        const w = el.naturalWidth || r.width, h = el.naturalHeight || r.height;
        if (r.width < 14 || r.height < 8 || (w < 24 && h < 24)) return;
        const key = el.currentSrc || el.src;
        if (!picked) {
          // Whole-page read: page furniture is never a question picture (logos, avatars, icons, banners, menus, headers, footers).
          const label = [el.className, el.id, el.alt, el.title, (key || '').split('?')[0]].join(' ');
          if (/(?:logo|brand|avatar|icon|favicon|sprite|spinner|badge|banner|emoji|profile|thumb|placeholder|loading|\bbg\b|background)/i.test(label)) return;
          if (el.closest('nav, header, footer, aside, [role=banner], [role=navigation], [role=complementary], [role=contentinfo], [class*=sidebar i], [class*=navbar i], [class*=menu i], [class*=header i], [class*=footer i]')) return;
          const mathLike = /latex|math|equation|formula|\btex\b|katex|mathjax|eq[_-]?\d/i.test(label) || /[\\^_{}=+]/.test(el.alt || '');
          if (!mathLike && (r.width < 90 || r.height < 50)) return;
        }
        if (key && !picked) { if (seen.has(key)) return; seen.add(key); } // the same picture repeated (a logo on every row)
        // Best source first: the pixels the browser already decoded (what "Copy image" uses). Fails only for cross-origin pictures.
        let dataUrl;
        if (el.complete && el.naturalWidth) {
          try {
            const c = document.createElement('canvas');
            c.width = el.naturalWidth; c.height = el.naturalHeight;
            c.getContext('2d').drawImage(el, 0, 0);
            dataUrl = c.toDataURL('image/png');
            if (dataUrl.length > maxBytes * 1.3) dataUrl = c.toDataURL('image/jpeg', 0.9);
          } catch { dataUrl = undefined; }
        }
        addImage({ src: key, dataUrl, w, h }, el.alt || el.title || '', el);
        return;
      }
      if (tag === 'CANVAS') {
        if (el.width < (picked ? 20 : 80) || el.height < (picked ? 20 : 50) || (!picked && el.closest('nav, header, footer, aside'))) return;
        if (picked && !hit(el.getBoundingClientRect())) return;
        try { addImage({ dataUrl: el.toDataURL('image/png'), w: el.width, h: el.height }, el.getAttribute('aria-label') || 'drawing', el); } catch { /* tainted */ }
        return;
      }
      if (tag === 'SVG' || tag === 'svg') {
        const r = el.getBoundingClientRect();
        if (r.width < (picked ? 20 : 80) || r.height < (picked ? 20 : 50) || (!picked && el.closest('nav, header, footer, aside, button, a'))) return;
        if (picked && !hit(r)) return;
        try {
          const clone = el.cloneNode(true);
          if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
          clone.setAttribute('width', Math.round(r.width));
          clone.setAttribute('height', Math.round(r.height));
          addImage({ svg: new XMLSerializer().serializeToString(clone), w: r.width, h: r.height }, el.getAttribute('aria-label') || 'figure', el);
        } catch { /* unreadable */ }
        return;
      }
      if (tag === 'BR') { nl(); return; }
      if (tag === 'TD' || tag === 'TH') push(' | ');
      const block = BLOCK.has(tag);
      if (block) nl();
      if (el.shadowRoot) for (const c of el.shadowRoot.childNodes) walk(c);
      for (const c of el.childNodes) walk(c);
      if (block) nl();
    };
    walk(document.body);
    const text = out.join('').replace(/[ \t ]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    // Picture bytes are fetched from inside the page: its cookies and referrer apply, so protected images load too.
    const toData = blob => new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
    for (const img of images) {
      if (img.dataUrl || img.svg || !img.src) continue;
      if (img.src.startsWith('data:')) { img.dataUrl = img.src; continue; }
      try {
        const res = await fetch(img.src, { credentials: 'include' });
        const blob = await res.blob();
        if (blob.size <= maxBytes) img.dataUrl = await toData(blob);
      } catch { /* the extension page retries, then crops a screenshot */ }
    }
    return { title: document.title, url: location.href, text, images };
  }

  /** The "select the question area" overlay. Resolves { regions } on Done, null on Cancel. */
  function pick(maxImages, maxBytes) {
    return new Promise(resolve => {
      document.getElementById('v2s-picker')?.remove();
      document.getElementById('v2s-marks')?.remove();
      const host = document.createElement('div');
      host.id = 'v2s-picker';
      host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>
        *{box-sizing:border-box;font-family:system-ui,Segoe UI,sans-serif}
        .bar{position:fixed;top:10px;left:50%;transform:translateX(-50%);pointer-events:auto;display:flex;flex-wrap:wrap;gap:6px;align-items:center;max-width:96vw;
          background:#111;color:#fff;border:2px solid #fff;padding:8px 10px;box-shadow:0 4px 18px rgba(0,0,0,.45);font-size:13px}
        .bar b{font-size:12px;letter-spacing:.06em;text-transform:uppercase}
        button{font:700 12px system-ui;padding:6px 10px;border:2px solid #fff;background:#fff;color:#111;cursor:pointer}
        button.go{background:#2e9e5b;color:#fff}button.on{background:#ffd54a}button:disabled{opacity:.4;cursor:default}
        .shield{position:fixed;inset:0;pointer-events:auto;cursor:crosshair;background:rgba(40,120,255,.07)}
        .live{position:fixed;border:2px dashed #2878ff;background:rgba(40,120,255,.15);pointer-events:none}
        [hidden]{display:none!important}
      </style>
      <div class="shield" hidden></div><div class="live" hidden></div>
      <div class="bar"><b>Vid2Study</b><span class="msg">Drag over the question, its options and any figure. Scroll and add more areas if needed.</span>
        <button class="sel on">Select area</button><button class="undo" disabled>Undo last</button><button class="page">Whole page</button>
        <button class="done go" disabled>Done</button><button class="cancel">Cancel</button></div>`;
      const q = s => root.querySelector(s);
      const shield = q('.shield'), live = q('.live'), msg = q('.msg'), done = q('.done'), undo = q('.undo'), sel = q('.sel');
      const marks = document.createElement('div');
      marks.id = 'v2s-marks';
      marks.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none';
      const regions = [];
      let busy = false;
      const setMode = on => { shield.hidden = !on; sel.classList.toggle('on', on); };
      const refresh = () => {
        const chars = regions.reduce((n, r) => n + r.text.length, 0), imgs = regions.reduce((n, r) => n + r.images.length, 0);
        done.disabled = !regions.length; undo.disabled = !regions.length;
        msg.textContent = regions.length ? regions.length + ' area' + (regions.length === 1 ? '' : 's') + ' · ' + chars + ' characters · ' + imgs + ' image' + (imgs === 1 ? '' : 's') + '. Select more or press Done.'
          : 'Drag over the question, its options and any figure. Scroll and add more areas if needed.';
      };
      const addRegion = async (rect, box) => {
        busy = true; msg.textContent = 'Reading the selected area…';
        try {
          const r = await extract(maxImages, maxBytes, rect ? [rect] : null);
          if (!r.text && !r.images.length) { msg.textContent = 'Nothing readable in that area. Try again.'; box?.remove(); return; }
          r.mark = box; regions.push(r);
          refresh();
        } catch (error) { msg.textContent = 'Could not read that area: ' + (error.message || error); box?.remove(); } finally { busy = false; }
      };
      const finish = value => {
        document.removeEventListener('keydown', onKey, true);
        host.remove(); marks.remove();
        resolve(value);
      };
      const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); shield.hidden ? finish(null) : setMode(false); } };
      document.addEventListener('keydown', onKey, true);
      let start = null;
      shield.addEventListener('mousedown', e => { if (busy) return; start = { x: e.clientX, y: e.clientY }; live.hidden = false; e.preventDefault(); });
      shield.addEventListener('mousemove', e => {
        if (!start) return;
        const x = Math.min(start.x, e.clientX), y = Math.min(start.y, e.clientY);
        Object.assign(live.style, { left: x + 'px', top: y + 'px', width: Math.abs(e.clientX - start.x) + 'px', height: Math.abs(e.clientY - start.y) + 'px' });
      });
      shield.addEventListener('mouseup', async e => {
        if (!start) return;
        const rect = { x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), w: Math.abs(e.clientX - start.x), h: Math.abs(e.clientY - start.y) };
        start = null; live.hidden = true; setMode(false);
        if (rect.w < 12 || rect.h < 12) return;
        const box = document.createElement('div');
        box.style.cssText = `position:absolute;left:${rect.x + scrollX}px;top:${rect.y + scrollY}px;width:${rect.w}px;height:${rect.h}px;border:3px solid #2e9e5b;background:rgba(46,158,91,.12)`;
        marks.append(box);
        await addRegion(rect, box);
      });
      sel.addEventListener('click', () => setMode(shield.hidden));
      undo.addEventListener('click', () => { const r = regions.pop(); r?.mark?.remove(); refresh(); });
      q('.page').addEventListener('click', async () => { if (!busy) await addRegion(null, null); });
      done.addEventListener('click', () => finish({ regions: regions.map(({ mark, ...r }) => r) }));
      q('.cancel').addEventListener('click', () => finish(null));
      document.documentElement.append(marks, host);
      setMode(true);
    });
  }

  globalThis.__v2sExtract = extract;
  globalThis.__v2sPick = pick;
})();
