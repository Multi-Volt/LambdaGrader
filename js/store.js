/* Persistence: the roster, exams and results live in this browser's localStorage. */
(function (g) {
  'use strict';
  const KEY = 'lambdagrader:v1';
  const LEGACY_KEYS = ['omrchecker-web:v1'];
  const MAX_STUDENTS = 400;
  /** Bump when the saved shape changes, and add a step to MIGRATIONS. */
  const SCHEMA = 2;

  function uid() {
    const b = new Uint8Array(6);
    (g.crypto || globalThis.crypto).getRandomValues(b);
    return Date.now().toString(36) + [...b].map((x) => x.toString(36).padStart(2, '0')).join('').slice(0, 8);
  }

  function defaultSettings() {
    // keepScans: 'stored' keeps scan images in IndexedDB until deleted, 'session' only until the tab closes.
    return { keepScans: 'stored', replaceDuplicates: false, handwriting: false };
  }

  function newExam(title) {
    return {
      id: uid(), name: title || 'Exam 1', title: title || 'Exam 1', numQuestions: 50, numChoices: 5, idDigits: 4,
      paper: 'letter', subtitle: '', className: '', headerRight: '', pageNum: '', showLogo: true, colors: {}, sizes: {}, keyText: '',
      multiScoring: 'exact', totalPoints: 0, handPoints: 0, results: [], created: new Date().toISOString(),
    };
  }

  // ---------- student IDs ----------
  // IDs are usually name.# ("smith.12"): a last name, a dot, and a number that
  // is NOT unique on its own. Plain numeric IDs ("1001") also work.

  const stripZeros = (d) => d.replace(/^0+(?=\d)/, '');

  function normalizeId(v) {
    return String(v ?? '').trim().toLowerCase().replace(/@.*$/, '').replace(/\s+/g, '').slice(0, 64);
  }

  /** The number a sheet can carry. */
  function idParts(student) {
    const m = String(student.id || '').match(/^([a-z][a-z'\-]*)\.(\d+)$/i);
    if (m) return { num: stripZeros(m[2]) };
    const digits = String(student.id || '').replace(/\D/g, '');
    return { num: digits ? stripZeros(digits) : '' };
  }

  /**
   * Give every student a permanent small integer key (1..1023). Personalised
   * sheets print it in the code strip, so it must not change once printed.
   */
  function assignKeys(roster) {
    const used = new Set();
    for (const st of roster) {
      if (Number.isInteger(st.key) && st.key > 0 && st.key <= 1023 && !used.has(st.key)) used.add(st.key);
      else st.key = 0;
    }
    let n = 1;
    for (const st of roster) {
      if (st.key) continue;
      while (used.has(n)) n++;
      st.key = n;
      used.add(n);
    }
    return roster;
  }

  function blank() {
    const exam = newExam();
    return { version: SCHEMA, roster: [], exams: [exam], activeExamId: exam.id, settings: defaultSettings() };
  }

  // ---------- validation ----------
  // Backups come from files, so every field is checked and coerced. Only known fields are kept.

  const str = (v, max = 500) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max);
  const num = (v, lo, hi, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  const safeId = (v) => (typeof v === 'string' && /^[a-z0-9]{1,40}$/i.test(v) ? v : uid());
  const isoDate = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v.slice(0, 40) : '');
  const ANSWER = /^[A-H]*$/;
  const COLOR = /^#[0-9a-f]{6}$/i;

  function cleanStudent(s) {
    return { key: s.key, id: normalizeId(s.id), name: str(s.name, 120), section: str(s.section, 60) };
  }

  function cleanResult(r) {
    const out = {
      id: safeId(r.id),
      source: str(r.source, 200),
      num: str(r.num, 12).replace(/[^\d?]/g, ''),
      sheetKey: num(r.sheetKey, 0, 1023, 0) | 0,
      answers: Array.isArray(r.answers) ? r.answers.slice(0, 255).map((a) => (typeof a === 'string' && ANSWER.test(a) ? a : '')) : [],
      flags: Array.isArray(r.flags) ? r.flags.filter((f) => f && typeof f === 'object').slice(0, 300)
        .map((f) => ({ q: num(f.q, 0, 255, 0) | 0, type: str(f.type, 20) })) : [],
      warnings: Array.isArray(r.warnings) ? r.warnings.slice(0, 20).map((w) => str(w, 300)) : [],
      threshold: num(r.threshold, 0, 1, 0.45),
      scannedAt: isoDate(r.scannedAt),
    };
    if (r.hw && typeof r.hw === 'object') out.hw = { name: str(r.hw.name, 120), id: str(r.hw.id, 120) };
    if (typeof r.pageHash === 'string' && /^[0-9a-f]{32}$/.test(r.pageHash)) out.pageHash = r.pageHash;
    if (r.edited) out.edited = true;
    if (r.idEdited) out.idEdited = true;
    if (r.manual && Number.isInteger(r.studentKey)) { out.manual = true; out.studentKey = r.studentKey; }
    if (r.hold && typeof r.hold === 'object') out.hold = { note: str(r.hold.note, 300), at: isoDate(r.hold.at) };
    if (r.hand != null && r.hand !== '' && Number.isFinite(Number(r.hand))) out.hand = num(r.hand, -1e4, 1e4, 0);
    return out;
  }

  function cleanExam(e) {
    const d = newExam();
    const colors = {}, sizes = {};
    for (const [k, v] of Object.entries(e.colors && typeof e.colors === 'object' ? e.colors : {})) if (COLOR.test(v)) colors[str(k, 20)] = v;
    for (const [k, v] of Object.entries(e.sizes && typeof e.sizes === 'object' ? e.sizes : {})) if (Number(v) > 0) sizes[str(k, 20)] = num(v, 6, 72, 10);
    return {
      id: safeId(e.id),
      // Exams saved before the internal name existed take it from their printed title.
      name: str(e.name, 120) || str(e.title || 'Exam', 120).replace(/\{[^{}|]+\|([^{}]*)\}/g, '$1'),
      title: str(e.title ?? d.title, 120), subtitle: str(e.subtitle, 160), className: str(e.className, 24),
      headerRight: str(e.headerRight, 48), pageNum: str(e.pageNum, 8), showLogo: e.showLogo !== false, colors, sizes,
      numQuestions: num(e.numQuestions, 1, 255, d.numQuestions) | 0,
      numChoices: num(e.numChoices, 2, 8, d.numChoices) | 0,
      choiceSpec: str(e.choiceSpec, 120),
      idDigits: num(e.idDigits, 0, 10, d.idDigits) | 0,
      paper: e.paper === 'a4' ? 'a4' : 'letter',
      keyText: str(e.keyText, 20000),
      multiScoring: e.multiScoring === 'partial' ? 'partial' : 'exact',
      totalPoints: num(e.totalPoints, 0, 1e5, 0),
      handPoints: num(e.handPoints, 0, 1e5, 0),
      results: Array.isArray(e.results) ? e.results.filter((r) => r && typeof r === 'object').slice(0, 5000).map(cleanResult) : [],
      created: isoDate(e.created) || new Date().toISOString(),
    };
  }

  /**
   * Each step upgrades saved data from version i+1 to i+2. Steps only add or rename
   * fields, so old backups always load. Never edit a step after it ships.
   */
  const MIGRATIONS = [
    // 1 -> 2: results saved before name.# support stored the bubbled digits as studentId.
    (d) => {
      for (const e of d.exams || []) for (const r of (e && e.results) || []) {
        if (r && r.num === undefined) r.num = stripZeros(String(r.studentId || ''));
      }
    },
  ];

  function sanitize(d) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.exams) || !Array.isArray(d.roster)) throw new Error('This file is not a LambdaGrader backup.');
    const from = Number.isInteger(d.version) && d.version > 0 ? d.version : 1;
    if (from > SCHEMA) throw new Error(`This backup was made by a newer version of LambdaGrader (data version ${from}). Update the app to restore it.`);
    for (let v = from; v < SCHEMA; v++) MIGRATIONS[v - 1](d);
    const out = {
      version: SCHEMA,
      roster: assignKeys(d.roster.filter((s) => s && typeof s === 'object' && typeof s.name === 'string').slice(0, MAX_STUDENTS).map(cleanStudent)),
      exams: d.exams.filter((e) => e && typeof e === 'object').slice(0, 200).map(cleanExam),
      settings: Object.assign(defaultSettings(), {
        keepScans: d.settings && d.settings.keepScans === 'session' ? 'session' : 'stored',
        replaceDuplicates: !!(d.settings && d.settings.replaceDuplicates),
        handwriting: !!(d.settings && d.settings.handwriting),
      }),
    };
    if (!out.exams.length) out.exams.push(newExam());
    out.activeExamId = out.exams.some((e) => e.id === d.activeExamId) ? d.activeExamId : out.exams[0].id;
    return out;
  }

  function load() {
    try {
      let raw = localStorage.getItem(KEY);
      for (const k of LEGACY_KEYS) if (!raw) raw = localStorage.getItem(k);
      if (raw) return sanitize(JSON.parse(raw));
    } catch (e) {
      console.warn('Could not load saved data', e);
    }
    return blank();
  }

  let saveTimer = null;
  let pending = null;
  let lastError = null;
  function save(data, immediate) {
    clearTimeout(saveTimer);
    const run = () => {
      pending = null;
      try {
        localStorage.setItem(KEY, JSON.stringify(data));
        lastError = null;
      } catch (e) {
        lastError = e;
        console.error(e);
        g.dispatchEvent(new CustomEvent('store-error', { detail: e }));
      }
    };
    pending = run;
    if (immediate) run(); else saveTimer = setTimeout(run, 250);
  }
  // A change made just before the tab closes or reloads is written right away.
  if (g.addEventListener) {
    g.addEventListener('pagehide', () => { clearTimeout(saveTimer); if (pending) pending(); });
    g.addEventListener('visibilitychange', () => { if (g.document && g.document.visibilityState === 'hidden' && pending) { clearTimeout(saveTimer); pending(); } });
  }

  function bytesUsed() {
    try { return (localStorage.getItem(KEY) || '').length * 2; } catch { return 0; }
  }

  function wipe() {
    clearTimeout(saveTimer);
    pending = null;
    try {
      localStorage.removeItem(KEY);
      for (const k of LEGACY_KEYS) localStorage.removeItem(k);
      sessionStorage.clear();
    } catch { /* ignore */ }
  }

  g.Store = {
    load, save, wipe, sanitize, newExam, blank, uid, bytesUsed, MAX_STUDENTS, SCHEMA, MIGRATIONS,
    normalizeId, idParts, assignKeys, stripZeros, get lastError() { return lastError; } };
})(typeof window !== 'undefined' ? window : globalThis);
