#!/usr/bin/env node
/*
 * iex_wpd_batch.js
 * ----------------
 * Batch-digitize IEX aggregate demand / supply (purchase / sell bid) curve images
 * using the WebPlotDigitizer (automeris.io) engine, fully OFFLINE.
 *
 * The script loads WebPlotDigitizer's own open-source core (axes calibration,
 * colour filtering, "Averaging Window" curve extraction, project serialization)
 * from a local clone of https://github.com/automeris-io/WebPlotDigitizer and
 * runs it in Node.js, so no browser and no internet connection are needed after setup.
 *
 * On top of the stock WPD algorithm it adds clean-up steps that remove the
 * "invalid points" you normally get when auto-extracting these charts:
 *   1. grey/black pixels (axes, gridlines, tick labels, titles) are ignored
 *   2. each coloured pixel is assigned to the NEAREST series colour only
 *      (stops anti-aliased red/blue blends at the crossing from polluting both curves)
 *   3. pixels outside the plot area / data bounds / exclude boxes (legend) are ignored
 *   4. tiny connected blobs (legend swatches, specks, JPEG noise) are dropped
 *   5. WPD Averaging Window is run column-wise AND row-wise, so vertical risers
 *      of step curves are captured instead of being collapsed to one bogus point
 *   6. points that do not sit on a curve pixel are dropped
 *   7. isolated points (no neighbour nearby) are dropped
 *   8. monotonicity is enforced (supply: price rises with volume, demand: falls);
 *      points breaking it are dropped (longest monotone subsequence)
 *   9. optional resampling to a step curve on a fixed price grid + crossing (MCP/MCV) check
 *
 * Outputs per image: <name>_<series>.csv, <name>_grid.csv (if priceGrid set),
 * <name>_overlay.png (QA image), <name>.tar (WPD project: open in WebPlotDigitizer
 * via File > Load Project to inspect / hand-fix), plus summary.csv for the whole batch.
 *
 * Usage (IEX charts downloaded with iex_dam_plots.py - calibration is automatic per image):
 *   node iex_wpd_batch.js --input ./iex_dam_plots --out ./digitized
 *   node iex_wpd_batch.js --config config.json --input ./iex_dam_plots --out ./digitized
 *   node iex_wpd_batch.js --inspect ./iex_dam_plots/2026-01-11/BuySellCurve20260111_1630-1645.jpeg
 *   node iex_wpd_batch.js --train-ocr <image> --labels 0,1724,3448,...   (only if IEX changes the chart style)
 *
 * WebPlotDigitizer is (c) Ankit Rohatgi / Automeris, AGPL-3.0. This script only loads it.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const iex = require('./iex_layout.js');

// ----------------------------------------------------------------------------
// CLI
// ----------------------------------------------------------------------------
function parseArgs(argv) {
    const a = {};
    for (let i = 2; i < argv.length; i++) {
        const k = argv[i];
        if (k.startsWith('--')) {
            const key = k.slice(2);
            const next = argv[i + 1];
            if (next === undefined || next.startsWith('--')) a[key] = true;
            else { a[key] = next; i++; }
        }
    }
    return a;
}

// ----------------------------------------------------------------------------
// Load WebPlotDigitizer core into a sandbox (same files/order as WPD's build.sh)
// ----------------------------------------------------------------------------
function loadWPD(wpdDir) {
    const coreDir = path.join(wpdDir, 'javascript', 'core');
    if (!fs.existsSync(coreDir)) {
        throw new Error(`WebPlotDigitizer source not found at ${wpdDir}. Run setup_offline.sh first ` +
            `or pass --wpd-dir / set "wpdDir" in config.`);
    }
    const listJs = d => fs.readdirSync(d).filter(f => f.endsWith('.js')).sort().map(f => path.join(d, f));
    const files = [
        ...listJs(coreDir),
        ...listJs(path.join(coreDir, 'curve_detection')),
        ...listJs(path.join(coreDir, 'axes')),
    ];
    const ctx = vm.createContext({ console });
    for (const f of files) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
    if (!ctx.wpd || !ctx.wpd.XYAxes || !ctx.wpd.AveragingWindowCore) {
        throw new Error('Failed to load WebPlotDigitizer core modules.');
    }
    return ctx.wpd;
}

// ----------------------------------------------------------------------------
// Image I/O
// ----------------------------------------------------------------------------
function readImage(file) {
    const buf = fs.readFileSync(file);
    const ext = path.extname(file).toLowerCase();
    let w, h, data;
    if (ext === '.png') {
        const png = PNG.sync.read(buf);
        w = png.width; h = png.height; data = png.data;
    } else if (ext === '.jpg' || ext === '.jpeg') {
        const j = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
        w = j.width; h = j.height; data = j.data;
    } else {
        throw new Error(`Unsupported image type: ${file}`);
    }
    // flatten transparency onto white (same rule WPD uses)
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) { data[i] = data[i + 1] = data[i + 2] = 255; }
    }
    return { width: w, height: h, data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length) };
}

function writePNG(file, img) {
    const png = new PNG({ width: img.width, height: img.height });
    Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length).copy(png.data);
    fs.writeFileSync(file, PNG.sync.write(png));
}

// ----------------------------------------------------------------------------
// Minimal tar reader / writer (WPD project files are plain ustar archives)
// ----------------------------------------------------------------------------
function tarRead(buf) {
    const out = {};
    let off = 0;
    while (off + 512 <= buf.length) {
        const hdr = buf.subarray(off, off + 512);
        if (hdr.every(b => b === 0)) break;
        let name = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
        const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
        if (prefix) name = prefix + '/' + name;
        const size = parseInt(hdr.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8);
        const type = String.fromCharCode(hdr[156] || 48);
        off += 512;
        if (type === '0' || type === '\0') out[name] = buf.subarray(off, off + size);
        off += Math.ceil(size / 512) * 512;
    }
    return out;
}

function tarWrite(entries) {
    const blocks = [];
    for (const e of entries) {
        const isDir = !!e.dir;
        const data = isDir ? Buffer.alloc(0) : Buffer.from(e.data);
        const h = Buffer.alloc(512, 0);
        h.write(e.name.slice(0, 99), 0, 'utf8');
        h.write(isDir ? '0000755\0' : '0000644\0', 100, 'ascii');
        h.write('0000000\0', 108, 'ascii');
        h.write('0000000\0', 116, 'ascii');
        h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
        h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 'ascii');
        h.write('        ', 148, 'ascii');
        h.write(isDir ? '5' : '0', 156, 'ascii');
        h.write('ustar\0', 257, 'ascii');
        h.write('00', 263, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += h[i];
        h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
        blocks.push(h);
        if (data.length) {
            blocks.push(data);
            const pad = (512 - (data.length % 512)) % 512;
            if (pad) blocks.push(Buffer.alloc(pad, 0));
        }
    }
    blocks.push(Buffer.alloc(1024, 0));
    return Buffer.concat(blocks);
}

// ----------------------------------------------------------------------------
// Config (+ optional WPD project used as a calibration template)
// ----------------------------------------------------------------------------
const DEFAULTS = {
    wpdDir: './WebPlotDigitizer',
    layout: 'iex',                // 'iex' = auto-calibrate every image from its gridlines + tick labels
                                  // 'manual' = use "calibration" / "template" for all images
    iex: {
        yMin: 0, yMax: 10000,     // price axis of the IEX DAM chart (INR/MWh)
        yGridCount: 11,           // gridlines 0,1000,...,10000
        ocrTemplates: './ocr_templates.json',
        xStepOverrides: {},       // {"BuySellCurve20260111_1630-1645": 1724} if a label can't be read
        markerTolerancePx: 4,     // warn if the digitized crossing is further than this from the Clear marker
    },
    template: null,               // (manual layout) WPD project (.json or .tar) calibrated in the WPD GUI
    calibration: null,            // (manual layout) the 4 calibration points
    priceAxis: 'y',
    xName: 'Volume_MW',
    yName: 'Price_INR_per_MWh',
    plotArea: null,               // {x0,y0,x1,y1} pixel box (auto in iex layout)
    excludeRects: [],             // [[x0,y0,x1,y1], ...] pixel boxes to ignore
    dataBounds: { xMin: 0, xMax: null, yMin: 0, yMax: 10000 },
    boundsTolerancePx: 2,
    series: [
        { name: 'Buy', type: 'demand', color: [0, 0, 255], dominant: 'b', dominantMargin: 60 },
        { name: 'Sell', type: 'supply', color: [255, 0, 0], dominant: 'r', dominantMargin: 60 },
    ],
    minSaturation: 45,            // grey/black/white (axes, gridlines, dashed clear lines, text) ignored
    minComponentPixels: 6,
    minComponentFraction: 0.0,
    algorithm: { xStep: 2, yStep: 2, bidirectional: true },
    onCurveRadiusPx: 1,
    isolationRadiusPx: 12,
    monotonic: true,
    monotonicTolerancePx: 1.5,
    priceGrid: { start: 0, stop: 10000, step: 25 },
    outputs: {
        perImageCsv: true,        // <date>/<image>_Buy.csv, _Sell.csv
        combinedCsv: true,        // all_points.csv (every point of every image, long format)
        combinedGrid: true,       // all_grid.csv (both curves on priceGrid, every image)
        overlay: 'warn',          // true | false | 'warn' (only for images with a warning)
        wpdProject: 'warn',       // true | false | 'warn'  (.tar you can open in WebPlotDigitizer)
    },
};

function deepMerge(base, over) {
    if (over === undefined || over === null) return base;
    if (Array.isArray(base) || Array.isArray(over) || typeof base !== 'object' || typeof over !== 'object' || base === null) return over;
    const out = { ...base };
    for (const k of Object.keys(over)) out[k] = deepMerge(base[k], over[k]);
    return out;
}

function guessType(name) {
    if (/sell|supply|offer/i.test(name)) return 'supply';
    if (/purchase|buy|demand|bid/i.test(name)) return 'demand';
    return 'auto';
}

function loadTemplate(wpd, file, cfg) {
    let json;
    if (file.toLowerCase().endsWith('.tar')) {
        const files = tarRead(fs.readFileSync(file));
        const key = Object.keys(files).find(k => k.endsWith('/wpd.json') || k === 'wpd.json');
        if (!key) throw new Error(`No wpd.json inside ${file}`);
        json = JSON.parse(files[key].toString('utf8'));
    } else {
        json = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    const ax = (json.axesColl || []).find(a => a.type === 'XYAxes');
    if (!ax) throw new Error('Template has no XY axes. Calibrate an XY plot in WebPlotDigitizer and save the project.');
    const cp = ax.calibrationPoints;
    if (!cfg.calibration) {
        cfg.calibration = {
            x1: { px: cp[0].px, py: cp[0].py, value: cp[0].dx },
            x2: { px: cp[1].px, py: cp[1].py, value: cp[1].dx },
            y1: { px: cp[2].px, py: cp[2].py, value: cp[2].dy },
            y2: { px: cp[3].px, py: cp[3].py, value: cp[3].dy },
            logX: !!ax.isLogX, logY: !!ax.isLogY,
        };
    }
    // Pick up colours / tolerances / masks the user set in WPD's automatic extraction panel
    const tplSeries = [];
    for (const ds of json.datasetColl || []) {
        const ad = ds.autoDetectionData;
        if (!ad) continue;
        const s = { name: ds.name, type: guessType(ds.name), color: ad.fgColor, colorDistance: ad.colorDistance };
        if (ad.mask && ad.mask.length) s.mask = new Set(wpd.rle.decode(ad.mask));
        if (ad.algorithm && ad.algorithm.xStep) { s.xStep = ad.algorithm.xStep; s.yStep = ad.algorithm.yStep; }
        tplSeries.push(s);
    }
    if (tplSeries.length) {
        if (cfg._userSeries) {
            for (const s of cfg.series) {
                const t = tplSeries.find(t => t.name.toLowerCase() === s.name.toLowerCase());
                if (t) for (const k of Object.keys(t)) if (s[k] === undefined || s[k] === 'auto') s[k] = t[k];
            }
        } else {
            cfg.series = tplSeries.map(t => ({ ...t, colorDistance: t.colorDistance || 70 }));
        }
    }
    return cfg;
}

function buildAxes(wpd, cal) {
    if (!cal) throw new Error('No calibration. Provide "template" (WPD project) or "calibration" in config.');
    const c = new wpd.Calibration(2);
    c.labels = ['X1', 'X2', 'Y1', 'Y2'];
    c.labelPositions = ['N', 'N', 'E', 'E'];
    c.maxPointCount = 4;
    // WPD's input parser expects text (it also understands dates), so pass strings
    c.addPoint(cal.x1.px, cal.x1.py, String(cal.x1.value), '0');
    c.addPoint(cal.x2.px, cal.x2.py, String(cal.x2.value), '0');
    c.addPoint(cal.y1.px, cal.y1.py, '0', String(cal.y1.value));
    c.addPoint(cal.y2.px, cal.y2.py, '0', String(cal.y2.value));
    const axes = new wpd.XYAxes();
    axes.name = 'XY';
    if (!axes.calibrate(c, !!cal.logX, !!cal.logY, cal.noRotation !== false)) {
        throw new Error('Axes calibration failed - check the 4 calibration points/values.');
    }
    return axes;
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------
const sat = (r, g, b) => Math.max(r, g, b) - Math.min(r, g, b);
const hex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
function inRect(x, y, r) { return x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]; }

function makeRegionTest(cfg, axes, img) {
    const pa = cfg.plotArea;
    const ex = cfg.excludeRects || [];
    const b = cfg.dataBounds || {};
    const tolPx = cfg.boundsTolerancePx || 0;
    // convert pixel tolerance into data tolerance (approx, linear axes)
    const p0 = axes.pixelToData(0, 0), p1 = axes.pixelToData(tolPx, tolPx);
    const tx = Math.abs(p1[0] - p0[0]), ty = Math.abs(p1[1] - p0[1]);
    return (x, y) => {
        if (pa && !inRect(x, y, [pa.x0, pa.y0, pa.x1, pa.y1])) return false;
        for (const r of ex) if (inRect(x, y, r)) return false;
        const d = axes.pixelToData(x + 0.5, y + 0.5);
        if (b.xMin != null && d[0] < b.xMin - tx) return false;
        if (b.xMax != null && d[0] > b.xMax + tx) return false;
        if (b.yMin != null && d[1] < b.yMin - ty) return false;
        if (b.yMax != null && d[1] > b.yMax + ty) return false;
        return true;
    };
}

// Use WPD's colour analyzer on the saturated pixels of the plot region to find curve colours
function detectCurveColors(wpd, img, region, cfg, n) {
    const px = [];
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
        const i = (y * img.width + x) * 4;
        const r = img.data[i], g = img.data[i + 1], bb = img.data[i + 2];
        if (sat(r, g, bb) < cfg.minSaturation) continue;
        if (!region(x, y)) continue;
        px.push(r, g, bb, 255);
    }
    if (!px.length) return [];
    const top = wpd.colorAnalyzer.getTopColors({ data: px });
    return top.filter(c => sat(c.r, c.g, c.b) >= cfg.minSaturation).slice(0, n).map(c => [c.r, c.g, c.b]);
}

// Assign each candidate pixel to one series.
//  - series with "dominant": "r"|"g"|"b": pixel's channel must exceed the other two by dominantMargin
//    (robust for thin anti-aliased pure-colour lines like IEX's red/blue; faint pink edge pixels still count)
//  - otherwise: nearest series colour within colorDistance
// A pixel matching several series goes to the best-scoring one, so blends at the crossing are not shared.
function classifyPixels(img, series, region, cfg) {
    const W = img.width, H = img.height;
    const label = new Int8Array(W * H).fill(-1);
    const ch = { r: 0, g: 1, b: 2 };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const idx = y * W + x, i = idx * 4;
        const px = [img.data[i], img.data[i + 1], img.data[i + 2]];
        if (sat(px[0], px[1], px[2]) < cfg.minSaturation) continue;
        let best = -1, bestScore = -Infinity;
        for (let s = 0; s < series.length; s++) {
            const S = series[s];
            let score;
            if (S.dominant) {
                const c = ch[S.dominant];
                const margin = px[c] - Math.max(...px.filter((_, k) => k !== c));
                if (margin < (S.dominantMargin || 40)) continue;
                score = margin;
            } else {
                const d = Math.hypot(px[0] - S.color[0], px[1] - S.color[1], px[2] - S.color[2]);
                if (d > S.colorDistance) continue;
                score = 255 - d;
            }
            if (score > bestScore) { bestScore = score; best = s; }
        }
        if (best < 0) continue;
        if (series[best].mask && !series[best].mask.has(idx)) continue;
        if (!region(x, y)) continue;
        label[idx] = best;
    }
    return label;
}

// Drop small connected components (8-connectivity) per series
function despeckle(label, W, H, nSeries, cfg) {
    const seen = new Uint8Array(W * H);
    const comps = Array.from({ length: nSeries }, () => []);
    const stack = new Int32Array(W * H);
    for (let idx = 0; idx < W * H; idx++) {
        const s = label[idx];
        if (s < 0 || seen[idx]) continue;
        let sp = 0; stack[sp++] = idx; seen[idx] = 1;
        const members = [];
        while (sp) {
            const p = stack[--sp]; members.push(p);
            const px = p % W, py = (p / W) | 0;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const nx = px + dx, ny = py + dy;
                if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
                const q = ny * W + nx;
                if (!seen[q] && label[q] === s) { seen[q] = 1; stack[sp++] = q; }
            }
        }
        comps[s].push(members);
    }
    let removed = 0;
    for (let s = 0; s < nSeries; s++) {
        const biggest = comps[s].reduce((m, c) => Math.max(m, c.length), 0);
        const thr = Math.max(cfg.minComponentPixels, cfg.minComponentFraction * biggest);
        for (const c of comps[s]) if (c.length < thr) { for (const p of c) label[p] = -1; removed += c.length; }
    }
    return removed;
}

// Run WPD's AveragingWindow (column scan) and the same core on the transposed image (row scan)
function runWPDExtraction(wpd, binary, W, H, xStep, yStep, bidirectional) {
    const pts = [];
    const ds = new wpd.Dataset();
    const ad = new wpd.AutoDetectionData();
    ad.imageWidth = W; ad.imageHeight = H; ad.binaryData = binary;
    const algo = new wpd.AveragingWindowAlgo();
    algo.setParams({ xStep, yStep });
    algo.run(ad, ds, null, null);
    for (const p of ds.getAllPixels()) pts.push([p.x, p.y]);
    if (bidirectional) {
        const tBinary = new Set();
        for (const idx of binary) { const x = idx % W, y = (idx / W) | 0; tBinary.add(x * H + y); }
        const tds = new wpd.Dataset();
        new wpd.AveragingWindowCore(tBinary, W, H, yStep, xStep, tds).run();
        for (const p of tds.getAllPixels()) pts.push([p.y, p.x]);
    }
    return pts;
}

function dedupe(pts, r) {
    const out = [];
    const grid = new Map();
    const key = (x, y) => `${Math.floor(x / r)},${Math.floor(y / r)}`;
    for (const p of pts) {
        const gx = Math.floor(p[0] / r), gy = Math.floor(p[1] / r);
        let dup = false;
        for (let dx = -1; dx <= 1 && !dup; dx++) for (let dy = -1; dy <= 1 && !dup; dy++) {
            const cell = grid.get(`${gx + dx},${gy + dy}`);
            if (cell) for (const q of cell) if (Math.hypot(q[0] - p[0], q[1] - p[1]) < r) { dup = true; break; }
        }
        if (dup) continue;
        out.push(p);
        const k = key(p[0], p[1]);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(p);
    }
    return out;
}

function onCurve(p, labelArr, s, W, H, r) {
    const cx = Math.floor(p[0]), cy = Math.floor(p[1]);
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x >= 0 && y >= 0 && x < W && y < H && labelArr[y * W + x] === s) return true;
    }
    return false;
}

function removeIsolated(pts, r) {
    return pts.filter((p, i) => pts.some((q, j) => j !== i && Math.hypot(p[0] - q[0], p[1] - q[1]) <= r));
}

// longest non-decreasing subsequence (returns kept indices)
function lnds(vals) {
    const n = vals.length, tails = [], tailIdx = [], prev = new Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
        let lo = 0, hi = tails.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (tails[m] <= vals[i]) lo = m + 1; else hi = m; }
        tails[lo] = vals[i]; tailIdx[lo] = i; prev[i] = lo > 0 ? tailIdx[lo - 1] : -1;
    }
    const keep = [];
    let k = tailIdx[tails.length - 1];
    while (k !== undefined && k >= 0) { keep.push(k); k = prev[k]; }
    return keep.reverse();
}

/*
 * Order points along the curve and enforce monotonicity.
 * Works in pixel space with a tolerance, using (q = quantity, p = price) roles.
 * supply: as price rises, quantity must not fall.  demand: as price rises, quantity must not rise.
 */
