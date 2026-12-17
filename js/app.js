/* UI controller. */
(function () {
  'use strict';

  // Refuse to run inside another site's frame, so nobody can overlay the page and trick clicks.
  // (A meta tag cannot set frame-ancestors, and GitHub Pages cannot send headers.)
  if (window.top !== window.self) {
    document.body.textContent = 'LambdaGrader does not run inside another page. Open it directly.';
    return;
  }

  const L = window.Layout, G = window.Grading, S = window.Store, DB = window.ScanStore, B = window.Backup;

  if (window.pdfjsLib) window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

  // ---------- helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (v) => (Math.round(v * 10) / 10).toFixed(1);
  const fmtPts = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, ''));
  const today = () => new Date().toISOString().slice(0, 10);
  const plainText = (s) => (window.Sheet ? window.Sheet.plain(s) : String(s || ''));
  const examName = (e) => e.name || plainText(e.title) || 'Untitled';
  const slug = (s) => plainText(s || 'exam').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'exam';
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const fmtBytes = (b) => (b < 1024 * 1024 ? Math.ceil(b / 1024) + ' KB' : (b / 1024 / 1024).toFixed(1) + ' MB');

  let toastTimer;
  /** action: {label, run} adds a button, like Undo. */
  function toast(msg, kind, action) {
    const t = $('#toast');
    $('#toastText').textContent = msg;
    const btn = $('#toastAction');
    btn.hidden = !action;
    btn.textContent = action ? action.label : '';
    btn.onclick = action ? () => { t.className = ''; action.run(); } : null;
    t.className = 'show ' + (kind || '') + (action ? ' has-action' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.className = ''), action ? 8000 : 3500);
  }

  function download(content, filename, type) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: type || 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  function readFileText(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.readAsText(file);
    });
  }

  // ---------- state ----------
  let data = S.load();
  // images: resultId -> {url, w, h, scale, read}. rescan: {examId, ids} while replacing chosen sheets.
  const session = { images: new Map(), log: [], rescan: null };
  const ui = { filter: 'all', search: '', selected: new Set(), order: [] };
  const exam = () => data.exams.find((e) => e.id === data.activeExamId);
  const save = (now) => S.save(data, now);
  const keepStored = () => data.settings.keepScans === 'stored';
  window.addEventListener('store-error', () => toast('Could not save. Browser storage is full or turned off. Download a backup now.', 'error'));

  let keyCache = { sig: null, key: null };
  function getKey() {
    const ex = exam();
    const sig = `${ex.id}|${ex.numQuestions}|${ex.numChoices}|${ex.choiceSpec || ''}|${ex.keyText}`;
    if (keyCache.sig !== sig) keyCache = { sig, key: G.parseKey(ex.keyText || '', ex.numQuestions, L.cfgFor(ex).qChoices || ex.numChoices) };
    return keyCache.key;
  }

  function rosterByKey() {
    return new Map(data.roster.map((st) => [st.key, st]));
  }

  // ---------- scan images ----------
  async function imageFor(id) {
    if (session.images.has(id)) return session.images.get(id);
    const rec = await DB.get(id);
    if (!rec || !rec.blob || !rec.read) return null;
    const img = { url: URL.createObjectURL(rec.blob), w: rec.w, h: rec.h, scale: rec.scale, read: rec.read };
    session.images.set(id, img);
    return img;
  }

  function keepImage(id, prev, read, examId) {
    session.images.set(id, { url: prev.url, w: prev.w, h: prev.h, scale: prev.scale, read });
    if (keepStored()) DB.put(id, { blob: prev.blob, w: prev.w, h: prev.h, scale: prev.scale, read, examId });
  }

  function dropImages(ids) {
    for (const id of ids) {
      const img = session.images.get(id);
      if (img) URL.revokeObjectURL(img.url);
      session.images.delete(id);
    }
    if (ids.length) DB.remove(ids);
  }

  /** Removes stored images whose result no longer exists. */
  async function pruneImages() {
    const live = new Set(data.exams.flatMap((e) => e.results.map((r) => r.id)));
    const dead = (await DB.keys()).filter((k) => !live.has(k));
    if (dead.length) await DB.remove(dead);
  }

  /**
   * Returns a function that finds the roster student for a scanned result.
   * Order: a student picked by hand, then the code strip on personalised sheets,
   * then the bubbled name.# number.
   */
  function buildMatcher() {
    const byKey = rosterByKey();
    const byNum = new Map();
    for (const st of data.roster) {
      const p = S.idParts(st);
      if (!p.num) continue;
      if (!byNum.has(p.num)) byNum.set(p.num, []);
      byNum.get(p.num).push(st);
    }
    return (r) => {
      if (r.manual) {
        const st = byKey.get(r.studentKey);
        return st ? { student: st, how: 'picked by hand' } : { issue: 'the student picked for this sheet was removed from the roster', candidates: [] };
      }
      const num = r.num || '';
      if (r.sheetKey) {
        const st = byKey.get(r.sheetKey);
        // Only trust the code if it agrees with the pre-filled number (guards against a re-created roster).
        if (st && (!num || S.idParts(st).num === num)) return { student: st, how: 'sheet code' };
      }
      if (!num) return byHand(r, data.roster, { issue: data.roster.length ? 'no name.# number bubbled' : '', candidates: [] });
      if (num.includes('?')) return byHand(r, data.roster, { issue: 'name.# number unclear', candidates: [] });
      const cands = byNum.get(num) || [];
      if (!cands.length) return byHand(r, data.roster, { issue: data.roster.length ? `.${num} is not in the roster` : '', candidates: [] });
      if (cands.length === 1) return { student: cands[0], how: 'name.#' };
      return byHand(r, cands, { issue: `could be ${cands.map((st) => st.id || st.name).join(' or ')}`, candidates: cands });
    };
    /** Falls back to the handwritten name, when that option is on and it was read. */
    function byHand(r, among, failed) {
      if (!data.settings.handwriting || !r.hw || !among.length) return failed;
      const m = window.Handwriting.match(r.hw, among);
      if (!m.student) return failed;
      if (m.confidence === 'high') return { student: m.student, how: 'handwritten name' };
      // Take the nearest student anyway, flagged by how far off the handwriting is.
      return { student: m.student, how: `handwritten name, ${m.confidence} confidence`, unsure: true,
        issue: `${m.confidence} confidence handwriting match${r.hw.name ? ` (read “${r.hw.name}”)` : ''}; check the student`,
        candidates: [...new Set([...m.ranked.map((x) => x.student), ...failed.candidates])] };
    }
  }

  function readIdLabel(r) {
    return r.num ? `….${r.num}` : '';
  }

  function scoreOf(r) {
    const ex = exam();
    const hand = ex.handPoints > 0 || r.hand != null ? { points: r.hand != null ? r.hand : NaN, possible: ex.handPoints } : null;
    return G.scoreAnswers(r.answers, getKey(), ex.numQuestions, ex.multiScoring || 'exact', ex.totalPoints, hand);
  }

  /** Derived status info for every result in the active exam. */
  function annotateResults() {
    const match = buildMatcher();
    const rows = exam().results.map((r) => ({ r, m: match(r) }));
    const counts = new Map();
    for (const { m } of rows) if (m.student) counts.set(m.student.key, (counts.get(m.student.key) || 0) + 1);
    return rows.map(({ r, m }) => {
      const student = m.student || null;
      const issues = [];
      if (m.issue) issues.push(m.issue);
      if (student && counts.get(student.key) > 1) issues.push('duplicate');
      const nFlags = (r.flags || []).length;
      if (nFlags) issues.push(`${plural(nFlags, 'item')} to check`);
      for (const w of r.warnings || []) issues.push(w);
      return {
        r, student, candidates: m.candidates || [], how: m.how, issues, held: !!r.hold,
        sc: scoreOf(r), sid: student ? student.id || '(no name.#)' : readIdLabel(r),
      };
    });
  }

  const statusText = (a) => [a.held ? `flagged by you${a.r.hold.note ? ': ' + a.r.hold.note : ''}` : '', ...a.issues].filter(Boolean).join('; ');

  // ---------- tabs ----------
  function showTab(name) {
    $$('.tabs [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
    $$('.panel').forEach((p) => (p.hidden = p.id !== 'tab-' + name));
    renderTab(name);
    try { sessionStorage.setItem('lambdagrader-tab', name); } catch { /* ignore */ }
  }
  function currentTab() {
    return $('.tabs [aria-selected=true]').dataset.tab;
  }
  function renderTab(name) {
    ({ exam: renderExam, roster: renderRoster, key: renderKey, sheets: renderSheets, scan: renderScan, results: renderResults })[name]();
  }
  $$('.tabs [role=tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

  // ---------- exam ----------
  function renderExamPicker() {
    const sel = $('#examSelect');
    sel.innerHTML = data.exams.map((e) => `<option value="${esc(e.id)}">${esc(examName(e))}</option>`).join('');
    sel.value = data.activeExamId;
  }
  $('#examSelect').addEventListener('change', (e) => {
    data.activeExamId = e.target.value;
    ui.selected.clear();
    save();
    renderExamPicker();
    renderTab(currentTab());
  });

  const choiceSel = $('#exChoices');
  for (let c = 2; c <= L.MAX_CHOICES; c++) choiceSel.add(new Option(`${c} (A to ${L.LETTERS[c - 1]})`, c));

  const TEXT_COLOR_FIELDS = [['title', '#exTitleColor'], ['subtitle', '#exSubtitleColor'], ['className', '#exClassColor'], ['headerRight', '#exHeaderRightColor'], ['pageNum', '#exPageNumColor']];
  const TEXT_SIZE_FIELDS = [['title', '#exTitleSize'], ['subtitle', '#exSubtitleSize'], ['className', '#exClassSize'], ['headerRight', '#exHeaderRightSize'], ['pageNum', '#exPageNumSize']];

  async function renderStorageInfo() {
    const ls = S.bytesUsed();
    const img = await DB.bytes();
    $('#storageInfo').textContent = `Saved data uses about ${fmtBytes(ls)} of the roughly 5 MB browsers allow. Stored scan images use ${fmtBytes(img)}.`;
  }

  function renderExam() {
    const ex = exam();
    $('#exName').value = ex.name || '';
    $('#exTitle').value = ex.title;
    $('#exSubtitle').value = ex.subtitle || '';
    $('#exClass').value = ex.className || '';
    $('#exHeaderRight').value = ex.headerRight || '';
    $('#exPageNum').value = ex.pageNum || '';
    $('#exLogo').checked = ex.showLogo !== false;
    for (const [k, sel] of TEXT_COLOR_FIELDS) $(sel).value = (ex.colors && ex.colors[k]) || '#000000';
    for (const [k, sel] of TEXT_SIZE_FIELDS) $(sel).value = (ex.sizes && ex.sizes[k]) || '';
    $('#exQuestions').value = ex.numQuestions;
    $('#exChoices').value = ex.numChoices;
    $('#exChoiceSpec').value = ex.choiceSpec || '';
    $('#exDigits').value = ex.idDigits;
    $('#exMulti').value = ex.multiScoring || 'exact';
    $('#exTotal').value = ex.totalPoints > 0 ? ex.totalPoints : '';
    $('#exHand').value = ex.handPoints > 0 ? ex.handPoints : '';
    $('#exPaper').value = ex.paper;
    $('#exErrors').textContent = '';
    $('#keepScans').value = data.settings.keepScans;
    const wide = L.cfgFor(ex).numChoices;
    const cap = L.maxQuestions(wide);
    let hint = `One sheet holds up to ${cap} questions with ${wide} choices.`;
    const maxNum = data.roster.reduce((m, st) => Math.max(m, S.idParts(st).num.length), 0);
    if (maxNum > ex.idDigits) hint += ` Some name.# numbers have ${maxNum} digits, so increase the name.# number digits.`;
    if (ex.results.length) hint += ` ${plural(ex.results.length, 'sheet')} graded so far. Sheets record their own layout, so reprint if you change it.`;
    $('#exCapacity').textContent = hint;
    $('#exDelete').disabled = data.exams.length < 2;
    renderStorageInfo();
  }

  function applyExamSettings() {
    const ex = exam();
    const cfg = {
      numQuestions: parseInt($('#exQuestions').value, 10),
      numChoices: parseInt($('#exChoices').value, 10),
      idDigits: parseInt($('#exDigits').value, 10),
    };
    const spec = $('#exChoiceSpec').value.trim();
    const errs = L.validateConfig(cfg);
    if (!errs.length) {
      errs.push(...L.parseChoiceSpec(spec, cfg.numQuestions, cfg.numChoices).errors);
      if (!errs.length) errs.push(...L.validateConfig(L.cfgFor(Object.assign({}, cfg, { choiceSpec: spec }))));
    }
    ex.name = $('#exName').value.trim() || 'Untitled exam';
    ex.title = $('#exTitle').value.trim();
    ex.subtitle = $('#exSubtitle').value.trim();
    ex.className = $('#exClass').value.trim();
    ex.headerRight = $('#exHeaderRight').value.trim();
    ex.pageNum = $('#exPageNum').value.trim();
    ex.showLogo = $('#exLogo').checked;
    ex.colors = {};
    for (const [k, sel] of TEXT_COLOR_FIELDS) if ($(sel).value !== '#000000') ex.colors[k] = $(sel).value;
    ex.sizes = {};
    for (const [k, sel] of TEXT_SIZE_FIELDS) {
      const v = parseFloat($(sel).value);
      if (v > 0) ex.sizes[k] = Math.max(6, Math.min(k === 'title' || k === 'subtitle' ? 72 : 40, v));
    }
    ex.paper = $('#exPaper').value;
    ex.multiScoring = $('#exMulti').value;
    ex.totalPoints = Math.max(0, parseFloat($('#exTotal').value) || 0);
    ex.handPoints = Math.max(0, parseFloat($('#exHand').value) || 0);
    if (errs.length) {
      $('#exErrors').textContent = errs.join(' ');
      save();
      renderExamPicker();
      return;
    }
    Object.assign(ex, cfg, { choiceSpec: spec });
    save();
    renderExamPicker();
    renderExam();
  }
  // The exam picker follows the name as you type.
  $('#exName').addEventListener('input', () => {
    exam().name = $('#exName').value.trim() || 'Untitled exam';
    renderExamPicker();
  });
  ['#exName', '#exTitle', '#exSubtitle', '#exClass', '#exHeaderRight', '#exPageNum', '#exLogo', ...TEXT_COLOR_FIELDS.map((f) => f[1]), ...TEXT_SIZE_FIELDS.map((f) => f[1]), '#exQuestions', '#exChoices', '#exChoiceSpec', '#exDigits', '#exPaper', '#exMulti', '#exTotal', '#exHand'].forEach((s) => $(s).addEventListener('change', applyExamSettings));

  $('#exNew').addEventListener('click', () => {
    const e = S.newExam(`Exam ${data.exams.length + 1}`);
    const cur = exam();
    Object.assign(e, { numQuestions: cur.numQuestions, numChoices: cur.numChoices, choiceSpec: cur.choiceSpec, idDigits: cur.idDigits, paper: cur.paper, multiScoring: cur.multiScoring, totalPoints: cur.totalPoints, handPoints: cur.handPoints });
    data.exams.push(e);
    data.activeExamId = e.id;
    save();
    renderExamPicker();
    renderExam();
    $('#exName').focus();
    $('#exName').select();
  });
  $('#exDuplicate').addEventListener('click', () => {
    const cur = exam();
    const e = { ...JSON.parse(JSON.stringify(cur)), id: S.uid(), name: examName(cur) + ' (copy)', results: [], created: new Date().toISOString() };
    data.exams.push(e);
    data.activeExamId = e.id;
    save();
    renderExamPicker();
    renderExam();
    toast('Duplicated the settings and key. Results were not copied.');
  });
  $('#exDelete').addEventListener('click', () => {
    const cur = exam();
    if (data.exams.length < 2) return;
    if (!confirm(`Delete "${examName(cur)}" and its ${plural(cur.results.length, 'result')}? This cannot be undone.`)) return;
    dropImages(cur.results.map((r) => r.id));
    data.exams = data.exams.filter((e) => e !== cur);
    data.activeExamId = data.exams[0].id;
    save();
    renderExamPicker();
    renderExam();
  });

  // ---------- data: backup, restore, erase ----------
  const passDlg = $('#passDlg');
  /** mode 'set' asks twice and offers a plain backup; 'enter' asks once. Resolves {action, pass}. */
  function askPassphrase(mode) {
    return new Promise((resolve) => {
      const set = mode === 'set';
      $('#passTitle').textContent = set ? 'Lock the backup with a passphrase' : 'This backup is locked';
      $('#passText').textContent = set
        ? 'The backup holds student names, IDs and scores. A passphrase encrypts it with AES-256. Without the passphrase nobody can open it, including you, so keep it somewhere safe.'
        : 'Type the passphrase that was used when the backup was made.';
      $('#passTwoWrap').hidden = !set;
      $('#passPlain').hidden = !set;
      $('#passOne').value = $('#passTwo').value = '';
      $('#passErr').textContent = '';
      const onOk = (e) => {
        const p = $('#passOne').value;
        if (!p) { e.preventDefault(); $('#passErr').textContent = 'Type a passphrase.'; return; }
        if (set && p.length < 8) { e.preventDefault(); $('#passErr').textContent = 'Use at least 8 characters.'; return; }
        if (set && p !== $('#passTwo').value) { e.preventDefault(); $('#passErr').textContent = 'The two passphrases differ.'; }
      };
      $('#passOk').addEventListener('click', onOk);
      passDlg.addEventListener('close', () => {
        $('#passOk').removeEventListener('click', onOk);
        const action = passDlg.returnValue || 'cancel';
        resolve({ action, pass: action === 'ok' ? $('#passOne').value : '' });
        $('#passOne').value = $('#passTwo').value = '';
      }, { once: true });
      passDlg.returnValue = '';
      passDlg.showModal();
      $('#passOne').focus();
    });
  }

  $('#dataExport').addEventListener('click', async () => {
    const { action, pass } = await askPassphrase('set');
    if (action === 'cancel') return;
    try {
      const text = await B.pack(data, action === 'ok' ? pass : '');
      download(text, `lambdagrader-backup-${today()}${action === 'ok' ? '-locked' : ''}.json`, 'application/json');
      toast(action === 'ok' ? 'Locked backup saved. Scan images are not included.' : 'Backup saved. It is not encrypted, so store it safely.', 'ok');
    } catch (err) {
      toast('Could not make the backup: ' + err.message, 'error');
    }
  });
  $('#dataImport').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      if (f.size > 50 * 1024 * 1024) throw new Error('the file is larger than 50 MB.');
      const raw = await B.unpack(await readFileText(f), async () => (await askPassphrase('enter')).pass);
      const d = S.sanitize(raw);
      if (!confirm(`Replace all current data with this backup (${plural(d.roster.length, 'student')}, ${plural(d.exams.length, 'exam')})?`)) return;
      data = d;
      dropImages([...session.images.keys()]);
      session.log = [];
      ui.selected.clear();
      save(true);
      pruneImages();
      renderExamPicker();
      renderExam();
      toast('Backup restored.', 'ok');
    } catch (err) {
      toast('Could not restore: ' + err.message, 'error');
    }
  });
  $('#dataWipe').addEventListener('click', async () => {
    if (!confirm('Erase the roster and every exam, key, result and scan image stored in this browser? Download a backup first if unsure.')) return;
    S.wipe();
    dropImages([...session.images.keys()]);
    await DB.clear();
    data = S.blank();
    session.log = [];
    ui.selected.clear();
    save(true);
    renderExamPicker();
    renderExam();
    toast('All data erased.');
  });
  $('#keepScans').addEventListener('change', async (e) => {
    const v = e.target.value;
    if (v === 'session') {
      if (!confirm('Delete the scan images stored in this browser? Answers and scores stay. Images from now on last only until this tab closes.')) {
        e.target.value = data.settings.keepScans;
        return;
      }
      await DB.clear();
    }
    data.settings.keepScans = v;
    save();
    renderStorageInfo();
  });
  $('#scansWipe').addEventListener('click', async () => {
    if (!confirm('Delete all stored scan images? Answers and scores stay. Images from this tab stay until it closes.')) return;
    await DB.clear();
    renderStorageInfo();
    toast('Stored scan images deleted.');
  });

  // ---------- roster ----------
  function rosterProblems() {
    const ex = exam();
    const seenId = new Map();
    const dup = new Set();
    const pairs = new Map();
    let missing = 0, long = 0;
    for (const st of data.roster) {
      if (!st.id) { missing++; continue; }
      if (seenId.has(st.id)) dup.add(st.id);
      seenId.set(st.id, st);
      const p = S.idParts(st);
      if (ex.idDigits && p.num.length > ex.idDigits) long++;
      const k = p.num;
      pairs.set(k, [...(pairs.get(k) || []), st]);
    }
    const twins = [...pairs.values()].filter((l) => l.length > 1);
    const out = [];
    if (missing) out.push(`${plural(missing, 'student')} have no name.#. Their personalised sheets still match. On blank sheets, pick them by hand in review.`);
    if (dup.size) out.push(`Listed twice: ${[...dup].join(', ')}.`);
    if (twins.length) out.push(`${plural(twins.length, 'name.# number')} are shared by several students. Personalised sheets tell them apart. On blank sheets you pick the student when reviewing.`);
    if (long) out.push(`${plural(long, 'name.# number')} are longer than the ${ex.idDigits} digits on this exam's sheet.`);
    return { text: out.join(' '), dup };
  }

  function renderRoster() {
    const f = $('#rosterFilter').value.trim().toLowerCase();
    const { text, dup } = rosterProblems();
    $('#rosterCount').textContent = `${data.roster.length} of ${S.MAX_STUDENTS}`;
    $('#rosterWarn').textContent = text;
    const rows = data.roster
      .map((st, i) => ({ st, i }))
      .filter(({ st }) => !f || `${st.id} ${st.name} ${st.section}`.toLowerCase().includes(f));
    $('#rosterTable tbody').innerHTML = rows.map(({ st, i }) => `
      <tr data-i="${i}" class="${dup.has(st.id) ? 'bad' : ''}">
        <td><input data-f="id" value="${esc(st.id)}" placeholder="smith.12" aria-label="Name.#"></td>
        <td><input data-f="name" value="${esc(st.name)}" aria-label="Name"></td>
        <td><input data-f="section" value="${esc(st.section)}" aria-label="Section"></td>
        <td><button class="quiet" data-del title="Remove ${esc(st.name)}">Remove</button></td>
      </tr>`).join('') || `<tr><td colspan="4" class="empty">No students yet</td></tr>`;
  }
  $('#rosterFilter').addEventListener('input', renderRoster);
  $('#rosterTable').addEventListener('change', (e) => {
    const tr = e.target.closest('tr[data-i]');
    if (!tr || !e.target.dataset.f) return;
    const st = data.roster[+tr.dataset.i];
    let v = e.target.value.trim();
    if (e.target.dataset.f === 'id') {
      v = S.normalizeId(v);
      e.target.value = v;
    }
    st[e.target.dataset.f] = v;
    save();
    renderRoster();
  });
  $('#rosterTable').addEventListener('click', (e) => {
    if (!e.target.matches('[data-del]')) return;
    const i = +e.target.closest('tr').dataset.i;
    const st = data.roster[i];
    if (!confirm(`Remove ${st.name}${st.id ? ` (${st.id})` : ''} from the roster?`)) return;
    data.roster.splice(i, 1);
    save();
    renderRoster();
  });
  $('#rosterAdd').addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    if (data.roster.length >= S.MAX_STUDENTS) return toast(`The roster is limited to ${S.MAX_STUDENTS} students.`, 'error');
    const id = S.normalizeId(fd.get('id'));
    if (id && data.roster.some((st) => st.id === id)) return toast(`${id} is already on the roster.`, 'error');
    data.roster.push({ id, name: String(fd.get('name')).trim().slice(0, 120), section: String(fd.get('section') || '').trim().slice(0, 60) });
    S.assignKeys(data.roster);
    save();
    e.target.reset();
    e.target.elements.id.focus();
    renderRoster();
  });

  const looksLikeId = (v) => /^[a-z][a-z'\-]*\.\d+(@\S+)?$/i.test(v.trim()) || /^\d+$/.test(v.trim());

  function importRows(rows) {
    if (!rows.length) return toast('Nothing to import.', 'error');
    const head = rows[0].map((c) => c.trim().toLowerCase());
    const findRe = (re, not) => head.findIndex((h, i) => i !== not && re.test(h));
    const idCol = findRe(/name\s*\.\s*(#|n\b|num)|name_n|^dot|user\s*name|^user$|e-?mail|^id$|student\s*id|^number$|^no\.?$/);
    let ci = {
      id: idCol,
      name: findRe(/^(name|full name|student|student name)$/, idCol),
      first: findRe(/^(first|first name|firstname|given name)$/),
      last: findRe(/^(last|last name|lastname|surname|family name)$/),
      section: findRe(/^(section|class|period|group|course)$/),
    };
    const hasHeader = Object.values(ci).some((v) => v >= 0);
    if (hasHeader) rows = rows.slice(1);
    else if (rows.every((r) => !r[0].trim() || looksLikeId(r[0]))) ci = { id: 0, name: 1, first: -1, last: -1, section: 2 };
    else if (rows.every((r) => !r[1] || !r[1].trim() || looksLikeId(r[1]))) ci = { id: 1, name: 0, first: -1, last: -1, section: 2 };
    else ci = { id: -1, name: 0, first: -1, last: -1, section: 1 };
    const incoming = rows.map((r) => {
      const get = (i) => (i >= 0 && r[i] != null ? r[i].trim() : '');
      let name = get(ci.name);
      if (!name && (ci.first >= 0 || ci.last >= 0)) name = [get(ci.first), get(ci.last)].filter(Boolean).join(' ');
      return { id: S.normalizeId(get(ci.id)), name: name.slice(0, 120), section: get(ci.section).slice(0, 60) };
    }).filter((st) => st.name || st.id);

    const replace = $('#rosterReplace').checked;
    const old = new Map(data.roster.filter((st) => st.id).map((st) => [st.id, st]));
    const base = replace ? [] : data.roster.slice();
    const idx = new Map(base.filter((st) => st.id).map((st) => [st.id, st]));
    let added = 0, updated = 0, skipped = 0;
    for (const st of incoming) {
      if (!st.name) st.name = st.id;
      if (st.id && idx.has(st.id)) { Object.assign(idx.get(st.id), st); updated++; continue; }
      if (base.length >= S.MAX_STUDENTS) { skipped++; continue; }
      // Keep a returning student's key so already-printed personalised sheets still match.
      if (st.id && old.has(st.id)) st.key = old.get(st.id).key;
      base.push(st);
      if (st.id) idx.set(st.id, st);
      added++;
    }
    data.roster = S.assignKeys(base);
    save();
    renderRoster();
    toast(`Added ${added}, updated ${updated}${skipped ? `, skipped ${skipped} over the limit of ${S.MAX_STUDENTS}` : ''}.`, skipped ? 'error' : 'ok');
  }
  $('#rosterImportPaste').addEventListener('click', () => {
    importRows(G.parseCSV($('#rosterPaste').value));
    $('#rosterPaste').value = '';
  });
  $('#rosterFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) importRows(G.parseCSV(await readFileText(f)));
  });
  $('#rosterExport').addEventListener('click', () => {
    download(G.toCSV([['name.#', 'name', 'section'], ...data.roster.map((st) => [st.id, st.name, st.section])]), `roster-${today()}.csv`, 'text/csv');
  });
  $('#rosterClear').addEventListener('click', () => {
    if (!data.roster.length || !confirm(`Remove all ${data.roster.length} students from the roster?`)) return;
    data.roster = [];
    save();
    renderRoster();
  });

  // ---------- key ----------
  /** "A/C" = either one; "A+C+D" = select all that apply. */
  function keyLabel(it) {
    const l = it.accept.split('').join(it.match === 'all' ? '+' : '/');
    return it.match === 'all' && it.scoring ? `${l} (${it.scoring})` : l;
  }

  function renderKey() {
    const ex = exam();
    const ta = $('#keyText');
    if (document.activeElement !== ta) ta.value = ex.keyText || '';
    const key = getKey();
    $('#keyErrors').textContent = key.errors.join(' ');
    $('#keyWarnings').textContent = key.warnings.join(' ');
    const scored = key.items.filter((it) => it && it.mode !== 'drop');
    const total = scored.reduce((s, it) => s + it.points, 0);
    $('#keySummary').textContent = `${scored.length} scored, ${fmtPts(total)} points` + (ex.handPoints > 0 ? ` plus ${fmtPts(ex.handPoints)} written` : '') + (ex.totalPoints > 0 ? `, graded out of ${fmtPts(ex.totalPoints)}` : '');
    let html = '';
    for (let q = 0; q < ex.numQuestions; q++) {
      const it = key.items[q];
      const label = !it ? '-' : it.mode === 'free' ? 'free' : it.mode === 'drop' ? 'drop' : keyLabel(it);
      const pts = it && it.mode !== 'drop' && it.points !== 1 ? `<small>${fmtPts(it.points)} pt</small>` : '';
      html += `<div class="k ${!it ? 'none' : it.mode} ${it && it.match === 'all' ? 'all' : ''}"><b>${q + 1}</b><span>${esc(label)}</span>${pts}</div>`;
    }
    $('#keyGrid').innerHTML = html;
  }
  $('#keyText').addEventListener('input', (e) => {
    exam().keyText = e.target.value;
    save();
    renderKey();
  });
  $('#keyTemplate').addEventListener('click', () => {
    const ex = exam();
    const ta = $('#keyText');
    if (ta.value.trim() && !confirm('Replace the current key with an empty numbered template?')) return;
    ta.value = Array.from({ length: ex.numQuestions }, (_, i) => `${i + 1}. `).join('\n');
    ex.keyText = ta.value;
    save();
    renderKey();
    ta.focus();
    ta.setSelectionRange(3, 3);
  });
  $('#keyFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    exam().keyText = (await readFileText(f)).slice(0, 20000);
    save();
    $('#keyText').value = exam().keyText;
    renderKey();
  });
  $('#keyDownload').addEventListener('click', () => download(exam().keyText || '', `${slug(examName(exam()))}-key.txt`));

  // ---------- sheets ----------
  let sheetUrl = null;
  function sheetMode() {
    return $('input[name=sheetMode]:checked').value;
  }
  function sheetStudents() {
    const sec = $('#sheetSection').value;
    return data.roster.filter((s) => !sec || s.section === sec).slice().sort((a, b) =>
      (a.section || '').localeCompare(b.section || '') || a.name.localeCompare(b.name));
  }
  function renderSheets() {
    const sel = $('#sheetSection');
    const cur = sel.value;
    const secs = [...new Set(data.roster.map((s) => s.section).filter(Boolean))].sort();
    sel.innerHTML = `<option value="">All students (${data.roster.length})</option>` +
      secs.map((s) => `<option value="${esc(s)}">${esc(s)} (${data.roster.filter((r) => r.section === s).length})</option>`).join('');
    if (secs.includes(cur)) sel.value = cur;
    const ex = exam();
    const n = sheetMode() === 'blank' ? Math.max(1, parseInt($('#sheetCopies').value, 10) || 1) : sheetStudents().length;
    $('#sheetInfo').textContent = `${examName(ex)}, ${ex.numQuestions} questions, ${L.cfgFor(ex).qChoices ? 'mixed' : ex.numChoices} choices, ${ex.idDigits ? ex.idDigits + '-digit name.# number' : 'no number bubbles'}, ${ex.paper === 'a4' ? 'A4' : 'US Letter'}, ${plural(n, 'page')}`;
    $('#sheetError').textContent = '';
  }
  $$('input[name=sheetMode]').forEach((r) => r.addEventListener('change', renderSheets));
  $('#sheetCopies').addEventListener('input', renderSheets);
  $('#sheetSection').addEventListener('change', renderSheets);

  $('#sheetGenerate').addEventListener('click', async () => {
    const ex = exam();
    const errs = L.validateConfig(ex);
    const err = (m) => { $('#sheetError').textContent = m; };
    if (errs.length) return err(errs.join(' '));
    const opts = {};
    if (sheetMode() === 'blank') {
      opts.copies = Math.min(500, Math.max(1, parseInt($('#sheetCopies').value, 10) || 1));
    } else {
      const list = sheetStudents();
      if (!list.length) return err('No students in the roster or section.');
      S.assignKeys(data.roster);
      const long = list.filter((st) => ex.idDigits && S.idParts(st).num.length > ex.idDigits);
      if (long.length) return err(`${plural(long.length, 'name.# number')} have more than ${ex.idDigits} digits, like ${long[0].id}. Increase the name.# number digits on the Exam tab.`);
      save();
      opts.students = list.map((st) => ({ ...st, ...S.idParts(st) }));
    }
    const btn = $('#sheetGenerate');
    btn.disabled = true;
    btn.textContent = 'Generating';
    try {
      opts.onProgress = (i, n) => { btn.textContent = `Generating ${i} of ${n}`; };
      const blob = await window.Sheet.generate(ex, opts);
      if (sheetUrl) URL.revokeObjectURL(sheetUrl);
      sheetUrl = URL.createObjectURL(blob);
      const name = `lambdagrader-${slug(examName(ex))}-${opts.students ? 'personalised' : 'blank'}-sheets.pdf`;
      const a = $('#sheetDownload');
      a.href = sheetUrl;
      a.download = name;
      a.hidden = false;
      $('#sheetPreview').src = sheetUrl;
      $('#sheetPreview').classList.add('on');
      $('#sheetPreviewEmpty').hidden = true;
      toast(`Created ${name}`, 'ok');
    } catch (e) {
      console.error(e);
      err('Could not generate: ' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Generate PDF';
    }
  });

  // ---------- scanning ----------
  function thresholdFor(read) {
    const m = $('#thresholdMode').value;
    return m === 'auto' ? read.autoThreshold : Number(m);
  }

  function canvasFor(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  async function renderPdfPage(page) {
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(4, 1800 / Math.max(vp1.width, 1));
    const vp = page.getViewport({ scale });
    const c = canvasFor(Math.round(vp.width), Math.round(vp.height));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return c;
  }

  function imageToCanvas(bitmap) {
    const scale = Math.min(1, 2200 / Math.max(bitmap.width, bitmap.height));
    const c = canvasFor(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bitmap, 0, 0, c.width, c.height);
    return c;
  }

  async function makePreview(canvas, rotated) {
    const scale = Math.min(1, 1100 / canvas.width);
    const c = canvasFor(Math.round(canvas.width * scale), Math.round(canvas.height * scale));
    const ctx = c.getContext('2d');
    if (rotated) {
      ctx.translate(c.width, c.height);
      ctx.rotate(Math.PI);
    }
    ctx.drawImage(canvas, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
    return { blob, url: URL.createObjectURL(blob), w: c.width, h: c.height, scale };
  }

  function fitAnswers(answers, n) {
    const out = answers.slice(0, n);
    while (out.length < n) out.push('');
    return out;
  }

  /** Fingerprint of a page's pixels, so scanning the same page again finds its sheet whatever the file is called. */
  async function pageHash(pixels) {
    try {
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', pixels));
      return [...d.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return '';
    }
  }

  async function gradeCanvas(canvas, source, ex) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const gray = window.OMR.toGray(ctx.getImageData(0, 0, canvas.width, canvas.height));
    const read = window.OMR.readSheet(gray, L.cfgFor(ex), session.gridHint);
    // A custom template only needs to be worked out once; later pages start from it.
    if (read.grid) session.gridHint = read.grid;
    const T = thresholdFor(read);
    const it = window.OMR.interpret(read, T, G.multiSelectSet(getKey()));
    const warnings = read.warnings.slice();
    const c = read.cfg;
    if (c.numQuestions !== ex.numQuestions || c.numChoices !== L.cfgFor(ex).numChoices || c.idDigits !== ex.idDigits) {
      warnings.push(`Sheet layout (${c.numQuestions} questions, ${c.numChoices} choices, ${c.idDigits} ID digits) differs from the exam settings`);
    }
    if (it.idProblem) it.flags.push({ q: 0, type: 'id' });
    const result = {
      id: S.uid(), source, num: S.stripZeros(it.studentId), sheetKey: read.key || 0, answers: fitAnswers(it.answers, ex.numQuestions),
      flags: it.flags.filter((f) => f.q <= ex.numQuestions), warnings, threshold: Math.round(T * 100) / 100,
      scannedAt: new Date().toISOString(),
    };
    const hash = await pageHash(gray.data);
    if (hash) result.pageHash = hash;
    // Handwriting only for sheets nothing else matches: it is the slow part.
    if (data.settings.handwriting && data.roster.length && !buildMatcher()(result).student) {
      try {
        result.hw = await window.Handwriting.read(read.rotated ? window.OMR.rotate180(gray) : gray, read.H);
      } catch (e) {
        console.error(e);
        result.warnings.push('Could not read the handwritten name: ' + e.message);
      }
    }
    const prev = await makePreview(canvas, read.rotated);
    keepImage(result.id, prev, read, ex.id);
    return result;
  }

  /**
   * Puts a newly read sheet into the exam. During a rescan it replaces one of the chosen
   * sheets: the one for the same student if there is one, otherwise the next in order.
   * With "replace duplicates" on, it replaces a sheet that matched the same student firmly.
   * Hand-graded points carry over to the new sheet. Returns a note for the scan log.
   */
  function placeResult(ex, r) {
    const match = buildMatcher();
    const mNew = match(r);
    let old = null;
    let sameSource = false;
    const rs = session.rescan && session.rescan.examId === ex.id ? session.rescan : null;
    // Scanning a page again refreshes the sheet already read from it.
    const earlier = rs && rs.ids.length ? null : sameSheet(ex, r);
    if (earlier && earlier.exam !== ex) {
      dropImages([r.id]);
      return { skipped: true, note: `skipped: this page is a sheet in “${earlier.exam.name}”; scan it there to refresh it` };
    }
    if (earlier) {
      old = earlier.result;
      sameSource = true;
    } else if (rs && rs.ids.length) {
      const pending = rs.ids.map((id) => ex.results.find((x) => x.id === id)).filter(Boolean);
      old = (mNew.student && pending.find((p) => { const m = match(p); return m.student && m.student.key === mNew.student.key; })) || pending[0] || null;
      if (old) rs.ids = rs.ids.filter((id) => id !== old.id);
    } else if (data.settings.replaceDuplicates && mNew.student && !mNew.unsure && mNew.how !== 'picked by hand') {
      old = ex.results.find((p) => { const m = match(p); return m.student && m.student.key === mNew.student.key; }) || null;
    }
    if (!old) {
      ex.results.push(r);
      return { note: '' };
    }
    if (old.hand != null) r.hand = old.hand;
    if (sameSource) {
      // The same page again: keep everything decided by hand about it.
      if (old.manual) { r.manual = true; r.studentKey = old.studentKey; }
      if (old.idEdited) { r.num = old.num; r.idEdited = true; }
      if (old.edited) { r.answers = old.answers.slice(); r.flags = old.flags.slice(); r.edited = true; }
      if (old.hold) r.hold = old.hold;
      if (!r.pageHash && old.pageHash) r.pageHash = old.pageHash;
    } else if (!mNew.student && old.manual) { r.manual = true; r.studentKey = old.studentKey; }
    ex.results[ex.results.indexOf(old)] = r;
    ui.selected.delete(old.id);
    dropImages([old.id]);
    session.log = session.log.filter((l) => l.resultId !== old.id);
    return { replaced: true, note: sameSource ? 'refreshed the earlier read of this page' : `replaced ${old.source}` };
  }

  /**
   * The sheet read earlier from the same page, in this exam or another one, or null. Pages match by
   * their pixel hash. Sheets read before hashes were kept fall back to the same file name and page,
   * and since scanners reuse file names, only if the answers mostly agree.
   */
  function sameSheet(ex, r) {
    const exams = [ex, ...data.exams.filter((x) => x !== ex)];
    const find = (test) => {
      for (const e of exams) {
        const p = e.results.find((x) => x.id !== r.id && test(x));
        if (p) return { exam: e, result: p };
      }
      return null;
    };
    const alike = (p) => {
      let n = 0, same = 0;
      p.answers.forEach((a, i) => { if (a) { n++; if (a === r.answers[i]) same++; } });
      return !n || same >= n * 0.6;
    };
    return (r.pageHash && find((p) => p.pageHash === r.pageHash)) ||
      find((p) => !p.pageHash && p.source === r.source && alike(p));
  }

  async function processFiles(files) {
    files = [...files].filter((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name) || /^image\//.test(f.type));
    if (!files.length) return toast('Choose PDF or image files.', 'error');
    const ex = exam();
    const prog = $('#scanProgress');
    const status = $('#scanStatus');
    prog.hidden = false;
    let done = 0, total = 0, ok = 0, failed = 0, replaced = 0, skipped = 0;
    const jobs = [];
    // Count pages first so the progress bar is honest.
    for (const f of files) {
      if (/pdf/i.test(f.type) || /\.pdf$/i.test(f.name)) {
        try {
          // isEvalSupported: false keeps pdf.js from compiling font code (CVE-2024-4367). The CSP blocks eval as well.
          const pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await f.arrayBuffer()), isEvalSupported: false, enableXfa: false }).promise;
          jobs.push({ f, pdf });
          total += pdf.numPages;
        } catch (e) {
          session.log.unshift({ source: f.name, error: 'Could not open the PDF: ' + e.message });
          failed++;
        }
      } else {
        jobs.push({ f });
        total++;
      }
    }
    prog.max = Math.max(1, total);
    const handle = async (source, getCanvas) => {
      status.textContent = `Reading ${source}, ${done + 1} of ${total}`;
      try {
        const canvas = await getCanvas();
        const r = await gradeCanvas(canvas, source, ex);
        if (exam() !== ex) throw new Error('The exam changed during scanning');
        const placed = placeResult(ex, r);
        if (placed.replaced) replaced++;
        if (placed.skipped) {
          skipped++;
          session.log.unshift({ source, note: placed.note });
        } else {
          session.log.unshift({ source, resultId: r.id, note: placed.note });
          ok++;
        }
        canvas.width = canvas.height = 0;
      } catch (e) {
        console.error(e);
        session.log.unshift({ source, error: e.message });
        failed++;
      }
      done++;
      prog.value = done;
      if (done % 3 === 0 || done === total) { save(); renderScan(); }
      await new Promise((r) => setTimeout(r, 0));
    };
    for (const job of jobs) {
      if (job.pdf) {
        for (let p = 1; p <= job.pdf.numPages; p++) {
          await handle(`${job.f.name} p${p}`, async () => {
            const page = await job.pdf.getPage(p);
            const c = await renderPdfPage(page);
            page.cleanup();
            return c;
          });
        }
        job.pdf.destroy();
      } else {
        await handle(job.f.name, async () => imageToCanvas(await createImageBitmap(job.f)));
      }
    }
    const left = session.rescan ? session.rescan.ids.length : 0;
    endRescan();
    save(true);
    prog.hidden = true;
    status.textContent = `Done. Read ${plural(ok, 'sheet')}${replaced ? `, replaced ${replaced}` : ''}${skipped ? `, skipped ${skipped} that belong to another exam` : ''}${failed ? `, ${failed} failed` : ''}.` +
      (left ? ` ${plural(left, 'chosen sheet')} had no new page and ${left === 1 ? 'was' : 'were'} kept.` : '');
    renderScan();
    toast(status.textContent, failed ? 'error' : 'ok');
  }

  const drop = $('#dropZone');
  $('#scanFiles').addEventListener('change', (e) => { processFiles(e.target.files); e.target.value = ''; });
  // A file chooser closed without files ends a rescan.
  $('#scanFiles').addEventListener('cancel', () => { if (session.rescan) renderScan(); });
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => processFiles(e.dataTransfer.files));
  // Keep the browser from opening files dropped outside the zone.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  $('#replaceDup').addEventListener('change', (e) => { data.settings.replaceDuplicates = e.target.checked; save(); });
  $('#handwriting').addEventListener('change', async (e) => {
    data.settings.handwriting = e.target.checked;
    save();
    renderScan();
    if (!e.target.checked) return;
    const status = $('#scanStatus');
    status.textContent = 'Loading the handwriting model…';
    try {
      await window.Handwriting.load();
      status.textContent = 'Handwriting model ready. Sheets with no usable name.# will be matched by the written name.';
    } catch (err) {
      console.error(err);
      data.settings.handwriting = e.target.checked = false;
      save();
      status.textContent = '';
      toast('Could not load the handwriting model: ' + err.message, 'error');
    }
  });

  /** Rescan: the next scanned pages replace these sheets. Opens the file chooser right away. */
  function startRescan(ids) {
    if (!ids.length) return;
    session.rescan = { examId: exam().id, ids: ids.slice() };
    if (dlg.open) dlg.close();
    showTab('scan');
    $('#scanFiles').click();
  }
  function endRescan() {
    session.rescan = null;
    renderRescanBar();
  }
  function renderRescanBar() {
    const rs = session.rescan && session.rescan.examId === exam().id ? session.rescan : null;
    $('#rescanBar').hidden = !rs;
    if (rs) {
      $('#rescanText').textContent = `Rescanning ${plural(rs.ids.length, 'sheet')}. Scan just those pages. Each new page replaces the sheet for the same student, or the next chosen sheet in order. Written-answer points carry over.`;
    }
  }
  $('#rescanCancel').addEventListener('click', () => { endRescan(); toast('Rescan cancelled.'); });

  /** Re-applies the current threshold and key to a stored reading. Returns false without an image. */
  async function reread(r, force) {
    const img = await imageFor(r.id);
    if (!img) return false;
    if (r.edited && !force) return true;
    const ex = exam();
    const T = thresholdFor(img.read);
    const it = window.OMR.interpret(img.read, T, G.multiSelectSet(getKey()));
    r.answers = fitAnswers(it.answers, ex.numQuestions);
    if (!r.idEdited) r.num = S.stripZeros(it.studentId);
    r.flags = it.flags.filter((f) => f.q <= ex.numQuestions);
    if (it.idProblem) r.flags.push({ q: 0, type: 'id' });
    r.threshold = Math.round(T * 100) / 100;
    delete r.edited;
    return true;
  }

  async function rereadMany(list) {
    const edited = list.filter((r) => r.edited).length;
    let force = false;
    if (edited) force = confirm(`${plural(edited, 'sheet')} ${edited === 1 ? 'has' : 'have'} answers you changed by hand. Re-read ${edited === 1 ? 'it' : 'them'} too and drop those changes?\n\nOK re-reads every sheet. Cancel keeps your changes on those sheets.`);
    let n = 0, missing = 0;
    for (const r of list) {
      if (!(await reread(r, force))) missing++;
      else if (force || !r.edited) n++;
    }
    save();
    return { n, missing };
  }

  function renderScan() {
    renderRescanBar();
    $('#replaceDup').checked = !!data.settings.replaceDuplicates;
    $('#handwriting').checked = !!data.settings.handwriting;
    const idx = new Map(annotateResults().map((a) => [a.r.id, a]));
    $('#scanTable tbody').innerHTML = session.log.map((l) => {
      if (l.error) return `<tr class="bad"><td>${esc(l.source)}</td><td colspan="3"></td><td><span class="dot bad"></span>${esc(l.error)}</td><td></td></tr>`;
      if (!l.resultId) return `<tr><td>${esc(l.source)}</td><td colspan="3"></td><td><span class="dot check"></span>${esc(l.note)}</td><td></td></tr>`;
      const a = idx.get(l.resultId);
      if (!a) return '';
      const st = [l.note, statusText(a)].filter(Boolean).join('; ');
      return `<tr class="${a.issues.length || a.held ? 'warnrow' : ''}">
        <td>${esc(l.source)}</td><td>${esc(a.sid || '-')}</td><td>${esc(a.student ? a.student.name : '')}</td>
        <td class="num">${fmtPts(a.sc.score)} / ${fmtPts(a.sc.possible)}</td>
        <td><span class="dot ${a.issues.length || a.held ? 'check' : 'ok'}"></span>${esc(st || 'ok')}</td>
        <td><button data-review="${esc(a.r.id)}">Review</button></td></tr>`;
    }).join('') || `<tr><td colspan="6" class="empty">No sheets scanned in this tab yet</td></tr>`;
  }
  $('#scanTable').addEventListener('click', (e) => { if (e.target.dataset.review) openReview(e.target.dataset.review); });

  // ---------- results ----------
  let sortBy = { key: 'name', dir: 1 };
  $$('#resultsTable th[data-sort]').forEach((th) => th.addEventListener('click', () => {
    sortBy = { key: th.dataset.sort, dir: sortBy.key === th.dataset.sort ? -sortBy.dir : 1 };
    renderResults();
  }));

  function stats(values) {
    if (!values.length) return null;
    const v = values.slice().sort((a, b) => a - b);
    const mean = v.reduce((s, x) => s + x, 0) / v.length;
    const sd = Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / v.length);
    const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
    return { n: v.length, mean, sd, med, min: v[0], max: v[v.length - 1] };
  }

  function itemAnalysis(rows) {
    const ex = exam();
    const key = getKey();
    const out = [];
    for (let q = 0; q < ex.numQuestions; q++) {
      const counts = new Array(L.cfgFor(ex).numChoices).fill(0);
      let blank = 0, multi = 0, credit = 0, n = 0;
      for (const { r, sc } of rows) {
        const a = r.answers[q] || '';
        if (!a) blank++;
        else if (a.length > 1) multi++;
        for (const c of a) if (L.LETTERS.indexOf(c) < counts.length) counts[L.LETTERS.indexOf(c)]++;
        if (sc.perQ[q] != null) { n++; credit += sc.perQ[q]; }
      }
      const it = key.items[q];
      out.push({ q: q + 1, key: !it ? '' : it.mode === 'normal' ? keyLabel(it) : it.mode, pct: n ? (100 * credit) / n : null, counts, blank, multi });
    }
    return out;
  }

  /** Score distribution in 10-point bands, with the mean marked. */
  function renderHistogram(values, mean) {
    const fig = $('#histogram');
    if (values.length < 2) { fig.hidden = true; fig.innerHTML = ''; return; }
    const bins = new Array(10).fill(0);
    for (const v of values) bins[Math.max(0, Math.min(9, Math.floor(v / 10)))]++;
    const max = Math.max(...bins);
    const W = 400, H = 120, pad = 18, bw = W / 10;
    const bars = bins.map((n, i) => {
      const h = n ? Math.max(2, ((H - pad - 8) * n) / max) : 0;
      return `<rect x="${i * bw + 3}" y="${H - pad - h}" width="${bw - 6}" height="${h}" rx="2"><title>${i * 10} to ${i === 9 ? '100+' : i * 10 + 9}%: ${plural(n, 'sheet')}</title></rect>`;
    }).join('');
    const labels = [0, 50, 100].map((t) => `<text x="${(t / 100) * W}" y="${H - 4}" text-anchor="${t === 0 ? 'start' : t === 100 ? 'end' : 'middle'}">${t}%</text>`).join('');
    const mx = Math.max(0, Math.min(100, mean)) / 100 * W;
    fig.innerHTML = `<figcaption>Score distribution</figcaption><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Score distribution, mean ${pct(mean)}%">` +
      `<line class="base" x1="0" x2="${W}" y1="${H - pad}" y2="${H - pad}"></line>${bars}` +
      `<line class="mean" x1="${mx}" x2="${mx}" y1="4" y2="${H - pad}"></line><text class="mean" x="${Math.min(W - 4, mx + 4)}" y="12" text-anchor="${mx > W - 80 ? 'end' : 'start'}">mean ${pct(mean)}%</text>${labels}</svg>`;
    fig.hidden = false;
  }

  function filterRows(rows) {
    const words = ui.search.toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((a) => {
      if (ui.filter === 'check' && !a.issues.length) return false;
      if (ui.filter === 'held' && !a.held) return false;
      if (ui.filter === 'unmatched' && a.student) return false;
      if (!words.length) return true;
      const hay = `${a.sid} ${a.student ? a.student.name + ' ' + a.student.section : ''} ${a.r.source}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  function renderResults() {
    const ex = exam();
    const all = annotateResults();
    const key = getKey();
    const noKey = !key.items.some(Boolean);
    $('#resultsWarn').textContent = noKey ? 'There is no answer key yet, so bubble scores are 0. Add the key on the Answer key tab and scores update here.'
      : key.errors.length ? 'The answer key has errors. See the Answer key tab.' : '';

    const live = new Set(all.map((a) => a.r.id));
    for (const id of [...ui.selected]) if (!live.has(id)) ui.selected.delete(id);

    const st = stats(all.map((a) => a.sc.percent));
    const possible = all[0] ? all[0].sc.possible : 0;
    const nCheck = all.filter((a) => a.issues.length).length;
    $('#stats').innerHTML = st ? [
      ['Sheets', st.n], ['Mean', pct(st.mean) + '%'], ['Median', pct(st.med) + '%'], ['Std dev', pct(st.sd)],
      ['High', pct(st.max) + '%'], ['Low', pct(st.min) + '%'], ['Points possible', fmtPts(possible)], ['To check', nCheck],
    ].map(([k, v]) => `<div class="stat"><span>${k}</span><b>${v}</b></div>`).join('') : '<p class="hint">No results yet. Scan sheets on the Scan and grade tab.</p>';
    renderHistogram(all.map((a) => a.sc.percent), st ? st.mean : 0);

    const counts = { all: all.length, check: nCheck, held: all.filter((a) => a.held).length, unmatched: all.filter((a) => !a.student).length };
    $$('[data-count]').forEach((el) => { el.textContent = counts[el.dataset.count]; });
    $$('.segmented [data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === ui.filter)));

    const rows = filterRows(all);
    const val = (a) => ({
      id: a.sid, name: a.student ? a.student.name : '', section: a.student ? a.student.section : '', score: a.sc.score, percent: a.sc.percent,
      status: (a.held ? 2 : 0) + (a.issues.length ? 1 : 0), source: a.r.source,
    }[sortBy.key]);
    rows.sort((a, b) => {
      const x = val(a), y = val(b);
      return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * sortBy.dir;
    });
    ui.order = rows.map((a) => a.r.id);
    $$('#resultsTable th[data-sort]').forEach((th) => {
      th.classList.toggle('sorted', th.dataset.sort === sortBy.key);
      th.setAttribute('aria-sort', th.dataset.sort === sortBy.key ? (sortBy.dir > 0 ? 'ascending' : 'descending') : 'none');
    });

    $('#resultsTable tbody').innerHTML = rows.map((a) => {
      const id = esc(a.r.id);
      const s = statusText(a);
      return `
      <tr class="${a.issues.length || a.held ? 'warnrow' : ''} ${ui.selected.has(a.r.id) ? 'selected' : ''}" data-id="${id}">
        <td class="sel"><input type="checkbox" data-sel="${id}" ${ui.selected.has(a.r.id) ? 'checked' : ''} aria-label="Select ${esc(a.student ? a.student.name : a.r.source)}"></td>
        <td>${esc(a.sid || '-')}</td>
        <td>${a.student ? esc(a.student.name) : '<span class="muted">unknown</span>'}</td>
        <td>${esc(a.student ? a.student.section : '')}</td>
        <td class="num">${fmtPts(a.sc.score)} / ${fmtPts(a.sc.possible)}</td>
        <td class="num">${pct(a.sc.percent)}</td>
        <td class="flags"><span class="dot ${a.held ? 'held' : a.issues.length ? 'check' : 'ok'}"></span>${esc(s || 'ok')}</td>
        <td class="muted">${esc(a.r.source)}</td>
        <td class="actions"><button class="quiet" data-hold="${id}" aria-pressed="${a.held}">${a.held ? 'Unflag' : 'Flag'}</button><button data-review="${id}">Review</button></td>
      </tr>`;
    }).join('') || `<tr><td colspan="9" class="empty">${all.length ? 'No sheets match' : 'No results for this exam'}</td></tr>`;
    renderBulk(rows);

    const got = new Set(all.map((a) => a.student).filter(Boolean));
    const missing = data.roster.filter((s) => !got.has(s));
    $('#missingCount').textContent = missing.length;
    $('#missingList').textContent = missing.length ? missing.map((s) => `${s.name} (${s.id || 'no ID'})`).join(', ') : 'Everyone on the roster has a sheet.';

    const items = itemAnalysis(all);
    const letters = L.LETTERS.slice(0, L.cfgFor(ex).numChoices).split('');
    $('#itemTable').innerHTML = `<thead><tr><th>Q</th><th>Key</th><th>% correct</th>${letters.map((l) => `<th>${l}</th>`).join('')}<th>Blank</th><th>Multiple</th></tr></thead><tbody>` +
      items.map((i) => `<tr><td>${i.q}</td><td>${esc(i.key)}</td><td class="${i.pct != null && i.pct < 40 ? 'low' : ''}">${i.pct == null ? '-' : pct(i.pct)}</td>` +
        i.counts.map((c, k) => `<td class="${i.key.includes(letters[k]) ? 'keycell' : ''}">${c}</td>`).join('') +
        `<td>${i.blank}</td><td>${i.multi}</td></tr>`).join('') + '</tbody>';
  }

  function renderBulk(shown) {
    const n = ui.selected.size;
    $('#bulkBar').hidden = !n;
    $('#bulkCount').textContent = `${n} selected`;
    const shownIds = (shown || []).map((a) => a.r.id);
    const sel = shownIds.filter((id) => ui.selected.has(id)).length;
    $('#selAll').checked = !!shownIds.length && sel === shownIds.length;
    $('#selAll').indeterminate = sel > 0 && sel < shownIds.length;
  }

  $('#resultsSearch').addEventListener('input', (e) => { ui.search = e.target.value; renderResults(); });
  $$('.segmented [data-filter]').forEach((b) => b.addEventListener('click', () => { ui.filter = b.dataset.filter; renderResults(); }));
  $('#selAll').addEventListener('change', (e) => {
    for (const id of ui.order) { if (e.target.checked) ui.selected.add(id); else ui.selected.delete(id); }
    renderResults();
  });
  $('#resultsTable').addEventListener('click', (e) => {
    const t = e.target;
    if (t.dataset.review) return openReview(t.dataset.review);
    if (t.dataset.hold) {
      const r = exam().results.find((x) => x.id === t.dataset.hold);
      if (r) { setHold(r, !r.hold); renderResults(); }
      return;
    }
    if (t.dataset.sel) {
      if (t.checked) ui.selected.add(t.dataset.sel); else ui.selected.delete(t.dataset.sel);
      t.closest('tr').classList.toggle('selected', t.checked);
      renderBulk(ui.order.map((id) => ({ r: { id } })));
    }
  });

  function setHold(r, on, note) {
    if (on) r.hold = { note: note != null ? note : (r.hold && r.hold.note) || '', at: new Date().toISOString() };
    else delete r.hold;
    save();
  }

  const selectedResults = () => exam().results.filter((r) => ui.selected.has(r.id));

  $('#bulkBar').addEventListener('click', async (e) => {
    const act = e.target.dataset.bulk;
    if (!act) return;
    const list = selectedResults();
    if (act === 'none') { ui.selected.clear(); return renderResults(); }
    if (!list.length) return;
    if (act === 'flag' || act === 'unflag') {
      list.forEach((r) => setHold(r, act === 'flag'));
      toast(`${act === 'flag' ? 'Flagged' : 'Cleared the flag on'} ${plural(list.length, 'sheet')}.`);
    } else if (act === 'reread') {
      const { n, missing } = await rereadMany(list);
      toast(`Re-read ${plural(n, 'sheet')}.${missing ? ` ${missing} had no stored image. Rescan ${missing === 1 ? 'it' : 'them'} instead.` : ''}`, missing ? 'error' : 'ok');
    } else if (act === 'rescan') {
      return startRescan(list.map((r) => r.id));
    } else if (act === 'delete') {
      deleteResults(list.map((r) => r.id));
    }
    renderResults();
  });

  // Deleting keeps the sheets for a few seconds so Undo can bring them back.
  let purge = null;
  function deleteResults(ids) {
    const ex = exam();
    if (purge) purge.flush();
    const removed = ex.results.map((r, index) => ({ r, index })).filter(({ r }) => ids.includes(r.id));
    if (!removed.length) return;
    ex.results = ex.results.filter((r) => !ids.includes(r.id));
    session.log = session.log.filter((l) => !ids.includes(l.resultId));
    ids.forEach((id) => ui.selected.delete(id));
    save();
    const timer = setTimeout(() => purge && purge.flush(), 9000);
    purge = {
      flush() { clearTimeout(timer); dropImages(ids); purge = null; },
      undo() {
        clearTimeout(timer);
        purge = null;
        for (const { r, index } of removed) ex.results.splice(Math.min(index, ex.results.length), 0, r);
        save();
        renderTab(currentTab());
        toast(`Restored ${plural(removed.length, 'sheet')}.`, 'ok');
      },
    };
    toast(`Deleted ${plural(removed.length, 'sheet')}.`, '', { label: 'Undo', run: () => purge && purge.undo() });
  }

  $('#csvResults').addEventListener('click', () => {
    const ex = exam();
    const rows = annotateResults();
    const head = ['Student ID', 'Name', 'Section', 'Score', 'Possible', 'Percent', 'Bubble score', 'Written points', 'Correct', 'Flagged', 'Flag note', 'Issues', 'Source', 'Scanned at'];
    for (let q = 1; q <= ex.numQuestions; q++) head.push(`Q${q}`);
    const body = rows.map((a) => [a.sid, a.student ? a.student.name : '', a.student ? a.student.section : '',
      fmtPts(a.sc.score), fmtPts(a.sc.possible), pct(a.sc.percent), fmtPts(a.sc.mc), a.r.hand != null ? fmtPts(a.r.hand) : '', a.sc.correct,
      a.held ? 'yes' : '', a.held ? a.r.hold.note : '', a.issues.join('; '), a.r.source, a.r.scannedAt, ...a.r.answers]);
    body.sort((x, y) => String(x[1]).localeCompare(String(y[1])) || String(x[0]).localeCompare(String(y[0])));
    download(G.toCSV([head, ...body]), `${slug(examName(ex))}-results-${today()}.csv`, 'text/csv');
  });
  $('#csvGradebook').addEventListener('click', () => {
    const ex = exam();
    const rows = annotateResults();
    const by = new Map();
    for (const a of rows) if (a.student) by.set(a.student, [...(by.get(a.student) || []), a]);
    const head = ['Student ID', 'Name', 'Section', 'Score', 'Possible', 'Percent', 'Status'];
    const body = data.roster.slice().sort((a, b) => a.name.localeCompare(b.name)).map((s) => {
      const list = by.get(s);
      if (!list) return [s.id, s.name, s.section, '', '', '', 'missing'];
      const a = list[list.length - 1];
      const status = list.length > 1 ? 'duplicate scans, latest used' : a.held ? 'flagged' : a.issues.length ? 'check' : 'graded';
      return [s.id, s.name, s.section, fmtPts(a.sc.score), fmtPts(a.sc.possible), pct(a.sc.percent), status];
    });
    for (const a of rows) if (!a.student) body.push([a.sid, '', '', fmtPts(a.sc.score), fmtPts(a.sc.possible), pct(a.sc.percent), `unmatched sheet (${a.r.source})`]);
    download(G.toCSV([head, ...body]), `${slug(examName(ex))}-gradebook-${today()}.csv`, 'text/csv');
  });
  $('#csvItems').addEventListener('click', () => {
    const ex = exam();
    const letters = L.LETTERS.slice(0, L.cfgFor(ex).numChoices).split('');
    const items = itemAnalysis(annotateResults());
    download(G.toCSV([['Question', 'Key', 'Percent correct', ...letters, 'Blank', 'Multiple'],
      ...items.map((i) => [i.q, i.key, i.pct == null ? '' : pct(i.pct), ...i.counts, i.blank, i.multi])]), `${slug(examName(ex))}-items-${today()}.csv`, 'text/csv');
  });
  $('#resultsClear').addEventListener('click', () => {
    const ex = exam();
    if (!ex.results.length || !confirm(`Delete all ${ex.results.length} results for "${examName(ex)}"?`)) return;
    deleteResults(ex.results.map((r) => r.id));
    renderResults();
  });

  // ---------- review ----------
  const dlg = $('#review');
  let rv = null;  // {id, r, img, image, geom}

  async function openReview(id) {
    const r = exam().results.find((x) => x.id === id);
    if (!r) return;
    rv = { id, r, img: null, image: null };
    if (!dlg.open) dlg.showModal();
    $('#rvSearch').value = '';
    $('#rvHoldNote').value = r.hold ? r.hold.note : '';
    renderReviewSide();
    const img = await imageFor(id);
    if (!rv || rv.id !== id) return;
    rv.img = img;
    $('#rvCanvas').hidden = !img;
    $('#rvNoImage').hidden = !!img;
    $('#rvReread').disabled = !img;
    if (img) {
      const im = new Image();
      im.onload = () => { if (rv && rv.id === id) { rv.image = im; drawReview(); } };
      im.src = img.url;
    }
  }

  function reviewGeometry() {
    const { img } = rv;
    const layout = L.build(img.read.cfg, img.read.grid);
    const H = img.read.H;
    const toPx = (x, y) => {
      const [u, v] = window.OMR.apply(H, x, y);
      // H targets the (upright) image that was read; the preview was drawn upright too.
      return [u * img.scale, v * img.scale];
    };
    const [ax, ay] = toPx(0, 0), [bx, by] = toPx(L.BUBBLE_R, 0);
    const rad = Math.hypot(bx - ax, by - ay);
    const bubbles = [];
    layout.questions.forEach((q, qi) => q.bubbles.forEach((b, i) => { const [x, y] = toPx(b.x, b.y); bubbles.push({ q: qi, i, x, y }); }));
    return { bubbles, rad };
  }

  function drawReview() {
    if (!rv || !rv.img || !rv.image) return;
    const c = $('#rvCanvas');
    c.width = rv.img.w;
    c.height = rv.img.h;
    const ctx = c.getContext('2d');
    ctx.drawImage(rv.image, 0, 0);
    const { bubbles, rad } = reviewGeometry();
    rv.geom = { bubbles, rad };
    const key = getKey();
    const flagged = new Set((rv.r.flags || []).map((f) => f.q - 1));
    ctx.lineWidth = Math.max(1.5, rad * 0.3);
    for (const b of bubbles) {
      if (b.q >= rv.r.answers.length) continue;
      const letter = L.LETTERS[b.i];
      const marked = (rv.r.answers[b.q] || '').includes(letter);
      const it = key.items[b.q];
      const isKey = it && it.mode === 'normal' && it.accept.includes(letter);
      if (marked) {
        ctx.fillStyle = isKey ? 'rgba(22,163,74,0.45)' : 'rgba(37,99,235,0.45)';
        ctx.beginPath(); ctx.arc(b.x, b.y, rad * 1.1, 0, Math.PI * 2); ctx.fill();
        if (it && it.mode === 'normal' && !isKey) {
          ctx.strokeStyle = 'rgba(220,38,38,0.95)';
          ctx.beginPath(); ctx.arc(b.x, b.y, rad * 1.45, 0, Math.PI * 2); ctx.stroke();
        }
      }
      if (isKey) {
        ctx.strokeStyle = 'rgba(22,163,74,0.95)';
        ctx.beginPath(); ctx.arc(b.x, b.y, rad * 1.3, 0, Math.PI * 2); ctx.stroke();
      }
      if (flagged.has(b.q) && b.i === 0) {
        ctx.fillStyle = 'rgba(245,158,11,0.9)';
        ctx.beginPath(); ctx.arc(b.x - rad * 3.2, b.y, rad * 0.6, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  function toggleAnswer(q, letter) {
    const r = rv.r;
    const cur = new Set((r.answers[q] || '').split('').filter(Boolean));
    if (cur.has(letter)) cur.delete(letter); else cur.add(letter);
    r.answers[q] = [...cur].sort().join('');
    r.edited = true;
    r.flags = (r.flags || []).filter((f) => f.q !== q + 1);
    save();
    drawReview();
    renderReviewSide();
  }

  $('#rvCanvas').addEventListener('click', (e) => {
    if (!rv || !rv.geom) return;
    const c = e.currentTarget, rect = c.getBoundingClientRect();
    const x = ((e.clientX - rect.left) * c.width) / rect.width;
    const y = ((e.clientY - rect.top) * c.height) / rect.height;
    let best = null, bd = Infinity;
    for (const b of rv.geom.bubbles) {
      const d = Math.hypot(b.x - x, b.y - y);
      if (d < bd) { bd = d; best = b; }
    }
    if (best && bd < rv.geom.rad * 1.6 && best.q < rv.r.answers.length) toggleAnswer(best.q, L.LETTERS[best.i]);
  });

  function reviewOrder() {
    const ids = exam().results.map((r) => r.id);
    return ui.order.length && ui.order.includes(rv.id) ? ui.order.filter((id) => ids.includes(id)) : ids;
  }

  function renderReviewSide() {
    const { r } = rv;
    const ex = exam();
    const a = annotateResults().find((x) => x.r === r);
    const student = a.student;
    const sc = a.sc;
    const order = reviewOrder();
    $('#rvTitle').textContent = `Review ${r.source}`;
    $('#rvPos').textContent = `${order.indexOf(r.id) + 1} of ${order.length}`;
    if (document.activeElement !== $('#rvNum')) $('#rvNum').value = r.num || '';
    renderStudentPick(a);
    $('#rvName').textContent = student
      ? `${student.name}${student.id ? ` (${student.id})` : ''}${student.section ? ', ' + student.section : ''}. Matched by ${a.how}.`
      : (a.issues[0] || 'No student matched') + '. Search for the student below.';
    if (r.hw && (r.hw.name || r.hw.id)) $('#rvName').textContent += ` Handwriting read as “${[r.hw.name, r.hw.id].filter(Boolean).join(' / ')}”.`;
    $('#rvName').className = 'rv-name ' + (student ? '' : 'bad');
    $('#rvScore').textContent = `Score ${fmtPts(sc.score)} of ${fmtPts(sc.possible)}, ${pct(sc.percent)}%` + (ex.handPoints > 0 || r.hand != null ? `. Bubbles ${fmtPts(sc.mc)}, written ${r.hand != null ? fmtPts(r.hand) : 'not entered'}.` : '');
    $('#rvHandWrap').hidden = !(ex.handPoints > 0 || r.hand != null);
    if (document.activeElement !== $('#rvHand')) $('#rvHand').value = r.hand != null ? r.hand : '';
    $('#rvHand').placeholder = ex.handPoints > 0 ? `out of ${fmtPts(ex.handPoints)}` : '';
    $('#rvHold').checked = !!r.hold;
    if (document.activeElement !== $('#rvHoldNote')) $('#rvHoldNote').value = r.hold ? r.hold.note : $('#rvHoldNote').value;
    const key = getKey();
    const flagged = new Map((r.flags || []).map((f) => [f.q, f.type]));
    let html = '';
    for (let q = 0; q < ex.numQuestions; q++) {
      const it = key.items[q];
      const ans = r.answers[q] || '';
      const ok = sc.perQ[q];
      const cls = ok == null ? '' : ok === 1 ? 'ok' : ok === 0 ? 'no' : 'part';
      html += `<div class="rq ${flagged.has(q + 1) ? 'flag' : ''} ${cls}" title="${it && it.match === 'all' ? 'Select all that apply' : ''}"><b>${q + 1}${it && it.match === 'all' ? '+' : ''}</b>`;
      for (let i = 0, nc = L.choicesOf(L.cfgFor(ex), q); i < nc; i++) {
        const l = L.LETTERS[i];
        const k = it && it.mode === 'normal' && it.accept.includes(l);
        html += `<button type="button" data-q="${q}" data-l="${l}" class="${ans.includes(l) ? 'on' : ''} ${k ? 'key' : ''}" aria-pressed="${ans.includes(l)}" aria-label="Question ${q + 1} ${l}">${l}</button>`;
      }
      html += '</div>';
    }
    $('#rvAnswers').innerHTML = html;
    const names = { multiple: 'more than one bubble marked', erasure: 'possible erasure, darkest mark used', faint: 'faint or partial mark', id: 'name.# number bubbles unclear' };
    const items = (r.flags || []).map((f) => `<li>${f.q ? 'Q' + f.q : 'ID'}: ${esc(names[f.type] || f.type)}</li>`)
      .concat((r.warnings || []).map((w) => `<li>${esc(w)}</li>`));
    $('#rvFlags').innerHTML = items.join('') + (items.length ? '<li class="clear"><button type="button" id="rvClearFlags">Mark as checked</button></li>' : '');
  }

  $('#rvAnswers').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-q]');
    if (b) toggleAnswer(+b.dataset.q, b.dataset.l);
  });
  $('#rvFlags').addEventListener('click', (e) => {
    if (e.target.id !== 'rvClearFlags') return;
    rv.r.flags = [];
    rv.r.warnings = [];
    save();
    drawReview();
    renderReviewSide();
  });
  $('#rvNum').addEventListener('change', () => {
    rv.r.num = S.stripZeros($('#rvNum').value.replace(/[^\d?]/g, '').slice(0, 12));
    rv.r.idEdited = true;
    rv.r.flags = (rv.r.flags || []).filter((f) => f.q !== 0);
    save();
    renderReviewSide();
  });
  $('#rvHand').addEventListener('change', () => {
    const v = $('#rvHand').value.trim();
    const n = parseFloat(v);
    if (v === '' || !Number.isFinite(n)) delete rv.r.hand; else rv.r.hand = Math.round(n * 100) / 100;
    save();
    renderReviewSide();
  });
  $('#rvHold').addEventListener('change', () => {
    setHold(rv.r, $('#rvHold').checked, $('#rvHoldNote').value.trim().slice(0, 300));
    renderReviewSide();
  });
  $('#rvHoldNote').addEventListener('change', () => {
    const note = $('#rvHoldNote').value.trim().slice(0, 300);
    if (note || rv.r.hold) setHold(rv.r, true, note);
    renderReviewSide();
  });

  /** Searchable student list: possible matches when the box is empty, roster hits while typing. */
  const PICK_LIMIT = 50;
  function renderStudentPick(a) {
    const r = rv.r;
    const words = $('#rvSearch').value.toLowerCase().split(/\s+/).filter(Boolean);
    const cur = r.manual ? r.studentKey : null;
    const opt = (st) => `<button type="button" role="option" data-key="${esc(st.key)}" aria-selected="${st.key === cur}">` +
      `${esc(st.name)}${st.id ? ` <small>${esc(st.id)}</small>` : ''}${st.section ? ` <small>${esc(st.section)}</small>` : ''}</button>`;
    let html = '';
    if (!words.length) {
      if (r.manual) html += '<button type="button" role="option" data-key="auto">Automatic, from the sheet</button>';
      if (a.candidates.length) html += '<div class="grp">Possible matches</div>' + a.candidates.map(opt).join('');
    } else {
      const hits = data.roster.filter((st) => {
        const hay = `${st.name} ${st.id} ${st.section}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      }).sort((x, y) => x.name.localeCompare(y.name));
      html = hits.length ? hits.slice(0, PICK_LIMIT).map(opt).join('') +
        (hits.length > PICK_LIMIT ? `<div class="grp">${hits.length - PICK_LIMIT} more, keep typing</div>` : '')
        : '<div class="grp">No students match</div>';
    }
    $('#rvPick').innerHTML = html;
  }
  function pickStudent(key) {
    const r = rv.r;
    if (key === 'auto') { r.manual = false; delete r.studentKey; }
    else { r.manual = true; r.studentKey = Number(key); r.flags = (r.flags || []).filter((f) => f.q !== 0); }
    $('#rvSearch').value = '';
    save();
    renderReviewSide();
  }
  $('#rvPick').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-key]');
    if (b) pickStudent(b.dataset.key);
  });
  $('#rvSearch').addEventListener('input', () => renderStudentPick(annotateResults().find((x) => x.r === rv.r)));
  $('#rvSearch').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();  // the dialog is a form; Enter would close it
    const first = $('#rvPick button[data-key]');
    if (first) pickStudent(first.dataset.key);
  });
  $('#rvUseAsKey').addEventListener('click', () => {
    const ex = exam();
    if (ex.keyText.trim() && !confirm('Replace the current answer key with the answers on this sheet?')) return;
    ex.keyText = G.keyToText(rv.r.answers);
    save();
    renderReviewSide();
    drawReview();
    toast('Answer key replaced. Blank questions are dropped, and questions with several marks became select all that apply.', 'ok');
  });
  $('#rvReread').addEventListener('click', async () => {
    if (rv.r.edited && !confirm('Re-read this sheet and drop the answers you changed by hand?')) return;
    if (await reread(rv.r, true)) {
      save();
      drawReview();
      renderReviewSide();
      toast('Sheet re-read.', 'ok');
    }
  });
  $('#rvRescan').addEventListener('click', () => startRescan([rv.id]));
  $('#rvDelete').addEventListener('click', () => {
    const order = reviewOrder();
    const i = order.indexOf(rv.id);
    deleteResults([rv.id]);
    const left = order.filter((id) => id !== rv.id);
    const next = left[Math.min(i, left.length - 1)];
    if (next) openReview(next); else dlg.close();
  });
  function step(dir, toCheck) {
    const order = reviewOrder();
    const ok = toCheck ? new Set(annotateResults().filter((a) => a.issues.length || a.held).map((a) => a.r.id)) : null;
    if (toCheck && !ok.size) return toast('Nothing left to check.', 'ok');
    const pos = order.indexOf(rv.id);
    for (let k = 1; k <= order.length; k++) {
      const cand = order[(pos + dir * k + order.length * 2) % order.length];
      if (!ok || ok.has(cand)) return openReview(cand);
    }
  }
  $('#rvPrev').addEventListener('click', () => step(-1));
  $('#rvNext').addEventListener('click', () => step(1));
  $('#rvNextFlag').addEventListener('click', () => step(1, true));
  dlg.addEventListener('keydown', (e) => {
    const t = e.target;
    if (e.altKey || e.ctrlKey || e.metaKey || (t.matches('input, textarea, select') && !t.matches('[type=checkbox]'))) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); step(1, true); }
  });
  dlg.addEventListener('close', () => {
    rv = null;
    renderTab(currentTab());
  });

  // ---------- boot ----------
  const gh = location.hostname.match(/^([\w-]+)\.github\.io$/);
  if (gh) {
    const repo = location.pathname.split('/').filter(Boolean)[0];
    const a = document.createElement('a');
    a.href = `https://github.com/${gh[1]}/${repo || gh[1] + '.github.io'}`;
    a.rel = 'noopener noreferrer';
    a.textContent = 'Source on GitHub';
    $('#repoLink').append('· ', a);
  }
  if (!keepStored()) DB.clear(); else pruneImages();
  renderExamPicker();
  let first = 'exam';
  try { first = sessionStorage.getItem('lambdagrader-tab') || 'exam'; } catch { /* ignore */ }
  showTab($(`.tabs [data-tab="${first}"]`) ? first : 'exam');

  // Hooks for automated tests.
  window.__omrApp = { get data() { return data; }, processFiles, session, ui, annotate: annotateResults, openReview, deleteResults, startRescan, imageFor };
})();
