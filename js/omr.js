/*
 * Optical mark recognition for sheets produced by sheet.js.
 *
 * Pipeline: grayscale → adaptive threshold → locate the 4 corner squares →
 * perspective transform (frame mm → pixels) → read the layout code → measure
 * how dark the inside of every bubble is → choose marks with a per-page
 * threshold.
 */
(function (g) {
  'use strict';
  const L = g.Layout;

  function toGray(imageData) {
    const { width: w, height: h, data } = imageData;
    const out = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; i < out.length; i++, j += 4) {
      out[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    }
    return { w, h, data: out };
  }

  function rotate180(gray) {
    const out = new Uint8ClampedArray(gray.data.length);
    for (let i = 0, n = out.length; i < n; i++) out[i] = gray.data[n - 1 - i];
    return { w: gray.w, h: gray.h, data: out };
  }

  // ---------- perspective transform ----------

  function solve(A, b) {
    const n = b.length;
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]];
      [b[c], b[p]] = [b[p], b[c]];
      if (Math.abs(A[c][c]) < 1e-12) return null;
      for (let r = c + 1; r < n; r++) {
        const f = A[r][c] / A[c][c];
        for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    const x = new Array(n);
    for (let r = n - 1; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
      x[r] = s / A[r][r];
    }
    return x;
  }

  /** Homography mapping src[i] → dst[i] (4 point pairs). */
  function homography(src, dst) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i], [u, v] = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const h = solve(A, b);
    return h && [...h, 1];
  }

  function apply(H, x, y) {
    const d = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / d, (H[3] * x + H[4] * y + H[5]) / d];
  }

  // ---------- corner squares ----------

  function adaptiveBinary(gray) {
    const { w, h, data } = gray;
    const W = w + 1;
    const ii = new Float64Array(W * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += data[y * w + x];
        ii[(y + 1) * W + x + 1] = ii[y * W + x + 1] + row;
      }
    }
    const R = Math.max(8, Math.round(Math.min(w, h) * 0.06));
    const bin = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - R), y1 = Math.min(h, y + R + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - R), x1 = Math.min(w, x + R + 1);
        const sum = ii[y1 * W + x1] - ii[y0 * W + x1] - ii[y1 * W + x0] + ii[y0 * W + x0];
        const mean = sum / ((y1 - y0) * (x1 - x0));
        const p = data[y * w + x];
        if (p < mean * 0.72 && p < 200) bin[y * w + x] = 1;
      }
    }
    return bin;
  }

  function findSquareIn(gray, bin, labels, rx0, ry0, rx1, ry1, cornerX, cornerY) {
    const { w, data } = gray;
    const minSide = w * 0.015, maxSide = w * 0.09;
    const stack = [];
    const cands = [];
    for (let y = ry0; y < ry1; y++) {
      for (let x = rx0; x < rx1; x++) {
        const i0 = y * w + x;
        if (!bin[i0] || labels[i0]) continue;
        labels[i0] = 1;
        stack.push(i0);
        let n = 0, sx = 0, sy = 0, sg = 0, minx = x, maxx = x, miny = y, maxy = y;
        while (stack.length) {
          const i = stack.pop();
          const px = i % w, py = (i - px) / w;
          n++; sx += px; sy += py; sg += data[i];
          if (px < minx) minx = px; if (px > maxx) maxx = px;
          if (py < miny) miny = py; if (py > maxy) maxy = py;
          if (px > rx0 && bin[i - 1] && !labels[i - 1]) { labels[i - 1] = 1; stack.push(i - 1); }
          if (px < rx1 - 1 && bin[i + 1] && !labels[i + 1]) { labels[i + 1] = 1; stack.push(i + 1); }
          if (py > ry0 && bin[i - w] && !labels[i - w]) { labels[i - w] = 1; stack.push(i - w); }
          if (py < ry1 - 1 && bin[i + w] && !labels[i + w]) { labels[i + w] = 1; stack.push(i + w); }
        }
        const bw = maxx - minx + 1, bh = maxy - miny + 1;
        const side = Math.max(bw, bh);
        if (side < minSide || side > maxSide) continue;
        // Scanners often blank a few mm along the paper edge ("edge erase"), cutting
        // off the outer part of a corner square. Accept a square clipped like that and
        // place its centre from the inner edges, which are intact.
        if (Math.min(bw, bh) / side < 0.45) continue;
        if (n / (bw * bh) < 0.8) continue;
        let cx = sx / n, cy = sy / n;
        if (bw / side < 0.85) cx = cornerX > rx0 ? minx + (side - 1) / 2 : maxx - (side - 1) / 2;
        if (bh / side < 0.85) cy = cornerY > ry0 ? miny + (side - 1) / 2 : maxy - (side - 1) / 2;
        const dist = Math.hypot(cx - cornerX, cy - cornerY);
        // Prefer big squares; break ties toward the page corner.
        cands.push({ x: cx, y: cy, n, side, gray: sg / n, score: n - dist * 0.01 });
      }
    }
    // Keep a few; findFiducials picks the set that forms a consistent rectangle,
    // so a big dark blob (a smudge, a button) cannot beat the real square.
    return cands.sort((a, b) => b.score - a.score).slice(0, 6);
  }

  function findFiducials(gray) {
    const { w, h } = gray;
    const bin = adaptiveBinary(gray);
    const labels = new Uint8Array(w * h);
    const rw = Math.round(w * 0.36), rh = Math.round(h * 0.3);
    const cands = [
      findSquareIn(gray, bin, labels, 0, 0, rw, rh, 0, 0),
      findSquareIn(gray, bin, labels, w - rw, 0, w, rh, w, 0),
      findSquareIn(gray, bin, labels, 0, h - rh, rw, h, 0, h),
      findSquareIn(gray, bin, labels, w - rw, h - rh, w, h, w, h),
    ];
    const empty = cands.filter((c) => !c.length).length;
    if (empty > 1) return null;
    const expected = L.FRAME_H / L.FRAME_W;
    let found = null, bestCost = Infinity;
    const tryQuad = (tl, tr, bl, br, penalty) => {
      const top = Math.hypot(tr.x - tl.x, tr.y - tl.y);
      const bottom = Math.hypot(br.x - bl.x, br.y - bl.y);
      const left = Math.hypot(bl.x - tl.x, bl.y - tl.y);
      const right = Math.hypot(br.x - tr.x, br.y - tr.y);
      const ratio = (left + right) / (top + bottom);
      if (ratio < expected * 0.8 || ratio > expected * 1.25) return;
      if (Math.min(top, bottom) / Math.max(top, bottom) < 0.75) return;
      const sides = [tl, tr, bl, br].map((c) => c.side);
      const sizeSpread = Math.max(...sides) / Math.min(...sides) - 1;
      const skew = Math.hypot(tl.x + br.x - tr.x - bl.x, tl.y + br.y - tr.y - bl.y) / (top + bottom);
      const cost = sizeSpread + skew + Math.abs(ratio / expected - 1) + penalty;
      if (cost < bestCost) { bestCost = cost; found = [tl, tr, bl, br]; }
    };
    if (!empty) {
      for (const tl of cands[0]) for (const tr of cands[1]) for (const bl of cands[2]) for (const br of cands[3]) tryQuad(tl, tr, bl, br, 0);
    } else {
      // One corner square is cut off or hidden: rebuild it from the other three (a parallelogram
      // guess, so slightly less exact than seeing it) and report that.
      const m = cands.findIndex((c) => !c.length);
      const [A, B, C, D] = [0, 1, 2, 3].map((i) => (i === m ? [null] : cands[i]));
      for (const tl of A) for (const tr of B) for (const bl of C) for (const br of D) {
        const q = [tl, tr, bl, br];
        const have = q.filter(Boolean);
        const synth = {
          side: have.reduce((t, c) => t + c.side, 0) / 3, gray: have.reduce((t, c) => t + c.gray, 0) / 3, n: 0, synthetic: true,
        };
        const [p, o1, o2] = m === 0 ? [br, tr, bl] : m === 1 ? [bl, tl, br] : m === 2 ? [tr, tl, br] : [tl, tr, bl];
        synth.x = o1.x + o2.x - p.x;
        synth.y = o1.y + o2.y - p.y;
        q[m] = synth;
        tryQuad(q[0], q[1], q[2], q[3], 0.2);
      }
    }
    return found;
  }

  // ---------- sampling ----------

  function sampleGray(gray, x, y) {
    const { w, h, data } = gray;
    if (x < 0 || y < 0 || x > w - 2 || y > h - 2) return 255;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
    const a = data[i] + (data[i + 1] - data[i]) * fx;
    const b = data[i + w] + (data[i + w + 1] - data[i + w]) * fx;
    return a + (b - a) * fy;
  }

  // Offsets (mm) of sample points inside a disc of the given radius.
  function discOffsets(radius, step) {
    const pts = [];
    for (let dy = -radius; dy <= radius + 1e-9; dy += step)
      for (let dx = -radius; dx <= radius + 1e-9; dx += step)
        if (dx * dx + dy * dy <= radius * radius) pts.push([dx, dy]);
    return pts;
  }
  const BUBBLE_PTS = discOffsets(L.BUBBLE_R * 0.62, 0.22);
  const CODE_PTS = discOffsets(L.CODE_SIZE * 0.3, 0.3);       // original 17-bit code
  const CODE2_PTS = discOffsets(L.CODE2_SIZE * 0.3, 0.2);
  const REF_PTS = discOffsets(0.8, 0.4);

  /**
   * How dark the inside of a bubble is (0 = paper, 1 = corner-square black).
   * Uses the level that 40% of the samples are darker than, rather than the
   * mean. The printed letter covers well under 40% of the inside, so it does
   * not count, while a real mark covering about half the bubble or more does.
   */
  function darkness(gray, H, pts, cx, cy, white, black) {
    const vals = new Float32Array(pts.length);
    for (let i = 0; i < pts.length; i++) {
      const [u, v] = apply(H, cx + pts[i][0], cy + pts[i][1]);
      vals[i] = sampleGray(gray, u, v);
    }
    vals.sort();
    const g = vals[Math.floor(vals.length * 0.4)];
    return Math.max(0, Math.min(1, (white - g) / Math.max(20, white - black)));
  }

  function whiteLevel(gray, fid) {
    const xs = fid.map((f) => f.x), ys = fid.map((f) => f.y);
    const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(gray.w, Math.ceil(Math.max(...xs)));
    const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(gray.h, Math.ceil(Math.max(...ys)));
    const hist = new Uint32Array(256);
    let n = 0;
    for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) { hist[gray.data[y * gray.w + x]]++; n++; }
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.9) return v; }
    return 255;
  }

  // ---------- error-corrected code rows ----------

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const median = (a) => { const v = a.slice().sort((x, y) => x - y); return v[(v.length - 1) >> 1]; };

  /** Median gray of a small disc, or null if any part of it is outside the image. */
  function discGray(img, H, pts, cx, cy) {
    const vals = [];
    for (const [dx, dy] of pts) {
      const [u, v] = apply(H, cx + dx, cy + dy);
      if (!(u >= 1 && v >= 1 && u <= img.w - 3 && v <= img.h - 3)) return null;
      vals.push(sampleGray(img, u, v));
    }
    return median(vals);
  }

  /**
   * How ink-like each square of a code row is, judged against the paper right next to it (above or
   * below the row and in the gaps between squares) so uneven lighting, shadows and fading cancel out.
   * `warp` bends the row: x/y offsets (mm) as a constant, a tilt and a bow along the row.
   */
  function codeSoft(img, H, positions, outward, warp, inkLevel) {
    const n = positions.length, r = new Float32Array(n), valid = new Uint8Array(n);
    const c0 = (positions[0].x + positions[n - 1].x) / 2, half = (positions[n - 1].x - positions[0].x) / 2;
    const gap = L.CODE2_DX / 2;
    for (let i = 0; i < n; i++) {
      const u = (positions[i].x - c0) / half;
      const cx = positions[i].x + warp.a + warp.b * u + warp.c * (u * u - 1 / 3);
      const cy = positions[i].y + warp.d + warp.e * u;
      const m = discGray(img, H, CODE2_PTS, cx, cy);
      if (m === null) continue;
      const refs = [discGray(img, H, REF_PTS, cx, cy + outward * 3.4), discGray(img, H, [[0, 0]], cx - gap, cy), discGray(img, H, [[0, 0]], cx + gap, cy)].filter((v) => v !== null);
      if (!refs.length) continue;
      valid[i] = 1;
      r[i] = m / Math.max(40, median(refs));
    }
    const seen = Array.from(r).filter((_, i) => valid[i]);
    const p10 = percentile(seen, 0.1);
    const lo = p10 > 0.8 ? inkLevel : Math.max(0.03, Math.min(0.6, p10));
    const s = r.map((v, i) => (valid[i] ? clamp01((1 - v) / (1 - lo)) : 0));
    return { s, valid, nvalid: seen.length };
  }

  const WARP_STEP = { a: 0.6, b: 0.6, c: 0.5, d: 0.6, e: 0.5 };

  /**
   * Read one error-correcting code row. Starts from the row where the corner squares say it is,
   * then nudges its position, tilt and bow (a warped or stretched page) while the decode keeps
   * getting cleaner. Accepts only a clear winner: a close fit with no near-miss rival.
   * @returns {{value, cost, margin, nvalid, ok:boolean}|null}
   */
  function readCodeRow(img, H, positions, outward, kind, inkLevel) {
    const entries = [];
    let nvalid = 0;
    const evalWarp = (warp) => {
      const soft = codeSoft(img, H, positions, outward, warp, inkLevel);
      if (soft.nvalid < 22) return Infinity;
      const top = L.softDecode(kind, soft.s, soft.valid, 3);
      for (const t of top) entries.push({ index: t.index, cost: t.cost, nvalid: soft.nvalid });
      return top[0].cost;
    };
    const confident = () => {
      entries.sort((x, y) => x.cost - y.cost);
      const best = entries[0];
      if (!best) return null;
      let second = Infinity;
      for (const e of entries) if (e.index !== best.index) { second = e.cost; break; }
      const margin = second - best.cost;
      return { index: best.index, cost: best.cost, margin: Number.isFinite(margin) ? margin : 99, nvalid: best.nvalid, ok: best.cost <= 0.085 * best.nvalid && margin >= 1.0 };
    };
    let warp = { a: 0, b: 0, c: 0, d: 0, e: 0 };
    let cost = evalWarp(warp);
    let res = confident();
    if (res && res.ok && res.cost <= 0.04 * res.nvalid && res.margin >= 3) return finish(res);
    for (let round = 0; round < 4; round++) {
      let moved = false;
      for (const k of ['a', 'd', 'b', 'e', 'c']) {
        for (const sign of [-1, 1]) {
          const w = Object.assign({}, warp, { [k]: warp[k] + sign * WARP_STEP[k] });
          if (Math.abs(w[k]) > 2.4) continue;
          const c = evalWarp(w);
          if (c < cost - 1e-6) { cost = c; warp = w; moved = true; }
        }
      }
      if (!moved) break;
    }
    res = confident();
    return res && finish(res);

    function finish(r) {
      return { value: L.codebook(kind).values[r.index], cost: r.cost, margin: r.margin, nvalid: r.nvalid, ok: r.ok };
    }
  }

  function percentile(values, p) {
    const v = values.slice().sort((a, b) => a - b);
    return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * p))] : 0;
  }

  function otsu(values) {
    const bins = 100, hist = new Array(bins).fill(0);
    for (const v of values) hist[Math.min(bins - 1, Math.floor(v * bins))]++;
    const total = values.length;
    let sum = 0;
    for (let i = 0; i < bins; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, t = 40;
    for (let i = 0; i < bins; i++) {
      wB += hist[i];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += i * hist[i];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; t = i; }
    }
    return (t + 1) / bins;
  }

  /**
   * Decide which bubbles in one group are marked.
   * @returns {{marked:number[], flag:string|null}}
   */
  function decide(fills, T, allowMany) {
    const order = fills.map((f, i) => i).sort((a, b) => fills[b] - fills[a]);
    let marked = order.filter((i) => fills[i] >= T);
    let flag = null;
    if (marked.length > 1 && !allowMany) {
      const top = fills[order[0]], second = fills[order[1]];
      if (top - second >= 0.3 && second < T + 0.15) {
        marked = [order[0]];
        flag = 'erasure';
      } else {
        flag = 'multiple';
      }
    }
    if (!flag && fills.some((f) => Math.abs(f - T) < 0.07)) flag = 'faint';
    return { marked: marked.sort((a, b) => a - b), flag };
  }

  /**
   * Turn per-bubble fill values into answers / ID given a threshold.
   * @param multi  Set of 1-based question numbers where several marks are expected
   *               ("select all that apply"), so extra marks are kept and not flagged.
   */
  function interpret(read, T, multi) {
    const answers = [], flags = [];
    read.qFills.forEach((fills, q) => {
      const { marked, flag } = decide(fills, T, multi && multi.has(q + 1));
      answers.push(marked.map((i) => L.LETTERS[i]).join(''));
      if (flag) flags.push({ q: q + 1, type: flag });
    });
    let id = '';
    let idProblem = false;
    for (const fills of read.idFills) {
      const { marked } = decide(fills, T);
      if (marked.length === 1) id += String(marked[0]);
      else if (marked.length > 1) { id += '?'; idProblem = true; }
    }
    return { answers, flags, studentId: id, idProblem };
  }


  // ---------- bubble grid alignment ----------
  // Sheets from the built-in generator match Layout exactly. Sheets from another
  // template (same corner squares and code row, different bubble positions) are
  // handled by finding the grid from the printed bubble outlines themselves.

  const RING_PTS = [], OUT_PTS = [];
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    RING_PTS.push([c * L.BUBBLE_R, s * L.BUBBLE_R]);
    OUT_PTS.push([c * (L.BUBBLE_R + 0.8), s * (L.BUBBLE_R + 0.8)]);
  }
  const GRID_ACCEPT = 0.3;   // mean outline contrast (0..1) that counts as "grid is aligned"

  /** Dark outline at the bubble radius with paper just outside it: 0..1. Filled or empty bubbles both score. */
  function ringContrast(img, H, cx, cy, span) {
    let ring = 0, out = 0;
    for (let k = 0; k < 16; k++) {
      const [u, v] = apply(H, cx + RING_PTS[k][0], cy + RING_PTS[k][1]);
      ring += sampleGray(img, u, v);
      const [u2, v2] = apply(H, cx + OUT_PTS[k][0], cy + OUT_PTS[k][1]);
      out += sampleGray(img, u2, v2);
    }
    return Math.max(0, Math.min(1, (out - ring) / 16 / span));
  }

  function gridScore(img, H, layout, span, maxRows) {
    const qs = layout.questions;
    const step = Math.max(1, Math.ceil(qs.length / maxRows));
    let sum = 0, n = 0;
    for (let i = 0; i < qs.length; i += step) {
      for (const b of qs[i].bubbles) { sum += ringContrast(img, H, b.x, b.y, span); n++; }
    }
    return n ? sum / n : 0;
  }

  /** Find {qTop,qPitch,groupGap,dx,xShift} that put the layout's bubbles on the printed outlines. */
  function findGrid(img, H, cfg, white, black) {
    const span = Math.max(40, white - black) * 0.5;
    const base = L.build(cfg);
    const xs = [...new Set(base.questions.flatMap((q) => q.bubbles.map((b) => Math.round(b.x * 4) / 4)))].sort((a, b) => a - b);
    const slots = xs.length > 12 ? xs.filter((_, i) => i % Math.ceil(xs.length / 12) === 0) : xs;
    // 1. Vertical profile: outline evidence at each height, allowing some sideways slack.
    const y0 = 20, ys = 0.25, ny = Math.floor((L.FRAME_H - 8 - y0) / ys);
    const prof = new Float32Array(ny);
    for (let j = 0; j < ny; j++) {
      let t = 0;
      for (const x of slots) {
        let m = 0;
        for (let ox = -2.5; ox <= 2.5; ox += 0.5) m = Math.max(m, ringContrast(img, H, x + ox, y0 + j * ys, span));
        t += m;
      }
      prof[j] = t / slots.length;
    }
    const at = (y) => { const j = Math.round((y - y0) / ys); return j >= 0 && j < ny ? prof[j] : 0; };
    const rows = base.rows;
    let best = null;
    for (let top = 30; top <= 170; top += 0.5) {
      for (let pitch = 4; pitch <= 7; pitch += 0.1) {
        for (let gap = 0; gap <= 4; gap += 0.25) {
          let t = 0;
          for (let r = 0; r < rows; r++) t += at(top + r * pitch + Math.floor(r / 5) * gap);
          t /= rows;
          if (!best || t > best.t) best = { t, qTop: top, qPitch: pitch, groupGap: gap };
        }
      }
    }
    if (!best || best.t < 0.1) return null;
    let g = { qTop: best.qTop, qPitch: best.qPitch, groupGap: best.groupGap, dx: L.DEFAULT_GRID.dx, xShift: 0 };
    // 2. Sideways: shift and bubble spacing against the rows found.
    let bs = -1;
    for (let sh = -8; sh <= 8; sh += 0.25) {
      for (let dx = 4.4; dx <= 5.8; dx += 0.1) {
        const sc = gridScore(img, H, L.build(cfg, Object.assign({}, g, { xShift: sh, dx })), span, 6);
        if (sc > bs) { bs = sc; g.xShift = sh; g.dx = dx; }
      }
    }
    // 3. Fine tune the rows with real samples.
    const c0 = Object.assign({}, g);
    bs = -1;
    for (let a = -0.6; a <= 0.6; a += 0.2) for (let b = -0.1; b <= 0.1; b += 0.05) for (let c = -0.3; c <= 0.3; c += 0.1) {
      const t = Object.assign({}, c0, { qTop: c0.qTop + a, qPitch: c0.qPitch + b, groupGap: Math.max(0, c0.groupGap + c) });
      const sc = gridScore(img, H, L.build(cfg, t), span, 40);
      if (sc > bs) { bs = sc; g = t; }
    }
    return { grid: g, score: bs };
  }

  /** Pick the bubble grid: built-in layout, a previously learned one (hint), or search. */
  function chooseGrid(img, H, cfg, white, black, hint) {
    const span = Math.max(40, white - black) * 0.5;
    const tries = [{ grid: null, custom: false }];
    if (hint) tries.push({ grid: hint, custom: true });
    let bestTry = null;
    for (const t of tries) {
      t.score = gridScore(img, H, L.build(cfg, t.grid), span, 40);
      if (t.score >= GRID_ACCEPT) return t;
      if (!bestTry || t.score > bestTry.score) bestTry = t;
    }
    const f = findGrid(img, H, cfg, white, black);
    if (f && f.score >= GRID_ACCEPT && f.score > bestTry.score + 0.1) return { grid: f.grid, custom: true, score: f.score };
    return Object.assign(bestTry, { poor: true });
  }

  /**
   * Read a sheet image.
   * @param gray   {w,h,data} grayscale image
   * @param fallbackCfg  exam configuration to use if the layout code cannot be read
   */
  function readSheet(gray, fallbackCfg, gridHint) {
    const attempt = (img, rotated) => {
      const fid = findFiducials(img);
      if (!fid) return null;
      const H = homography(L.fiducials, fid.map((f) => [f.x, f.y]));
      if (!H) return null;
      const white = whiteLevel(img, fid);
      const black = fid.reduce((s, f) => s + f.gray, 0) / 4;
      const ink = Math.max(0.03, Math.min(0.6, black / Math.max(40, white)));
      const top = Array.from({ length: L.CODE2_BITS }, (_, i) => ({ x: L.CODE2_X0 + i * L.CODE2_DX, y: 0 }));
      const v2 = readCodeRow(img, H, top, -1, 'config', ink);
      return { img, rotated, fid, H, white, black, ink, v2: v2 && v2.ok ? v2 : null, v2raw: v2, upright: 0, cfg: null };
    };
    // The original 17-bit code, for sheets printed before the error-correcting one.
    const legacy = (r) => {
      const bits = [], below = [], clear = [];
      for (let i = 0; i < L.CODE_BITS; i++) {
        const x = L.CODE_X0 + i * L.CODE_DX;
        const d = darkness(r.img, r.H, CODE_PTS, x, 0, r.white, r.black);
        bits.push(d > 0.5 ? 1 : 0);
        clear.push(Math.abs(d - 0.5) > 0.2);
        below.push(darkness(r.img, r.H, CODE_PTS, x, L.FRAME_H, r.white, r.black) > 0.5 ? 1 : 0);
      }
      // Code squares along the top edge and nothing at the same spots on the bottom
      // edge means upright. A decode that merely passes parity is not proof of that.
      r.upright = bits.reduce((a, b) => a + b, 0) - below.reduce((a, b) => a + b, 0);
      r.cfg = clear.every(Boolean) ? L.decodeCode(bits) : null;
      r.legacy = true;
    };

    // How well the bubbles of the decoded (or else the exam's) layout sit on printed outlines.
    const bubbleFit = (x) => {
      if (x.fit !== undefined) return x.fit;
      const span = Math.max(40, x.white - x.black) * 0.5;
      let best = 0;
      for (const cfg of [x.cfg, fallbackCfg]) {
        if (!cfg) continue;
        for (const grid of [null, gridHint]) {
          const sc = gridScore(x.img, x.H, L.build(cfg, grid), span, 40);
          if (sc > best) { best = sc; x.fitCfg = cfg; }
        }
      }
      return (x.fit = best);
    };

    // An upside-down sheet's student strip, slid along by the warp search, can come close enough to
    // some layout word to pass. So unless the first read is clean, read the other way up as well
    // and keep the cleaner of the two.
    const clean = (x) => x && x.v2 && x.v2.cost <= 0.04 * x.v2.nvalid && x.v2.margin >= 3;
    const perBit = (x) => x.v2.cost / x.v2.nvalid;
    const r1 = attempt(gray, false);
    let r = r1;
    if (!clean(r)) {
      const r2 = attempt(rotate180(gray), true);
      if (r2 && r2.v2) {
        if (!r || !r.v2 || perBit(r2) < perBit(r)) r = r2;
      } else if (!r || !r.v2) {
        if (r) legacy(r);
        if (r2) legacy(r2);
        if (!r || r.upright <= 0 || !r.cfg) {
          if (r2 && (!r || r2.upright > r.upright || (r2.upright === r.upright && !r.cfg && r2.cfg))) r = r2;
        }
        // The old code can pass its parity check by chance, e.g. an upside-down sheet's student
        // strip read as a layout code. Let the printed bubble outlines say which way up it is.
        if (r1 && r2) {
          const other = r === r2 ? r1 : r2;
          if (bubbleFit(other) >= GRID_ACCEPT && bubbleFit(other) > bubbleFit(r) + 0.15) r = other;
          // A chance decode that the bubbles disagree with is no layout code at all.
          if (r.cfg && r.fitCfg === fallbackCfg && r.fit >= GRID_ACCEPT) r.cfg = null;
        }
      }
    }
    if (!r) throw new Error('Could not find the four black corner squares. Make sure the whole sheet is visible and upright.');
    if (r.v2) r.cfg = r.v2.value;
    const warnings = [];
    if (r.fid.some((f) => f.synthetic)) warnings.push('One corner square was cut off or hidden; its position was estimated, so check the answers near that corner.');
    let cfg = r.cfg;
    if (!cfg) {
      if (!fallbackCfg) throw new Error('Could not read the layout code along the top edge of the sheet.');
      cfg = fallbackCfg;
      warnings.push('Layout code unreadable or too damaged to trust; used the exam settings instead.');
    }
    // Per-question choice counts are not in the layout code; take them from the exam settings.
    if (fallbackCfg && fallbackCfg.qChoices && !cfg.qChoices && cfg.numQuestions === fallbackCfg.numQuestions && cfg.numChoices === fallbackCfg.numChoices) {
      cfg = Object.assign({}, cfg, { qChoices: fallbackCfg.qChoices });
    }
    const { img, H, white, black } = r;
    const gridPick = chooseGrid(img, H, cfg, white, black, gridHint);
    if (gridPick.poor) warnings.push('Could not line up the answer bubbles with this sheet; answers may be wrong.');
    const layout = L.build(cfg, gridPick.grid);
    const qFills = layout.questions.map((q) => q.bubbles.map((b) => darkness(img, H, BUBBLE_PTS, b.x, b.y, white, black)));
    const idFills = layout.id.map((c) => c.bubbles.map((b) => darkness(img, H, BUBBLE_PTS, b.x, b.y, white, black)));
    // Subtract the blank level (printed letter/digit + paper tone) measured on this page.
    // For each answer letter, most questions leave it blank, so a low percentile over
    // the questions is that letter's empty-bubble darkness.
    const adjust = (v, base) => Math.max(0, (v - base) / (1 - base));
    if (qFills.length >= 8) {
      for (let i = 0; i < cfg.numChoices; i++) {
        const base = Math.min(0.35, percentile(qFills.map((f) => f[i]).filter((v) => v !== undefined), 0.3));
        qFills.forEach((f) => { if (i < f.length) f[i] = adjust(f[i], base); });
      }
    }
    const idBase = Math.min(0.35, percentile(idFills.flat(), 0.3));
    idFills.forEach((col) => col.forEach((v, d) => { col[d] = adjust(v, idBase); }));
    // Student key: the error-corrected strip, or the original 12-bit one on sheets that used the old code.
    let key = null;
    const kr = readCodeRow(img, H, layout.keyStrip, 1, 'key', r.ink);
    if (kr && kr.ok) key = kr.value;
    else if (r.legacy && r.cfg) {
      key = L.decodeKey(layout.legacyKeyStrip.map((p) => (darkness(img, H, CODE_PTS, p.x, p.y, white, black) > 0.5 ? 1 : 0)));
    }
    if (key === null) warnings.push('Student code strip at the bottom edge is damaged; matched by name.# instead.');
    const all = qFills.flat().concat(idFills.flat());
    const autoT = Math.max(0.3, Math.min(0.6, otsu(all)));
    return {
      cfg, H, rotated: r.rotated, warnings, autoThreshold: autoT,
      grid: gridPick.custom ? gridPick.grid : null, gridScore: gridPick.score,
      qFills: qFills.map((a) => a.map((v) => Math.round(v * 1000) / 1000)),
      idFills: idFills.map((a) => a.map((v) => Math.round(v * 1000) / 1000)),
      key: key || 0,
      fiducials: r.fid.map((f) => [f.x, f.y]),
    };
  }

  g.OMR = { toGray, rotate180, readSheet, interpret, homography, apply };
})(typeof window !== 'undefined' ? window : globalThis);
