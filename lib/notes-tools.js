/**
 * "Fix formatting" and "Generate practice paper": the two tools that change a saved lecture's notes outside the editor. Shared by the
 * finished-notes page (results.html) and the library page (library-open.html), so there is one copy of the logic and of the two dialogs.
 * Both work on the lecture the notes view has open (`view.key`) and re-draw it through `view.update(next)`.
 */
import { getResult, putResult, getFrame } from './db.js';
import { loadSettings, slotRef } from './settings.js';
import { lectureLockName, PROCESSING_LOCK } from './common.js';
import { renderMath } from './notes-view.js';
import { buildStandaloneHtml } from './standalone-html.js';
import { renderMarkdown } from './md.js';
import { logMarkdown } from './process-log.js';
import { jpegBase64 } from './clip-capture.js';

const DIALOGS = `
<dialog id="paperDialog" aria-labelledby="paperTitle">
  <h2 id="paperTitle">Generate practice paper</h2>
  <form id="paperForm">
    <label for="useAssignments">Add assignment or sample questions?</label>
    <select id="useAssignments"><option value="no">No</option><option value="yes">Yes</option></select>
    <div id="assignmentInputs" hidden>
      <label for="assignmentText">Paste assignment or sample questions</label>
      <textarea id="assignmentText" placeholder="Any format works: paste it exactly as you copied it (scores, options, 'Your Answer' labels and all). The AI cleans it up and solves every question itself."></textarea>
      <div id="captureBox">
        <label for="captureTab">Fetch questions from an open page (quiz, test, assignment)</label>
        <div class="capture-row">
          <select id="captureTab"></select>
          <button type="button" id="captureRefresh" title="Reload the tab list">Refresh</button>
          <button type="button" id="captureGo" title="Switch to the page and drag over the question, its options and any figure">Select area on page</button>
          <button type="button" id="captureWhole" title="Read the whole page">Whole page</button>
        </div>
        <p id="captureStatus" role="status" aria-live="polite"></p>
      </div>
      <label for="assignmentFiles">Upload question screenshots</label>
      <input id="assignmentFiles" type="file" accept="image/*" multiple>
      <p id="captureFiles" hidden></p>
      <div id="captureThumbs"></div>
      <p>OCR runs locally. Images are sent for questions that need visual interpretation or OCR verification.</p>
    </div>
    <div id="paperProgress" hidden>
      <progress id="paperBar" max="100" value="0" aria-label="Practice paper progress"></progress>
      <span id="paperPercent">0%</span>
    </div>
    <div id="paperStatus" role="status" aria-live="polite"></div>
    <button type="submit" id="paperSubmit">Generate</button>
    <button type="button" id="paperCancel">Not now</button>
  </form>
</dialog>
<style>
  /* here (not only in notes.css) so the dialog lays out the same on the notes page and in the library, in narrow windows too */
  #paperDialog { width: min(640px, calc(100% - 16px)); overflow-x: hidden; }
  #paperDialog, #paperDialog * { box-sizing: border-box; }
  #paperDialog select, #paperDialog textarea, #paperDialog input[type=file] { width: 100%; max-width: 100%; }
  #paperDialog .capture-row { display: flex; flex-wrap: wrap; gap: 6px; }
  #paperDialog .capture-row select { flex: 1 1 100%; min-width: 0; }
  #paperDialog .capture-row button { flex: 1 1 auto; margin: 0; }
  #paperDialog #captureThumbs { display: flex; flex-wrap: wrap; gap: 8px; margin: 6px 0; }
  #paperDialog #captureThumbs .thumb { position: relative; }
  #paperDialog #captureThumbs a { display: flex; flex-direction: column; width: 96px; overflow: hidden; font-size: 10px; text-decoration: none; color: inherit; }
  #paperDialog #captureThumbs img { width: 96px; height: 72px; object-fit: contain; margin: 0; background: #fff; border: 2px solid #000; }
  #paperDialog #captureThumbs span { text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #paperDialog #captureThumbs .remove { position: absolute; top: -6px; right: -6px; width: 22px; height: 22px; margin: 0; padding: 0; line-height: 1; font-size: 14px; border: 2px solid #000; border-radius: 50%; background: #fff; color: #000; cursor: pointer; }
  #paperDialog #captureThumbs .remove:hover { background: #e00000; color: #fff; }
</style>
<dialog id="logDialog" aria-labelledby="logTitle" style="width:min(820px,calc(100% - 24px));max-height:85vh">
  <h2 id="logTitle">Processing log</h2>
  <p style="margin:0 0 8px">Not part of the notes. It lists the slides that went into the notes as text read by OCR (no picture), repeated slides that were merged, and frames that were dropped, so you can check nothing was lost.</p>
  <div id="logBody" style="overflow:auto;max-height:60vh;font-size:13px"></div>
  <div style="display:flex;gap:8px;justify-content:space-between;margin-top:10px">
    <button id="logDelete" type="button">Delete log</button>
    <form method="dialog"><button>Close</button></form>
  </div>
</dialog>
<dialog id="finishDialog" aria-labelledby="finishTitle" style="width:min(620px,calc(100% - 24px))">
  <h2 id="finishTitle">Finish with AI</h2>
  <p>Done by the Checking AI (then your Cheap AI models) from what is saved with these notes: one call for the pictures, one for the transcript. Demonstration clips are built from the saved pictures. Undo is available under “Edit notes”.</p>
  <ul id="finishList"></ul>
  <p id="finishStatus" role="status" aria-live="polite" style="white-space:pre-line"></p>
  <button type="button" id="finishGo">Start</button>
  <button type="button" id="finishCancel">Close</button>
</dialog>
<dialog id="repairDialog" aria-labelledby="repairTitle">
  <h2 id="repairTitle">Use Cheap AI to check formatting?</h2>
  <p id="repairDetails"></p>
  <form method="dialog"><button value="no" autofocus>No</button><button value="yes">Yes</button></form>
</dialog>`;