function enforceMonotonic(pts, type, priceAxis, tolPx) {
    // In image pixels y grows downward, so price up == py down (when price is on y).
    const P = p => priceAxis === 'y' ? -p[1] : p[0];
    const Q = p => priceAxis === 'y' ? p[0] : -p[1];
    const sign = type === 'supply' ? 1 : -1;
    const sorted = pts.slice().sort((a, b) => (P(a) - P(b)) || (sign * (Q(a) - Q(b))));
    const vals = sorted.map(p => Math.round(sign * Q(p) / Math.max(tolPx, 1e-9)));
    const keep = lnds(vals);
    return { kept: keep.map(i => sorted[i]), dropped: sorted.length - keep.length };
}

function curveType(dataPts, priceAxis) {
    // sign of correlation between quantity and price
    const n = dataPts.length; if (n < 3) return 'auto';
    const q = dataPts.map(d => priceAxis === 'y' ? d[0] : d[1]);
    const p = dataPts.map(d => priceAxis === 'y' ? d[1] : d[0]);
    const mq = q.reduce((a, b) => a + b) / n, mp = p.reduce((a, b) => a + b) / n;
    let c = 0; for (let i = 0; i < n; i++) c += (q[i] - mq) * (p[i] - mp);
    return c >= 0 ? 'supply' : 'demand';
}

