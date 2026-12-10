/*
 * iex_layout.js
 * Per-image automatic calibration for IEX "BuySellCurve" charts:
 *   - finds the evenly spaced horizontal / vertical gridlines (sub-pixel)
 *   - reads the rotated X tick labels (MW) with a tiny template OCR, fully offline
 *   - checks the labels form k * step, so a misread digit can't silently corrupt the scale
 *   - finds the black dashed "Clear" marker (official MCP / MCV point) for cross-checking
 * Coordinates here are pixel indices (pixel i spans i..i+1, centre i+0.5 in WPD terms).
 */
'use strict';
const fs = require('fs');

function lumSat(img) {
    const W = img.width, H = img.height, L = new Float32Array(W * H), S = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
        const r = img.data[i * 4], g = img.data[i * 4 + 1], b = img.data[i * 4 + 2];
        L[i] = (r + g + b) / 3;
        S[i] = Math.max(r, g, b) - Math.min(r, g, b);
    }
    return { L, S, W, H };
}

function sample(L, W, H, x, y) {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const g = (xx, yy) => L[Math.min(H - 1, Math.max(0, yy)) * W + Math.min(W - 1, Math.max(0, xx))];
    return g(x0, y0) * (1 - fx) * (1 - fy) + g(x0 + 1, y0) * fx * (1 - fy) + g(x0, y0 + 1) * (1 - fx) * fy + g(x0 + 1, y0 + 1) * fx * fy;
}

// group contiguous indices with a score into lines with weighted centroids
function groupLines(score, minScore) {
    const lines = [];
    let cur = null;
    for (let i = 0; i < score.length; i++) {
        if (score[i] >= minScore) {
            if (!cur) cur = { w: 0, s: 0, n: 0 };
            cur.w += score[i]; cur.s += score[i] * i; cur.n++;
        } else if (cur) { lines.push({ pos: cur.s / cur.w, width: cur.n, weight: cur.w }); cur = null; }
    }
    if (cur) lines.push({ pos: cur.s / cur.w, width: cur.n, weight: cur.w });
    return lines.filter(l => l.width <= 4); // thick bands (title bars, panels) are not gridlines
}

// longest arithmetic progression among line positions (tolerance tol px)
function longestAP(pos, minGap, tol) {
    let best = null;
    for (let i = 0; i < pos.length; i++) for (let j = i + 1; j < pos.length; j++) {
        const d = pos[j] - pos[i];
        if (d < minGap) continue;
        const members = [i, j];
        let last = pos[j];
        for (let k = j + 1; k < pos.length; k++) {
            if (Math.abs(pos[k] - (last + d)) <= tol) { members.push(k); last = pos[k]; }
            else if (pos[k] > last + d + tol) break;
        }
        // ensure i is the first (no member before it)
        if (pos.some((p, k) => k < i && Math.abs(p - (pos[i] - d)) <= tol)) continue;
        if (!best || members.length > best.length) best = members;
    }
    if (!best) return null;
    // least-squares refit pos = a + b*k
    const ks = best.map((idx, n) => Math.round((pos[idx] - pos[best[0]]) / ((pos[best[best.length - 1]] - pos[best[0]]) / (best.length - 1))));
    const ys = best.map(idx => pos[idx]);
    const n = ks.length, mk = ks.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n;
    let sxy = 0, sxx = 0;
    for (let t = 0; t < n; t++) { sxy += (ks[t] - mk) * (ys[t] - my); sxx += (ks[t] - mk) ** 2; }
    const b = sxy / sxx, a = my - b * mk;
    return { a, b, count: Math.max(...ks) + 1, fitted: Array.from({ length: Math.max(...ks) + 1 }, (_, k) => a + b * k) };
}