/**
 * @param {{ view: object, repair: HTMLElement, practice: HTMLElement, toast: (m: string) => void, host?: HTMLElement }} options
 * @returns {{ openPractice: () => void, abort: () => void, refreshPractice: () => Promise<void> }}
 */
export function mountNotesTools({ view, repair, practice, toast, log = null, finish = null, host = document.body }) {
  if (!document.getElementById('paperDialog')) host.insertAdjacentHTML('beforeend', DIALOGS);
  const $ = id => document.getElementById(id);
  let paperJob = null, repairJob = null, finishJob = null;

  // ---- Finish with AI: whatever the run could not finish, done from what is saved with the notes ----
  const listPending = async () => {
    const { diagnose } = await import('./note-repair.js');
    const items = view.result ? diagnose(view.result, await loadSettings()) : [];
    $('finishList').replaceChildren(...items.map(item => Object.assign(document.createElement('li'), { textContent: item.text })));
    $('finishGo').disabled = !items.length;
    if (!items.length) $('finishList').replaceChildren(Object.assign(document.createElement('li'), { textContent: 'Nothing is left to do.' }));
  };
  if (finish) {
    finish.addEventListener('click', () => {
      if (!view.key) return;
      if (!finishJob) $('finishStatus').textContent = '';
      $('finishDialog').showModal();
      if (!finishJob) listPending().catch(error => { $('finishStatus').textContent = error.message; });
    });
    // closing the window while it works cancels the run: nothing half done is saved
    $('finishCancel').onclick = () => { finishJob?.abort(); $('finishDialog').close(); };
    $('finishDialog').addEventListener('cancel', () => finishJob?.abort());
    $('finishGo').onclick = async () => {
      const key = view.key;
      const job = finishJob = new AbortController();
      const say = text => { $('finishStatus').textContent = text; };
      $('finishGo').disabled = true;
      $('finishCancel').textContent = 'Cancel';
      try {
        const { finishNotes } = await import('./note-repair.js');
        const out = await finishNotes({
          result: view.result, settings: await loadSettings(), signal: job.signal, onProgress: say,
          loadImage: async name => { const blob = await getFrame(key + '/' + name); return blob ? { mime: 'image/jpeg', b64: await jpegBase64(blob, 960) } : null; }
        });
        job.signal.throwIfAborted();
        if (view.key !== key) throw new Error('Another lecture was opened, so nothing was saved.');
        await view.store.commit(() => out.patch, out.pictures);
        say([...out.done, ...out.left.map(text => 'Still open — ' + text)].join('\n') || 'Nothing needed changing.');
        toast(out.left.length ? 'Finished, with some items still open' : 'Notes finished');
        await listPending();
      } catch (error) {
        say(error.name === 'AbortError' ? 'Cancelled. Nothing was changed.' : error.message || String(error));
        $('finishGo').disabled = false;
      } finally {
        if (finishJob === job) finishJob = null;
        $('finishCancel').textContent = 'Close';
      }
    };
  }
  let captured = []; // pictures fetched from a page or uploaded: all shown as thumbnails, each one removable
  const openPractice = () => { $('paperStatus').textContent = ''; $('paperDialog').showModal(); showCount(); };

  // ---- the processing log: a separate note, shown in its own window, deletable without touching the notes ----
  if (log) log.addEventListener('click', () => {
    if (!view.key) return;
    const text = view.result?.processLog;
    $('logBody').innerHTML = text ? renderMarkdown(logMarkdown(text)) : '<p>There is no processing log for these notes: it was deleted, or they were saved without one.</p>';
    $('logDelete').hidden = !text;
    $('logDialog').showModal();
  });
  if (log) $('logDelete').onclick = async () => {
    const saved = await getResult(view.key);
    if (!saved) return;
    delete saved.processLog;
    await putResult(saved);
    view.update(saved);
    $('logDialog').close();
    toast('Processing log deleted');
  };

  // ---- Fetch from an open page ----
  const refreshTabs = async () => {
    const select = $('captureTab');
    const { listCaptureTabs } = await import('./page-capture.js');
    const tabs = await listCaptureTabs().catch(() => []);
    select.replaceChildren(...(tabs.length ? tabs : [{ id: '', title: 'No other web page is open' }]).map(t => {
      const option = document.createElement('option');
      option.value = t.id;
      option.textContent = (t.title || t.url).slice(0, 90);
      return option;
    }));
    $('captureGo').disabled = $('captureWhole').disabled = !tabs.length;
  };
  let thumbUrls = [];
  const showCaptured = () => {
    // Thumbnails of everything fetched: click one to open it full size in a new tab and cross-check what the AI will see.
    thumbUrls.forEach(URL.revokeObjectURL);
    thumbUrls = captured.map(file => URL.createObjectURL(file));
    $('captureThumbs').replaceChildren(...captured.map((file, i) => {
      const box = document.createElement('div');
      box.className = 'thumb';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'remove';
      remove.textContent = '×';
      remove.title = 'Remove ' + file.name;
      remove.setAttribute('aria-label', 'Remove ' + file.name);
      remove.addEventListener('click', () => removePicture(file));
      const link = document.createElement('a');
      link.href = thumbUrls[i];
      link.target = '_blank';
      link.rel = 'noopener';
      link.title = 'Open ' + file.name + ' full size';
      const img = document.createElement('img');
      img.src = thumbUrls[i];
      img.alt = file.name;
      const caption = document.createElement('span');
      caption.textContent = file.name.replace(/\.\w+$/, '');
      link.append(img, caption);
      box.append(link, remove);
      return box;
    }));
    showCount();
  };
  /** How many of these pictures the chosen practice model can really receive. */
  const showCount = async () => {
    const note = $('captureFiles');
    note.hidden = !captured.length;
    if (!captured.length) { note.textContent = ''; return; }
    let cap = 8, model = 'the practice model';
    try {
      const { assignmentImageCap } = await import('./practice-paper.js');
      const settings = await loadSettings();
      const ref = slotRef(settings, 'practice');
      cap = assignmentImageCap(settings, ref.provider);
      model = ref.model;
    } catch { /* no model chosen yet: the API limit is the safe statement */ }
    const n = captured.length;
    const text = n + ' image' + (n === 1 ? '' : 's') + ' ready. ' + (n <= cap
      ? 'Every one that has to be seen is attached for ' + model + (cap === Infinity ? ' (no picture limit)' : '') + '; plain-text ones go as text. '
      : 'At most ' + cap + ' can be attached as pictures for ' + model + ', so at least ' + (n - cap) + ' will go as OCR text only. Remove the ones you do not need. ');
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = 'Clear all';
    clear.addEventListener('click', async () => { for (const file of [...captured]) await removePicture(file); });
    note.replaceChildren(text, clear);
  };
  const removePicture = async file => {
    const { captureNumber, dropMarker } = await import('./image-dedupe.js');
    captured = captured.filter(other => other !== file);
    const area = $('assignmentText');
    area.value = dropMarker(area.value, captureNumber(file));
    showCaptured();
  };
  // uploaded screenshots join the same list, so each can be checked and removed like a fetched one
  $('assignmentFiles').addEventListener('change', () => {
    captured = captured.concat([...$('assignmentFiles').files]);
    $('assignmentFiles').value = '';
    showCaptured();
  });
  $('captureRefresh').addEventListener('click', refreshTabs);
  let captureCounter = 0; // numbers every captured picture across fetches, so "[Captured image N]" markers never collide
  const fetchFromPage = async pick => {
    const id = Number($('captureTab').value);
    const state = $('captureStatus');
    if (!id) return;
    $('captureGo').disabled = $('captureWhole').disabled = true;
    state.textContent = pick ? 'Switch to the page: drag over the question area, then press Done there…' : 'Reading the page…';
    try {
      const { captureFromTab, distillCapture } = await import('./page-capture.js');
      let got = await captureFromTab(id, { pick });
      if (!got) { state.textContent = 'Selection cancelled.'; return; }
      // Give this fetch's pictures numbers that continue after the earlier fetches.
      const shift = captureCounter;
      captureCounter += got.files.length;
      got = {
        ...got,
        text: got.text.replace(/\[Captured image (\d+)/g, (_, n) => '[Captured image ' + (Number(n) + shift)),
        files: got.files.map(file => new File([file], file.name.replace(/Captured image (\d+)/, (_, n) => 'Captured image ' + (Number(n) + shift)), { type: file.type }))
      };
      const found = got.files.length;
      const { filterCaptures, captureNumber, dropMarker } = await import('./image-dedupe.js');
      state.textContent = 'Skipping blank and repeated pictures…';
      const { keep, skipped } = await filterCaptures(got.files, captured);
      for (const { file, twin } of skipped) {
        got.text = dropMarker(got.text, captureNumber(file), twin ? '[Same picture as ' + twin.name.replace(/\.\w+$/, '') + ']' : '');
      }
      got = { ...got, files: keep };
      const distilled = await distillCapture(got, message => { state.textContent = message; });
      const area = $('assignmentText');
      area.value = (area.value.trim() ? area.value.trimEnd() + '\n\n' : '') + '--- Fetched from: ' + got.title + ' ---\n' + distilled.text;
      captured = captured.concat(distilled.files);
      showCaptured();
      state.textContent = 'Fetched ' + distilled.text.length.toLocaleString() + ' characters. ' + found + ' picture' + (found === 1 ? '' : 's') + ' found: ' +
        distilled.dropped + ' read as text (equations / tables), ' + distilled.files.length + ' kept as image' + (distilled.files.length === 1 ? '' : 's') +
        (skipped.length ? ', ' + skipped.length + ' skipped as blank or repeated' : '') +
        (got.screenshot ? ' (including a screenshot)' : '') + '. Review below, fetch more if needed, then press Generate.';
    } catch (error) {
      state.textContent = error.message || String(error);
    } finally { $('captureGo').disabled = $('captureWhole').disabled = false; }
  };
  $('captureGo').addEventListener('click', () => fetchFromPage(true));
  $('captureWhole').addEventListener('click', () => fetchFromPage(false));
  $('useAssignments').addEventListener('change', () => { if ($('useAssignments').value === 'yes') refreshTabs(); });

  // ---- Progress bar: stage floors from the status messages, then eases toward 92% while the model writes ----
  let barTimer = 0, barStart = 0, barFloor = 0, barValue = 0;
  const setBar = value => {
    barValue = Math.max(barValue, Math.min(100, value));
    $('paperBar').value = barValue;
    $('paperPercent').textContent = Math.round(barValue) + '%';
  };
  const startBar = () => {
    $('paperProgress').hidden = false;
    barStart = Date.now(); barFloor = 2; barValue = 0; setBar(2);
    // Detailed answers take minutes to write: approach 92% slowly and never claim to be done early.
    barTimer = setInterval(() => {
      const t = (Date.now() - barStart) / 1000;
      setBar(Math.max(barFloor, 92 * (1 - Math.exp(-t / 110))));
    }, 400);
  };
  const stopBar = () => { clearInterval(barTimer); barTimer = 0; };
  const stage = message => {
    const m = String(message);
    if (/Reading assignment image/i.test(m)) barFloor = Math.max(barFloor, 6);
    else if (/Preparing the combined/i.test(m)) barFloor = Math.max(barFloor, 10);
    else if (/Writing practice questions/i.test(m)) barFloor = Math.max(barFloor, 18);
    $('paperStatus').textContent = m + ' · ' + Math.round((Date.now() - barStart) / 1000) + 's';
  };

  const refreshPractice = async () => { practice.hidden = !(await loadSettings()).practiceQuestions; };
  refreshPractice();

  repair.addEventListener('click', async () => {
    if (repairJob || !view.key) return;
    repairJob = new AbortController();
    const { signal } = repairJob;
    const key = view.key;
    repair.disabled = true;
    repair.textContent = 'Checking formatting…';
    const withNotesLock = work => navigator.locks.request(PROCESSING_LOCK, { mode: 'shared', signal }, () =>
      navigator.locks.request(lectureLockName(key), { signal }, work));
    try {
      if (!window.katex) throw new Error('The math renderer did not load.');
      const { repairFormatting, repairWithCheapAi, applyRawRepairs, AI_REPAIR_LIMIT } = await import('./repair-formatting.js');
      const validMath = (tex, display) => !!renderMath(tex, display);
      let review, raw, current;
      current = await withNotesLock(async () => {
        const saved = await getResult(key);
        if (!saved) throw new Error('These notes are no longer saved.');
        review = repairFormatting(saved.summary_markdown, validMath);
        raw = repairFormatting(saved.summary_raw ?? saved.summary_markdown, validMath);
        if (!review.repairs && !raw.repairs) return saved;
        const fixed = { ...saved, summary_markdown: review.markdown, summary_raw: raw.markdown };
        await putResult(fixed);
        return fixed;
      });
      view.update(current);
      if (!review.issues.length) {
        toast(review.repairs || raw.repairs ? 'Formatting fixes saved' : 'No formatting problems found');
        return;
      }
      const dialog = $('repairDialog');
      const count = review.issues.length;
      const sent = Math.min(count, AI_REPAIR_LIMIT);
      $('repairDetails').textContent = count + (count === 1 ? ' passage needs' : ' passages need') +
        ' review. Send ' + sent + (sent === 1 ? ' passage' : ' passages') + ' and nearby lines to your Cheap AI?';
      dialog.returnValue = 'no';
      const approved = await new Promise(resolve => {
        dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
        dialog.showModal();
      });
      if (!approved) { toast('Local scan complete. Unresolved passages were kept.'); return; }
      repair.textContent = 'Checking with Cheap AI…';
      current = await withNotesLock(async () => {
        const saved = await getResult(key);
        if (saved?.summary_markdown !== review.markdown || saved?.summary_raw !== current.summary_raw) {
          throw new Error('The notes changed. Run Fix formatting again.');
        }
        const { markdown: fixed, accepted } = await repairWithCheapAi(review, await loadSettings(), validMath, signal);
        signal.throwIfAborted();
        const changes = fixed !== review.markdown;
        const remaining = repairFormatting(fixed, validMath).issues.length;
        if (!changes) { toast('No safe AI formatting fixes were found.'); return saved; }
        const summary_raw = saved.summary_raw === saved.summary_markdown ? fixed : applyRawRepairs(saved.summary_raw, accepted);
        const updated = { ...saved, summary_markdown: fixed, summary_raw };
        if (!await getResult(key)) throw new Error('These notes are no longer saved.');
        await putResult(updated);
        toast(remaining ? remaining + ' passages still need review' : 'Formatting fixes saved');
        return updated;
      });
      view.update(current);
    } catch (error) {
      if (!signal.aborted) toast(error.message || String(error));
    } finally {
      repairJob = null;
      repair.disabled = false;
      repair.textContent = 'Fix formatting';
    }
  });

  practice.addEventListener('click', openPractice);
  $('useAssignments').addEventListener('change', () => { $('assignmentInputs').hidden = $('useAssignments').value !== 'yes'; });
  $('paperCancel').addEventListener('click', () => {
    if (paperJob) paperJob.abort();
    else $('paperDialog').close();
  });
  $('paperDialog').addEventListener('cancel', event => { if (paperJob) { event.preventDefault(); paperJob.abort(); } });
  $('paperForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (paperJob || !view.key) return;
    const key = view.key;
    const withAssignments = $('useAssignments').value === 'yes';
    const text = withAssignments ? $('assignmentText').value : '';
    const files = withAssignments ? [...captured] : [];
    const status = $('paperStatus');
    if (withAssignments && !text.trim() && !files.length) {
      status.textContent = 'Paste questions or attach at least one screenshot.';
      return;
    }
    paperJob = new AbortController();
    const { signal } = paperJob;
    $('paperSubmit').disabled = true;
    $('paperCancel').textContent = 'Cancel generation';
    status.textContent = 'Preparing the practice paper';
    startBar();
    try {
      const { writePracticePaper, appendPracticePaper } = await import('./practice-paper.js');
      const updated = await navigator.locks.request(PROCESSING_LOCK, { mode: 'shared', signal }, () =>
        navigator.locks.request(lectureLockName(key), { signal }, async () => {
          const saved = await getResult(key);
          if (!saved) throw new Error('These notes are no longer saved.');
          const paper = await writePracticePaper(saved, await loadSettings(), {
            text, files, signal, onWait: stage, onNote: note => console.warn('[practice paper] ' + note),
            prepareNotesPdf: markdown => {
              stage('Preparing the combined notes for PDF attachment');
              return buildStandaloneHtml({ result: saved, images: view.images, markdown });
            }
          });
          signal.throwIfAborted();
          const addPaper = markdown => appendPracticePaper(markdown, paper);
          const next = { ...saved, summary_markdown: addPaper(saved.summary_markdown), summary_raw: addPaper(saved.summary_raw) };
          // Full deletion can happen from a second Saved notes tab during generation.
          if (!await getResult(key)) throw new Error('These notes are no longer saved.');
          await putResult(next);
          return next;
        }));
      view.update(updated);
      stopBar();
      setBar(100);
      status.textContent = 'Practice paper added to the notes.';
      await new Promise(resolve => setTimeout(resolve, 700));
      $('paperDialog').close();
      $('paperForm').reset();
      captured = []; showCaptured();
      $('captureStatus').textContent = '';
      $('assignmentInputs').hidden = true;
      toast('Practice paper saved');
    } catch (error) {
      status.textContent = signal.aborted ? 'Practice paper cancelled.' : error.message || String(error);
    } finally {
      stopBar();
      $('paperProgress').hidden = true;
      paperJob = null;
      $('paperSubmit').disabled = false;
      $('paperCancel').textContent = 'Not now';
    }
  });

  return { openPractice, abort: () => { paperJob?.abort(); repairJob?.abort(); }, refreshPractice };
}