// Step-curve value on a price grid. supply: max qty offered at price <= p; demand: max qty bid at price >= p
function resampleOnGrid(dataPts, type, priceAxis, grid) {
    const pr = dataPts.map(d => priceAxis === 'y' ? [d[1], d[0]] : [d[0], d[1]]); // [price, qty]
    if (!pr.length) return null;
    const pMin = Math.min(...pr.map(v => v[0])), pMax = Math.max(...pr.map(v => v[0]));
    const res = [];
    for (let p = grid.start; p <= grid.stop + 1e-9; p += grid.step) {
        let q = null;
        if (p >= pMin - grid.step / 2 && p <= pMax + grid.step / 2) {
            for (const [pp, qq] of pr) {
                const ok = type === 'supply' ? pp <= p + grid.step / 2 : pp >= p - grid.step / 2;
                if (ok && (q === null || qq > q)) q = qq;
            }
        }
        res.push(q);
    }
    return res;
}

// first intersection of two ordered polylines (data coords) -> [x, y] or null
function polylineIntersection(a, b) {
    let best = null;
    for (let i = 0; i + 1 < a.length; i++) {
        const [x1, y1] = a[i], [x2, y2] = a[i + 1];
        for (let j = 0; j + 1 < b.length; j++) {
            const [x3, y3] = b[j], [x4, y4] = b[j + 1];
            const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
            if (Math.abs(den) < 1e-12) continue;
            const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den;
            const u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / den;
            if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
                const p = [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
                if (!best) best = p;
            }
        }
    }
    return best;
}