function findGrid(ls) {
    const { L, S, W, H } = ls;
    const gridLike = i => S[i] < 45 && L[i] < 224 && L[i] > 95;
    const rowScore = new Float32Array(H);
    // gridlines span the plot (~85% of the width); full-width rows are the window title bar / frame
    for (let y = 0; y < H; y++) { let c = 0; for (let x = 0; x < W; x++) if (gridLike(y * W + x)) c++; rowScore[y] = c > 0.93 * W ? 0 : c; }
    const hLines = groupLines(rowScore, 0.4 * W);
    const hAP = longestAP(hLines.map(l => l.pos), 10, 1.6);
    if (!hAP || hAP.count < 4) throw new Error('could not find horizontal gridlines');
    const top = hAP.fitted[0], axis = hAP.fitted[hAP.fitted.length - 1];
    const y0 = Math.ceil(top) + 2, y1 = Math.floor(axis) - 2;
    const colScore = new Float32Array(W);
    for (let x = 0; x < W; x++) { let c = 0; for (let y = y0; y <= y1; y++) if (gridLike(y * W + x)) c++; colScore[x] = c; }
    const vLines = groupLines(colScore, 0.6 * (y1 - y0));
    const vAP = longestAP(vLines.map(l => l.pos), 10, 1.6);
    if (!vAP || vAP.count < 4) throw new Error('could not find vertical gridlines');
    // right end of the x-axis line
    const ay = Math.round(axis);
    let xr = Math.round(vAP.fitted[0]);
    for (let x = xr; x < W; x++) if (gridLike(ay * W + x) || L[ay * W + x] < 180) xr = x; else if (x > xr + 3) break;
    return { hLines: hAP.fitted, vLines: vAP.fitted, top, axis, left: vAP.fitted[0], right: xr };
}

// ---------------------------------------------------------------------------
// Template OCR for rotated tick labels
// ---------------------------------------------------------------------------
const NATIVE_WIDTH = 620; // IEX chart width the templates were made from

function labelBg(ls, grid) {
    const { L, W } = ls, vals = [];
    for (let y = Math.round(grid.axis) + 4; y < Math.round(grid.axis) + 45; y += 2)
        for (let x = Math.round(grid.left); x < Math.round(grid.right); x += 3) vals.push(L[y * W + x]);
    vals.sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
}

function cellVec(ls, grid, gx, k, geo, bg) {
    const { L, W, H } = ls, s = ls.W / NATIVE_WIDTH;
    const v = [];
    for (let r = 0; r < geo.n; r++) {
        const y = grid.axis + (geo.off + k * geo.pitch + r * geo.pitch / geo.n) * s;
        for (let c = -geo.hw; c <= geo.hw; c++) {
            const val = sample(L, W, H, gx + c * s, y);
            v.push(Math.max(0, bg - val) / 100);
        }
    }
    return v;
}
const ssd = (a, b) => { let e = 0; for (let i = 0; i < a.length; i++) e += (a[i] - b[i]) ** 2; return e; };
const inkSum = v => v.reduce((a, b) => a + b, 0);

function readLabel(ls, grid, gx, T, bg) {
    let txt = '', minMargin = Infinity;
    for (let k = 0; k < 8; k++) {
        const v = cellVec(ls, grid, gx, k, T.geo, bg);
        if (inkSum(v) < T.geo.blankInk) break;
        let best = null, second = Infinity;
        for (const [d, t] of Object.entries(T.digits)) {
            const e = ssd(v, t);
            if (!best || e < best.e) { if (best) second = Math.min(second, best.e); best = { d, e }; }
            else second = Math.min(second, e);
        }
        txt += best.d;
        minMargin = Math.min(minMargin, (second - best.e) / (best.e + 1e-6));
    }
    return { txt, margin: minMargin };
}

