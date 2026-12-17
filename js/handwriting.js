/*
 * Optional handwritten-name reading, to match sheets that carry no usable name.# number.
 *
 * Runs entirely in this browser: a small handwriting model (TrOCR, quantized) and its runtime are
 * vendored under vendor/, loaded only when the option is switched on, and the page's
 * Content-Security-Policy still allows no network requests beyond this site. Nothing leaves the
 * machine.
 *
 * Pipeline: cut the Name and Name.# lines out of the sheet (frame mm → pixels through the sheet's
 * homography), erase the printed rule, stretch the contrast so pencil reads like pen, trim to the
 * ink, read each line, then score the text against every roster name.
 */
(function (g) {
  'use strict';
  const PX = 8;                               // crop resolution, pixels per mm
  const NAME_BOX = [15, 150, 25, 36.3];       // x0, x1, y0, y1 in frame mm
  const ID_BOX = [18, 91, 37, 45.6];
  // How sure a match is. High: the best student scores this well and leads the runner-up by this
  // much (on a 290-sheet class ~89% of sheets, none wrong). Medium: a fair score with some lead.
  // Anything else is low. Every level still assigns the nearest student.
  const HIGH = { score: 0.6, lead: 0.15 }, MEDIUM = { score: 0.5, lead: 0.05 };

  let loading = null;

  /** Loads the model once (about 63 MB from this site, then cached by the browser). */
  function load() {
    if (!loading) {
      loading = (async () => {
        const base = new URL('vendor/', document.baseURI).href;
        const { pipeline, env, RawImage } = await import(base + 'transformers/transformers.min.js');
        env.allowRemoteModels = false;
        env.allowLocalModels = true;
        env.localModelPath = base + 'models/';
        env.backends.onnx.wasm.wasmPaths = base + 'transformers/';
        env.backends.onnx.wasm.numThreads = 1;
        const ocr = await pipeline('image-to-text', 'trocr-small-handwritten', { dtype: 'q8', device: 'wasm' });
        return { ocr, RawImage };
      })();
      loading.catch(() => { loading = null; });
    }
    return loading;
  }

  /** One handwritten line, cleaned up for the model, as a canvas; null if nothing is written. */
  function cropLine(img, H, box) {
    const [x0, x1, y0, y1] = box;
    const W = Math.round((x1 - x0) * PX), Hh = Math.round((y1 - y0) * PX);
    const px = new Float32Array(W * Hh);
    for (let y = 0; y < Hh; y++) {
      for (let x = 0; x < W; x++) {
        const [u, v] = g.OMR.apply(H, x0 + x / PX, y0 + y / PX);
        const ui = u | 0, vi = v | 0;
        px[y * W + x] = ui >= 0 && vi >= 0 && ui < img.w && vi < img.h ? img.data[vi * img.w + ui] : 255;
      }
    }
    const level = (p) => { const s = Float32Array.from(px).sort(); return s[Math.floor(s.length * p)]; };
    const paper = level(0.6);
    // The printed rule: rows dark across most of the width.
    for (let y = 0; y < Hh; y++) {
      let dark = 0;
      for (let x = 0; x < W; x++) if (px[y * W + x] < paper - 70) dark++;
      if (dark > W * 0.45) for (let yy = Math.max(0, y - 1); yy <= Math.min(Hh - 1, y + 1); yy++) px.fill(255, yy * W, yy * W + W);
    }
    const ink = level(0.003);
    if (paper - ink < 45) return null;
    for (let i = 0; i < px.length; i++) px[i] = Math.max(0, Math.min(255, ((px[i] - ink) / (paper - ink)) * 255 * 1.08));
    let bx0 = W, bx1 = -1, by0 = Hh, by1 = -1;
    for (let y = 0; y < Hh; y++) {
      for (let x = 0; x < W; x++) {
        if (px[y * W + x] >= 120) continue;
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
        if (y < by0) by0 = y; if (y > by1) by1 = y;
      }
    }
    if (bx1 < 0 || bx1 - bx0 < PX * 2) return null;
    const pad = Math.round(PX * 1.5);
    bx0 = Math.max(0, bx0 - pad); by0 = Math.max(0, by0 - pad);
    bx1 = Math.min(W - 1, bx1 + pad); by1 = Math.min(Hh - 1, by1 + pad);
    const cw = bx1 - bx0 + 1, ch = by1 - by0 + 1;
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext('2d');
    const out = ctx.createImageData(cw, ch);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const v = px[(y + by0) * W + x + bx0], i = (y * cw + x) * 4;
        out.data[i] = out.data[i + 1] = out.data[i + 2] = v;
        out.data[i + 3] = 255;
      }
    }
    ctx.putImageData(out, 0, 0);
    return c;
  }

  /**
   * Reads the Name and Name.# lines of an upright sheet image.
   * @param img  {w,h,data} grayscale, the image the homography H maps onto
   * @returns {Promise<{name:string, id:string}>}
   */
  async function read(img, H) {
    const { ocr, RawImage } = await load();
    // Hand over the pixels themselves: an image URL would be fetched, and the CSP forbids that.
    const pixels = (c) => new RawImage(c.getContext('2d').getImageData(0, 0, c.width, c.height).data, c.width, c.height, 4);
    const text = async (c) => (c ? String((await ocr(pixels(c)))[0].generated_text || '').trim().slice(0, 120) : '');
    return { name: await text(cropLine(img, H, NAME_BOX)), id: await text(cropLine(img, H, ID_BOX)) };
  }

  // ---------- matching ----------

  const letters = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');

  function lev(a, b) {
    if (!a) return b.length;
    if (!b) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
      prev = cur;
    }
    return prev[b.length];
  }
  const sim = (a, b) => (a && b ? 1 - lev(a, b) / Math.max(a.length, b.length) : 0);

  /** How well the handwriting fits one student, 0..1. Words are compared whole, so a short surname cannot hide inside garbage. */
  function score(hw, student) {
    const words = String(student.name || '').trim().split(/\s+/).map(letters).filter(Boolean);
    if (!words.length) return 0;
    const first = words[0];
    const lasts = [...new Set([words[words.length - 1], words.slice(1).join('')].filter(Boolean))];
    const toks = String(hw.name || '').split(/[\s_]+/).map(letters).filter(Boolean);
    const joined = toks.join('');
    const idWord = letters(String(hw.id || '').split(/[.\d,]/)[0]);
    const idNum = (String(hw.id || '').match(/\d+/) || [''])[0];
    const rosterId = String(student.id || '').match(/^([a-z][a-z'-]*)\.(\d+)$/i);
    const tokCands = toks.length > 1 ? [...toks, toks.slice(1).join('')] : toks;
    let sLast = 0;
    for (const last of lasts) {
      for (const t of tokCands) sLast = Math.max(sLast, sim(t, last));
      sLast = Math.max(sLast, sim(idWord, last));
    }
    if (rosterId) sLast = Math.max(sLast, sim(idWord, letters(rosterId[1])));
    let sFirst = 0;
    for (const t of toks.slice(0, 2)) sFirst = Math.max(sFirst, sim(t, first));
    let s = Math.max(sim(joined, words.join('')), 0.6 * sLast + 0.4 * sFirst);
    // The handwritten name.# agreeing with the roster's, number and all, settles it.
    if (rosterId && idNum && idNum === rosterId[2] && sim(idWord, letters(rosterId[1])) >= 0.6) s = Math.max(s, 0.95);
    return s;
  }

  /**
   * The nearest roster student to the handwriting, and how sure that is.
   * @returns {{student:object|null, confidence:'high'|'medium'|'low'|null, ranked:{student:object, score:number}[]}}
   *          student is null only when nothing was read or the roster is empty
   */
  function match(hw, roster) {
    if (!hw || (!hw.name && !hw.id) || !roster.length) return { student: null, confidence: null, ranked: [] };
    const ranked = roster.map((st) => ({ student: st, score: score(hw, st) })).sort((a, b) => b.score - a.score);
    const [best, next] = ranked;
    const lead = best.score - (next ? next.score : 0);
    const confidence = best.score >= HIGH.score && lead >= HIGH.lead ? 'high'
      : best.score >= MEDIUM.score && lead >= MEDIUM.lead ? 'medium' : 'low';
    return { student: best.student, confidence, ranked: ranked.slice(0, 3) };
  }

  g.Handwriting = { load, read, match, score, cropLine };
})(typeof window !== 'undefined' ? window : globalThis);