function drawMarker(img, x, y, color, size, style) {
    const W = img.width, H = img.height;
    const put = (px, py) => {
        px = Math.round(px); py = Math.round(py);
        if (px < 0 || py < 0 || px >= W || py >= H) return;
        const i = (py * W + px) * 4;
        img.data[i] = color[0]; img.data[i + 1] = color[1]; img.data[i + 2] = color[2]; img.data[i + 3] = 255;
    };
    for (let k = -size; k <= size; k++) {
        if (style === 'x') { put(x + k, y + k); put(x + k, y - k); }
        else { put(x + k, y); put(x, y + k); }
    }
}

const csvEsc = v => (v === null || v === undefined || Number.isNaN(v)) ? '' : (typeof v === 'number' ? +v.toFixed(4) : `"${String(v).replace(/"/g, '""')}"`);
const writeCSV = (file, header, rows) => fs.writeFileSync(file, [header.join(','), ...rows.map(r => r.map(csvEsc).join(','))].join('\n') + '\n');

// ----------------------------------------------------------------------------
// IEX file names: BuySellCurve<YYYYMMDD>_<HHMM>-<HHMM>.<ext>
// ----------------------------------------------------------------------------
function parseIEXName(file) {
    const m = path.basename(file).match(/(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})-(\d{2})(\d{2})/);
    if (!m) return { date: '', block: '' };
    return { date: `${m[1]}-${m[2]}-${m[3]}`, block: `${m[4]}:${m[5]}-${m[6]}:${m[7]}` };
}