function trainTemplates(img, labels) {
    const ls = lumSat(img), grid = findGrid(ls), bg = labelBg(ls, grid);
    if (labels.length !== grid.vLines.length) throw new Error(`found ${grid.vLines.length} vertical gridlines but ${labels.length} labels given`);
    let best = null;
    for (let off = 4; off <= 8; off += 0.25) for (let pitch = 5.5; pitch <= 7.2; pitch += 0.05) {
        const geo = { off, pitch, hw: 6, n: 8 };
        const acc = {}, cnt = {}, cells = [];
        labels.forEach((lab, i) => [...lab].forEach((d, k) => {
            const v = cellVec(ls, grid, grid.vLines[i], k, geo, bg);
            cells.push([d, v]);
            acc[d] = acc[d] ? acc[d].map((x, j) => x + v[j]) : v.slice(); cnt[d] = (cnt[d] || 0) + 1;
        }));
        const T = {}; for (const d of Object.keys(acc)) T[d] = acc[d].map(x => x / cnt[d]);
        const err = cells.reduce((e, [d, v]) => e + ssd(v, T[d]), 0);
        if (!best || err < best.err) best = { err, geo, T };
    }
    // blank threshold: half of the faintest digit cell's ink
    const minInk = Math.min(...labels.flatMap((lab, i) => [...lab].map((d, k) => inkSum(cellVec(ls, grid, grid.vLines[i], k, best.geo, bg)))));
    best.geo.blankInk = +(minInk * 0.35).toFixed(3);
    best.geo.off = +best.geo.off.toFixed(3); best.geo.pitch = +best.geo.pitch.toFixed(3);
    const digits = {}; for (const d of Object.keys(best.T).sort()) digits[d] = best.T[d].map(x => +x.toFixed(4));
    const missing = '0123456789'.split('').filter(d => !digits[d]);
    return { geo: best.geo, digits, missing, trainedOn: labels };
}

