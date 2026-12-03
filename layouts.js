// KeyTile layouts: pure geometry, no GNOME imports (shared by extension.js and prefs.js,
// and testable with plain gjs).
//
// Every function takes the usable box (work area already inset by the outer gap) and
// returns one rect {x, y, width, height} per window, in window order.

export const LAYOUTS = [
    {id: 'master-stack', label: 'Main + stack'},
    {id: 'dwindle', label: 'Dwindle'},
    {id: 'columns', label: 'Columns'},
    {id: 'grid', label: 'Grid'},
    {id: 'monocle', label: 'Monocle'},
];

export const LAYOUT_IDS = LAYOUTS.map(l => l.id);

export function layoutLabel(id) {
    return LAYOUTS.find(l => l.id === id)?.label ?? id;
}

export function nextLayout(id) {
    return LAYOUT_IDS[(LAYOUT_IDS.indexOf(id) + 1) % LAYOUT_IDS.length];
}

// Split `size` into two parts separated by `gap`; the first gets `frac` of the space.
export function splitSpan(size, gap, frac) {
    const first = Math.round((size - gap) * frac);
    return [first, size - first - gap];
}

// Divide [start, start + size) into parts proportional to `weights`, `gap` apart.
// The last part takes the remainder so rounding never leaves a seam.
function distribute(start, size, gap, weights) {
    const total = weights.reduce((s, w) => s + w, 0);
    const avail = size - gap * (weights.length - 1);
    const out = [];
    let pos = start;
    weights.forEach((w, i) => {
        const len = i === weights.length - 1 ? start + size - pos : Math.round(avail * w / total);
        out.push([pos, len]);
        pos += len + gap;
    });
    return out;
}

// One main window on the left (`ratio` of the width), the rest stacked on the right.
export function masterStack(n, box, gap, ratio, weights) {
    if (n === 1)
        return [{...box}];
    const [mw, sw] = splitSpan(box.width, gap, ratio);
    const rects = [{x: box.x, y: box.y, width: mw, height: box.height}];
    const sx = box.x + mw + gap;
    for (const [y, h] of distribute(box.y, box.height, gap, weights.slice(1)))
        rects.push({x: sx, y, width: sw, height: h});
    return rects;
}

// Window k takes the first part of split k; the rest continue in the second part.
// Each split cuts the remaining box along its longer side: 'h' = side by side,
// 'v' = stacked. fracAt(k) is the first part's share of split k.
export function dwindle(n, box, gap, fracAt) {
    const rects = [], axes = [];
    let rest = {...box};
    for (let k = 0; k < n - 1; k++) {
        const axis = rest.width >= rest.height ? 'h' : 'v';
        axes.push(axis);
        if (axis === 'h') {
            const [a, b] = splitSpan(rest.width, gap, fracAt(k));
            rects.push({x: rest.x, y: rest.y, width: a, height: rest.height});
            rest = {x: rest.x + a + gap, y: rest.y, width: b, height: rest.height};
        } else {
            const [a, b] = splitSpan(rest.height, gap, fracAt(k));
            rects.push({x: rest.x, y: rest.y, width: rest.width, height: a});
            rest = {x: rest.x, y: rest.y + a + gap, width: rest.width, height: b};
        }
    }
    rects.push(rest);
    return {rects, axes};
}

// The axis columns() lays windows along: 'h' = side by side, 'v' = rows.
export function columnsAxis(box) {
    return box.width >= box.height ? 'h' : 'v';
}

// All windows side by side (rows on a portrait display), sized by `weights`.
export function columns(n, box, gap, weights) {
    if (columnsAxis(box) === 'h')
        return distribute(box.x, box.width, gap, weights).map(([x, w]) => ({x, y: box.y, width: w, height: box.height}));
    return distribute(box.y, box.height, gap, weights).map(([y, h]) => ({x: box.x, y, width: box.width, height: h}));
}

function gridLandscape(n, box, gap) {
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    const rowSpans = distribute(box.y, box.height, gap, Array(rows).fill(1));
    const rects = [];
    rowSpans.forEach(([y, h], r) => {
        const count = r === rows - 1 ? n - cols * (rows - 1) : cols;
        for (const [x, w] of distribute(box.x, box.width, gap, Array(count).fill(1)))
            rects.push({x, y, width: w, height: h});
    });
    return rects;
}

// About √n × √n cells; the last row's windows stretch to fill it. Portrait displays
// get the transposed grid (columns of cells, last column stretched).
export function grid(n, box, gap) {
    if (box.width >= box.height)
        return gridLandscape(n, box, gap);
    const t = r => ({x: r.y, y: r.x, width: r.height, height: r.width});
    return gridLandscape(n, t(box), gap).map(t);
}

// Every window fills the box.
export function monocle(n, box) {
    return Array.from({length: n}, () => ({...box}));
}

// Rects for `n` windows in layout `id`.
//   ratio:   main column share (master-stack) / first split (dwindle)
//   weights: per-window size weights (master-stack stack, columns)
//   fracAt:  dwindle split shares; defaults to `ratio` for the first split, 0.5 after
export function arrange(id, n, box, gap, {ratio = 0.5, weights = null, fracAt = null} = {}) {
    if (n === 0)
        return [];
    weights ??= Array(n).fill(1);
    switch (id) {
    case 'dwindle':
        return dwindle(n, box, gap, fracAt ?? (k => k === 0 ? ratio : 0.5)).rects;
    case 'columns':
        return columns(n, box, gap, weights);
    case 'grid':
        return grid(n, box, gap);
    case 'monocle':
        return monocle(n, box);
    default:
        return masterStack(n, box, gap, ratio, weights);
    }
}