function wantOutput(flag, hasWarning) { return flag === true || (flag === 'warn' && hasWarning); }

// ----------------------------------------------------------------------------
// Process one image
// ----------------------------------------------------------------------------
function processImage(wpd, file, cfg, outDir, ctx) {
    const img = readImage(file);
    const W = img.width, H = img.height;
    const base = path.basename(file, path.extname(file));
    const meta = parseIEXName(file);
    const summary = { date: meta.date, block: meta.block, image: path.relative(ctx.inputRoot, file) || path.basename(file) };
    const warnings = [];

    // ---- calibration: automatic per image (IEX) or fixed (manual/template)
    let cal = cfg.calibration, plotArea = cfg.plotArea, iexCal = null;
    if (cfg.layout === 'iex') {
        iexCal = iex.calibrateIEX(img, ctx.ocr, { ...cfg.iex, xStepOverride: cfg.iex.xStepOverrides[base] });
        cal = iexCal.calibration;
        plotArea = plotArea || iexCal.plotArea;
        summary.x_tick_step_MW = +iexCal.xStep.toFixed(4);
        summary.x_ticks_read = iexCal.labels.join(' ');
        summary.x_scale_source = iexCal.xStepSource;
        warnings.push(...iexCal.warnings);
    }
    const axes = buildAxes(wpd, cal);
    const region = makeRegionTest({ ...cfg, plotArea }, axes, img);

    // official clearing point from the black dashed marker
    let marker = null;
    if (iexCal && iexCal.marker) {
        marker = iexCal.marker;
        const d = axes.pixelToData(marker.px, marker.py);
        summary.MCV_marker_MW = +d[0].toFixed(1);
        summary.MCP_marker_INR = +d[1].toFixed(1);
    }

    // ---- series colours (auto -> detect with WPD colour analyzer)
    const series = cfg.series.map(s => ({ ...s }));
    const autos = series.filter(s => s.color === 'auto' || !s.color);
    if (autos.length) {
        const fixed = series.filter(s => Array.isArray(s.color)).map(s => s.color);
        const found = detectCurveColors(wpd, img, region, cfg, series.length + 2)
            .filter(c => fixed.every(f => Math.hypot(c[0] - f[0], c[1] - f[1], c[2] - f[2]) > 60));
        if (found.length < autos.length) throw new Error(`could only auto-detect ${found.length} curve colour(s); set "color" per series`);
        autos.forEach((s, i) => { s.color = found[i]; });
    }

    const label = classifyPixels(img, series, region, cfg);
    summary.speck_pixels_removed = despeckle(label, W, H, series.length, cfg);

    const results = [];
    for (let s = 0; s < series.length; s++) {
        const S = series[s];
        const binary = new Set();
        for (let i = 0; i < label.length; i++) if (label[i] === s) binary.add(i);
        const xStep = S.xStep || cfg.algorithm.xStep, yStep = S.yStep || cfg.algorithm.yStep;
        const raw = runWPDExtraction(wpd, binary, W, H, xStep, yStep, cfg.algorithm.bidirectional);
        const st = { raw: raw.length };
        let pts = dedupe(raw, Math.max(1, Math.min(xStep, yStep) / 2));
        st.duplicates = raw.length - pts.length;
        const invalid = [];
        let n0 = pts.length;
        pts = pts.filter(p => onCurve(p, label, s, W, H, cfg.onCurveRadiusPx) || (invalid.push(p), false));
        st.off_curve = n0 - pts.length;
        n0 = pts.length;
        pts = pts.filter(p => region(Math.floor(p[0]), Math.floor(p[1])) || (invalid.push(p), false));
        st.out_of_bounds = n0 - pts.length;
        n0 = pts.length;
        const iso = new Set(removeIsolated(pts, cfg.isolationRadiusPx));
        for (const p of pts) if (!iso.has(p)) invalid.push(p);
        pts = pts.filter(p => iso.has(p)); st.isolated = n0 - pts.length;

        const type = S.type && S.type !== 'auto' ? S.type : curveType(pts.map(p => axes.pixelToData(p[0], p[1])), cfg.priceAxis);
        st.not_monotonic = 0;
        if (cfg.monotonic && pts.length > 2) {
            const m = enforceMonotonic(pts, type, cfg.priceAxis, cfg.monotonicTolerancePx);
            const keep = new Set(m.kept);
            for (const p of pts) if (!keep.has(p)) invalid.push(p);
            pts = m.kept; st.not_monotonic = m.dropped;
        }
        const qIdx = cfg.priceAxis === 'y' ? 0 : 1, pIdx = 1 - qIdx;
        const data = pts.map(p => ({ px: p, d: axes.pixelToData(p[0], p[1]) }));
        data.sort((a, b) => (a.d[qIdx] - b.d[qIdx]) || (type === 'supply' ? a.d[pIdx] - b.d[pIdx] : b.d[pIdx] - a.d[pIdx]));
        st.kept = data.length;
        results.push({ S, type, data, invalid, stats: st });
        for (const [k, v] of Object.entries(st)) summary[`${S.name}_${k}`] = v;
        if (data.length < 10) warnings.push(`${S.name}: only ${data.length} points`);
        const dropped = st.off_curve + st.isolated + st.not_monotonic;
        if (dropped > 0.15 * Math.max(1, st.kept)) warnings.push(`${S.name}: ${dropped} points rejected`);
    }

    // ---- step curves on a price grid + digitized clearing point
    let gridRows = null;
    if (cfg.priceGrid) {
        const g = cfg.priceGrid, prices = [];
        for (let p = g.start; p <= g.stop + 1e-9; p += g.step) prices.push(+p.toFixed(6));
        const cols = results.map(r => resampleOnGrid(r.data.map(o => o.d), r.type, cfg.priceAxis, g));
        gridRows = prices.map((p, i) => [p, ...cols.map(c => c ? c[i] : null)]);
        const si = results.findIndex(r => r.type === 'supply'), di = results.findIndex(r => r.type === 'demand');
    }
    // digitized clearing point = where the two digitized curves cross
    {
        const si = results.findIndex(r => r.type === 'supply'), di = results.findIndex(r => r.type === 'demand');
        if (si >= 0 && di >= 0) {
            const X = polylineIntersection(results[si].data.map(o => o.d), results[di].data.map(o => o.d));
            if (X) {
                const qI = cfg.priceAxis === 'y' ? 0 : 1;
                summary.MCV_digitized_MW = +X[qI].toFixed(1);
                summary.MCP_digitized_INR = +X[1 - qI].toFixed(1);
            } else warnings.push('digitized curves do not cross');
        }
    }
    // does the digitized crossing land on IEX's own Clear marker? (independent check of the whole chain)
    if (marker && summary.MCV_digitized_MW !== undefined) {
        const qI = cfg.priceAxis === 'y' ? 0 : 1;
        const d = qI === 0 ? [summary.MCV_digitized_MW, summary.MCP_digitized_INR] : [summary.MCP_digitized_INR, summary.MCV_digitized_MW];
        const p = axes.dataToPixel(d[0], d[1]);
        const dist = Math.hypot(p.x - marker.px, p.y - marker.py);
        summary.crossing_vs_marker_px = +dist.toFixed(2);
        if (dist > cfg.iex.markerTolerancePx) warnings.push(`digitized crossing is ${dist.toFixed(1)} px from the clear marker`);
    }
    summary.warnings = warnings.join('; ');

    // ---- outputs
    const sub = path.join(outDir, path.dirname(path.relative(ctx.inputRoot, file)));
    fs.mkdirSync(sub, { recursive: true });
    const hasWarn = warnings.length > 0;
    for (const r of results) {
        const tag = r.S.name.replace(/[^A-Za-z0-9_-]+/g, '_');
        if (cfg.outputs.perImageCsv) writeCSV(path.join(sub, `${base}_${tag}.csv`), [cfg.xName, cfg.yName], r.data.map(o => [o.d[0], o.d[1]]));
        if (ctx.allPoints) for (const o of r.data) ctx.allPoints.write([meta.date, meta.block, r.S.name, o.d[0], o.d[1]].map(csvEsc).join(',') + '\n');
    }
    if (ctx.allGrid && gridRows) {
        for (const row of gridRows) if (row.slice(1).some(v => v != null)) ctx.allGrid.write([meta.date, meta.block, ...row].map(csvEsc).join(',') + '\n');
    }

    if (wantOutput(cfg.outputs.overlay, hasWarn)) {
        const ov = { width: W, height: H, data: new Uint8ClampedArray(img.data) };
        for (let i = 0; i < ov.data.length; i += 4) for (let c = 0; c < 3; c++) ov.data[i + c] = 255 - (255 - ov.data[i + c]) * 0.45;
        const markerCols = [[0, 150, 0], [0, 0, 0], [150, 0, 150], [200, 120, 0]];
        results.forEach((r, k) => {
            for (const p of r.invalid) drawMarker(ov, p[0], p[1], [255, 0, 255], 2, 'x');
            for (const o of r.data) drawMarker(ov, o.px[0], o.px[1], markerCols[k % markerCols.length], 2, '+');
        });
        if (marker) drawMarker(ov, marker.px, marker.py, [255, 140, 0], 6, 'x');
        writePNG(path.join(sub, `${base}_overlay.png`), ov);
    }

    if (wantOutput(cfg.outputs.wpdProject, hasWarn)) {
        const pd = new wpd.PlotData();
        pd.addAxes(axes);
        for (const r of results) {
            const ds = new wpd.Dataset();
            ds.name = r.S.name;
            ds.colorRGB = new wpd.Color(r.S.color[0], r.S.color[1], r.S.color[2]);
            for (const o of r.data) ds.addPixel(o.px[0], o.px[1]);
            pd.addDataset(ds);
            pd.setAxesForDataset(ds, axes);
        }
        const imgName = path.basename(file);
        fs.writeFileSync(path.join(sub, `${base}.tar`), tarWrite([
            { name: `${base}/`, dir: true },
            { name: `${base}/info.json`, data: JSON.stringify({ version: [4, 0], json: 'wpd.json', images: [imgName] }) },
            { name: `${base}/wpd.json`, data: JSON.stringify(pd.serialize()) },
            { name: `${base}/${imgName}`, data: fs.readFileSync(file) },
        ]));
    }
    return summary;
}