function loadTemplates(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

// ---------------------------------------------------------------------------
// Black dashed "Clear" marker = official MCP / MCV point
// ---------------------------------------------------------------------------
function findClearMarker(ls, grid) {
    const { L, S, W } = ls;
    const blk = i => L[i] < 90 && S[i] < 60;
    const x0 = Math.ceil(grid.left) + 2, x1 = Math.floor(grid.right) - 1;
    const y0 = Math.ceil(grid.top) + 1, y1 = Math.floor(grid.axis) - 2;
    const rows = [];
    for (let y = y0; y <= y1; y++) { let c = 0; for (let x = x0; x <= x1; x++) if (blk(y * W + x)) c++; rows.push(c); }
    const cols = [];
    for (let x = x0; x <= x1; x++) { let c = 0; for (let y = y0; y <= y1; y++) if (blk(y * W + x)) c++; cols.push(c); }
    const peak = (arr, base) => {
        let m = 0, mi = -1; arr.forEach((v, i) => { if (v > m) { m = v; mi = i; } });
        if (mi < 0) return null;
        // weighted centroid of the peak and its neighbours
        let w = 0, s = 0;
        for (let i = Math.max(0, mi - 1); i <= Math.min(arr.length - 1, mi + 1); i++) if (arr[i] > 0.4 * m) { w += arr[i]; s += arr[i] * i; }
        return { pos: base + s / w, count: m };
    };
    const r = peak(rows, y0), c = peak(cols, x0);
    if (!r || !c) return null;
    // the horizontal dashed line runs from the y-axis to the marker: need a reasonable count
    if (r.count < 0.25 * (c.pos - grid.left) || c.count < 0.25 * (grid.axis - r.pos)) return null;
    return { px: c.pos, py: r.pos };
}

// ---------------------------------------------------------------------------
// Full per-image calibration
// ---------------------------------------------------------------------------
function calibrateIEX(img, T, opts) {
    const ls = lumSat(img);
    const grid = findGrid(ls);
    const bg = labelBg(ls, grid);
    const res = { grid, warnings: [] };

    // ---- Y axis: evenly spaced gridlines, bottom = yMin, top = yMax
    if (grid.hLines.length !== opts.yGridCount) res.warnings.push(`found ${grid.hLines.length} horizontal gridlines (expected ${opts.yGridCount})`);

    // ---- X axis: OCR the tick labels under each vertical gridline
    const labels = grid.vLines.map(gx => readLabel(ls, grid, gx, T, bg));
    res.labels = labels.map(l => l.txt);
    let step = null, x0Value = 0, kPitch = 1;
    if (opts.xStepOverride) {
        step = opts.xStepOverride; res.xStepSource = 'override';
    } else {
        // Fit label = a + c*k over the detected gridlines. Normally a = 0 and c = step, but a
        // gridline hidden under a vertical curve segment or the dashed Clear line can make the
        // first detected line a non-zero tick (a = m*step) or make the detector keep every
        // other line (c = 2*step). Both are recovered here and validated against the labels.
        const cand = [];
        labels.forEach((l, k) => { if (/^\d+$/.test(l.txt)) cand.push({ k, v: +l.txt }); });
        const tolOf = c => 1.01 + 1e-9 * c.v;
        let best = null;
        for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
            const c = (cand[j].v - cand[i].v) / (cand[j].k - cand[i].k);
            if (!(c > 0)) continue;
            const a = cand[i].v - c * cand[i].k;
            const inl = cand.filter(q => Math.abs(q.v - (a + c * q.k)) <= tolOf(q) * 1.5);
            if (!best || inl.length > best.inl.length) best = { inl };
        }
        const need = Math.max(3, Math.ceil(0.6 * (grid.vLines.length - 1)));
        if (best && best.inl.length >= need) {
            // least-squares refit on the inliers
            const I = best.inl, n = I.length;
            const mk = I.reduce((s, q) => s + q.k, 0) / n, mv = I.reduce((s, q) => s + q.v, 0) / n;
            let sxy = 0, sxx = 0; for (const q of I) { sxy += (q.k - mk) * (q.v - mv); sxx += (q.k - mk) ** 2; }
            const c = sxy / sxx, a = mv - c * mk;
            // a must be a whole number of ticks; the tick step is c / r for a small r
            for (const r of [1, 2, 3]) {
                const m = a / (c / r);
                if (m > -0.02 && Math.abs(m - Math.round(m)) < 0.02) { step = c / r; kPitch = r; x0Value = Math.round(m) * step; break; }
            }
            if (step) {
                res.xStepSource = `ocr ${n}/${grid.vLines.length} labels agree`;
                const bad = cand.filter(q => !I.includes(q));
                if (bad.length) res.warnings.push(`ignored misread tick label(s): ${bad.map(b => b.v).join(' ')}`);
                if (x0Value > 0 || kPitch > 1) {
                    res.xStepSource += ' (hidden gridline(s) bridged)';
                    res.warnings.push(`first detected gridline is ${Math.round(x0Value)} MW` + (kPitch > 1 ? `, every ${kPitch}${kPitch === 2 ? 'nd' : 'rd'} gridline detected` : '') + ' (gridlines hidden by curves; recovered from labels)');
                }
            }
        }
        if (!step) res.warnings.push('X tick labels do not fit a = m*step + k*step');
    }
    if (!step) throw new Error(`could not read X tick labels (${res.labels.join(',')}); add an xStepOverride for this image`);
    res.xStep = step;

    const kLast = grid.vLines.length - 1;
    const pxPerMW = (grid.vLines[kLast] - grid.vLines[0]) / (kLast * kPitch * step);
    const zeroPx = grid.vLines[0] - x0Value * pxPerMW;   // where 0 MW (the y-axis) really is
    grid.left = Math.min(grid.left, zeroPx);
    res.calibration = {
        // +0.5: WebPlotDigitizer uses pixel centres
        x1: { px: zeroPx + 0.5, py: grid.axis + 0.5, value: 0 },
        x2: { px: grid.vLines[kLast] + 0.5, py: grid.axis + 0.5, value: +(x0Value + kLast * kPitch * step).toFixed(6) },
        y1: { px: zeroPx + 0.5, py: grid.axis + 0.5, value: opts.yMin },
        y2: { px: zeroPx + 0.5, py: grid.top + 0.5, value: opts.yMax },
        logX: false, logY: false,
    };
    res.plotArea = { x0: Math.floor(grid.left) - 1, y0: Math.floor(grid.top) - 2, x1: Math.ceil(grid.right) + 2, y1: Math.ceil(grid.axis) + 2 };
    const m = findClearMarker(ls, grid);
    if (m) res.marker = { px: m.px + 0.5, py: m.py + 0.5 };
    else res.warnings.push('clear (MCP/MCV) marker not found');
    return res;
}

module.exports = { calibrateIEX, trainTemplates, loadTemplates, lumSat, findGrid };