// ----------------------------------------------------------------------------
// --inspect: show what the automatic calibration sees in one image
// ----------------------------------------------------------------------------
function inspect(wpd, file, cfg, ocr) {
    const img = readImage(file);
    console.log(`Image: ${file}  (${img.width} x ${img.height} px)`);
    const px = [];
    for (let i = 0; i < img.data.length; i += 4) {
        if (sat(img.data[i], img.data[i + 1], img.data[i + 2]) >= cfg.minSaturation) px.push(img.data[i], img.data[i + 1], img.data[i + 2], 255);
    }
    const top = px.length ? wpd.colorAnalyzer.getTopColors({ data: px }) : [];
    console.log('Most common saturated colours:');
    top.slice(0, 4).forEach(c => console.log(`  ${hex([c.r, c.g, c.b])}  rgb(${c.r},${c.g},${c.b})  ${c.pixels} px`));
    try {
        const r = iex.calibrateIEX(img, ocr, { ...cfg.iex });
        console.log('Horizontal gridlines (px):', r.grid.hLines.map(v => v.toFixed(1)).join(' '));
        console.log('Vertical gridlines   (px):', r.grid.vLines.map(v => v.toFixed(1)).join(' '));
        console.log('X tick labels read      :', r.labels.join(' '));
        console.log(`X tick step             : ${r.xStep} MW  (${r.xStepSource})`);
        const axes = buildAxes(wpd, r.calibration);
        if (r.marker) { const d = axes.pixelToData(r.marker.px, r.marker.py); console.log(`Clear marker            : MCV ~ ${d[0].toFixed(1)} MW, MCP ~ ${d[1].toFixed(1)} INR/MWh`); }
        if (r.warnings.length) console.log('Warnings:', r.warnings.join('; '));
    } catch (e) { console.log('Automatic IEX calibration failed:', e.message); }
}

function listImages(p) {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return [p];
    const out = [];
    for (const e of fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(p, e.name);
        if (e.isDirectory()) out.push(...listImages(full));
        else if (/\.(png|jpe?g)$/i.test(e.name) && !/_overlay\.png$/i.test(e.name)) out.push(full);
    }
    return out;
}

// ----------------------------------------------------------------------------
// main
// ----------------------------------------------------------------------------
function main() {
    const args = parseArgs(process.argv);
    const here = __dirname;
    let user = {};
    if (args.config) user = JSON.parse(fs.readFileSync(args.config, 'utf8'));
    const cfgDir = args.config ? path.dirname(path.resolve(args.config)) : here;
    let cfg = deepMerge(DEFAULTS, user);
    cfg._userSeries = Array.isArray(user.series);
    if (user.calibration || user.template) { if (!user.layout) cfg.layout = 'manual'; }
    const wpdDir = args['wpd-dir'] ? path.resolve(args['wpd-dir']) : path.resolve(user.wpdDir ? cfgDir : here, cfg.wpdDir);
    const tplPath = path.resolve(user.iex && user.iex.ocrTemplates ? cfgDir : here, cfg.iex.ocrTemplates);

    if (args['train-ocr']) {
        if (!args.labels) throw new Error('--train-ocr needs --labels 0,1724,3448,... (every X tick label, left to right)');
        const T = iex.trainTemplates(readImage(args['train-ocr']), String(args.labels).split(','));
        fs.writeFileSync(tplPath, JSON.stringify(T));
        console.log(`OCR templates written to ${tplPath}` + (T.missing.length ? `  (digits not seen yet: ${T.missing.join(' ')})` : ''));
        return;
    }

    const wpd = loadWPD(wpdDir);
    const ocr = cfg.layout === 'iex' ? iex.loadTemplates(tplPath) : null;
    if (args.inspect) { inspect(wpd, args.inspect, cfg, ocr); return; }

    if (args.template) { cfg.template = args.template; cfg.layout = 'manual'; }
    if (cfg.template) cfg = loadTemplate(wpd, path.resolve(cfgDir, cfg.template), cfg);
    if (!args.input) {
        console.error('Usage: node iex_wpd_batch.js --input <folder of IEX plots> --out <folder> [--config config.json]');
        process.exit(1);
    }

    const inputRoot = path.resolve(args.input);
    const inputDir = fs.statSync(inputRoot).isDirectory() ? inputRoot : path.dirname(inputRoot);
    const files = listImages(inputRoot);
    const outDir = path.resolve(args.out || './digitized');
    fs.mkdirSync(outDir, { recursive: true });
    console.log(`WebPlotDigitizer core loaded from ${wpdDir}`);
    console.log(`Digitizing ${files.length} image(s) -> ${outDir}   (layout: ${cfg.layout})`);

    const ctx = { inputRoot: inputDir, ocr };
    if (cfg.outputs.combinedCsv) {
        ctx.allPoints = fs.createWriteStream(path.join(outDir, 'all_points.csv'));
        ctx.allPoints.write(`date,block,series,${cfg.xName},${cfg.yName}\n`);
    }
    if (cfg.outputs.combinedGrid && cfg.priceGrid) {
        ctx.allGrid = fs.createWriteStream(path.join(outDir, 'all_grid.csv'));
        ctx.allGrid.write(`date,block,${cfg.yName},${cfg.series.map(s => `${s.name}_${cfg.xName}`).join(',')}\n`);
    }

    const rows = [];
    let nWarn = 0, nFail = 0;
    const t0 = Date.now();
    files.forEach((f, i) => {
        try {
            const s = processImage(wpd, f, cfg, outDir, ctx);
            rows.push(s);
            if (s.warnings) { nWarn++; console.log(`  WARN ${s.image}: ${s.warnings}`); }
        } catch (e) {
            nFail++;
            rows.push({ ...parseIEXName(f), image: path.relative(inputDir, f), error: e.message });
            console.log(`  FAIL ${path.relative(inputDir, f)}: ${e.message}`);
        }
        if ((i + 1) % 100 === 0 || i + 1 === files.length) console.log(`  ${i + 1}/${files.length} done (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    });
    if (ctx.allPoints) ctx.allPoints.end();
    if (ctx.allGrid) ctx.allGrid.end();
    const keys = [...new Set(rows.flatMap(r => Object.keys(r)))];
    writeCSV(path.join(outDir, 'summary.csv'), keys, rows.map(r => keys.map(k => r[k])));
    console.log(`Done: ${files.length - nFail} digitized (${nWarn} with warnings), ${nFail} failed. See ${path.join(outDir, 'summary.csv')}`);
}

if (require.main === module) {
    try { main(); } catch (e) { console.error('ERROR:', e.message); process.exit(1); }
}
