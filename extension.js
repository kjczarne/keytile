// KeyTile — minimal keyboard-only tiling for GNOME Shell.
//
// Tiling is scoped to ONE monitor on ONE workspace (a "group"). Toggling it on the
// current monitor/workspace never affects any other monitor or workspace.
//
//   Super+T          tile / untile the group under focus (restores original geometry)
//   Super+Alt+Space  next layout for that group (see layouts.js)
//   Super+Z          zoom / unzoom the focused tiled window (like tmux prefix + z)
//   Super+Enter      arrange mode for that group:
//                    arrows or hjkl = focus, Shift+dir = move, Ctrl+dir = resize,
//                    Space = next layout, Enter / Esc / Super+Enter = leave
//                    (also leaves after inactivity)
//
// Arrange mode deliberately does NOT take a modal grab. It grabs only its own keys
// as global accelerators for as long as it is active, so the rest of the desktop
// (mouse, other shortcuts, lock screen) keeps working even if something goes wrong.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {LAYOUT_IDS, arrange, columnsAxis, dwindle, layoutLabel, nextLayout} from './layouts.js';

const RATIO_STEP = 0.05;
const WEIGHT_STEP = 1.25;
const SETTLE_MS = 160;   // second layout pass for windows that apply unmaximize asynchronously
const ADOPT_MS = 150;    // new windows are not fully set up when they are created
const REPAIR_DELAYS = [250, 500, 1000]; // ms between placement checks after the settle pass
const TOLERANCE = 2;     // px

const DIRS = ['left', 'down', 'up', 'right'];
const ARROW = {left: '←', right: '→', up: '↑', down: '↓'};
const KEY_GLYPH = {Left: '←', Down: '↓', Up: '↑', Right: '→'};
const MODIFIER = {Shift: '<Shift>', Control: '<Control>', Alt: '<Alt>'};
const MODIFIER_LABEL = {Shift: 'Shift', Control: 'Ctrl', Alt: 'Alt'};

// Global shortcuts (gsettings keys of type 'as'), all user-configurable in Preferences.
const KEYBINDINGS = [
    'toggle-tiling', 'arrange-mode', 'cycle-layout', 'toggle-zoom',
    ...DIRS.map(d => `focus-${d}`),
    ...DIRS.map(d => `move-${d}`),
    ...DIRS.map(d => `resize-${d}`),
];

// ---------------------------------------------------------------------------
// Helpers

// Mutter 49 removed get_maximized() and the flags argument of (un)maximize().
function newMaximizeApi(win) {
    return typeof win.is_maximized === 'function';
}

function isFullyMaximized(win) {
    return win.maximized_horizontally && win.maximized_vertically;
}

function unmaximize(win) {
    if (!win.maximized_horizontally && !win.maximized_vertically)
        return;
    if (typeof win.set_unmaximize_flags === 'function')
        win.set_unmaximize_flags(Meta.MaximizeFlags.BOTH);
    else if (newMaximizeApi(win))
        win.unmaximize();
    else
        win.unmaximize(Meta.MaximizeFlags.BOTH);
}

function maximize(win) {
    if (newMaximizeApi(win))
        win.maximize();
    else
        win.maximize(Meta.MaximizeFlags.BOTH);
}

function isAlive(win) {
    try {
        return win !== null && win.get_compositor_private() !== null;
    } catch (e) {
        return false;
    }
}

function frameRect(win) {
    const r = win.get_frame_rect();
    return {x: r.x, y: r.y, width: r.width, height: r.height};
}

function center(r) {
    return {x: r.x + r.width / 2, y: r.y + r.height / 2};
}

// Nearest rect whose centre lies in `dir` from `from`, penalising off-axis distance.
// `rects` is a Map(win -> rect).
function neighbour(from, rects, dir) {
    const r0 = rects.get(from);
    if (!r0)
        return null;
    const c0 = center(r0);
    let best = null, bestScore = Infinity;
    for (const [w, r] of rects) {
        if (w === from)
            continue;
        const c = center(r);
        const dx = c.x - c0.x, dy = c.y - c0.y;
        let along, across;
        switch (dir) {
        case 'left':  along = -dx; across = dy; break;
        case 'right': along = dx;  across = dy; break;
        case 'up':    along = -dy; across = dx; break;
        case 'down':  along = dy;  across = dx; break;
        }
        if (along <= 1)
            continue;
        // Prefer windows that overlap on the perpendicular axis (true neighbours);
        // otherwise only accept those within a 45° cone of the direction.
        const horizontal = dir === 'left' || dir === 'right';
        const overlap = horizontal
            ? Math.min(r0.y + r0.height, r.y + r.height) - Math.max(r0.y, r.y)
            : Math.min(r0.x + r0.width, r.x + r.width) - Math.max(r0.x, r.x);
        if (overlap <= 0 && along < Math.abs(across))
            continue;
        const score = along + 2 * Math.abs(across) + (overlap > 0 ? 0 : 100000);
        if (score < bestScore) {
            bestScore = score;
            best = w;
        }
    }
    return best;
}

// '#rrggbb', '#rgb', 'rgb(r,g,b)', 'rgba(r,g,b,a)' -> [r, g, b]
function parseColor(s) {
    s = (s || '').trim();
    let m = /^#([0-9a-f]{6})$/i.exec(s);
    if (m) {
        const n = parseInt(m[1], 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    m = /^#([0-9a-f]{3})$/i.exec(s);
    if (m)
        return [...m[1]].map(c => parseInt(c + c, 16));
    m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
    if (m)
        return [m[1], m[2], m[3]].map(v => Math.round(Number(v)));
    return [53, 132, 228];
}

// Some clients end up somewhere other than where move_resize_frame() put them. Firefox on
// GNOME 50 Wayland is the known case (Mozilla bug 2059949): the size is right but the window
// lands at a wrong position, re-issuing the same move_resize does not help, and a plain
// titlebar drag (a pure move) does. So: check where each window actually is; if only the
// position is off, do a pure move (stepping through a neighbouring position so it is never
// a no-op); if the size is off, re-issue the resize once more first. Gives up after a few
// passes, e.g. when an app's minimum size is larger than its slot.
function verifyPlacement(getTargets, schedule, isCurrent, log, attempt = 0) {
    if (!isCurrent())
        return;
    let pending = false;
    for (const [w, r] of getTargets()) {
        if (!isAlive(w) || w.minimized || w.is_fullscreen())
            continue;
        const f = frameRect(w);
        const posOff = Math.abs(f.x - r.x) > TOLERANCE || Math.abs(f.y - r.y) > TOLERANCE;
        const sizeOff = Math.abs(f.width - r.width) > TOLERANCE || Math.abs(f.height - r.height) > TOLERANCE;
        if (!posOff && !sizeOff)
            continue;
        log(`"${w.get_wm_class()}" wanted ${r.x},${r.y} ${r.width}x${r.height}, ` +
            `is at ${f.x},${f.y} ${f.width}x${f.height} (check ${attempt + 1})`);
        if (attempt >= REPAIR_DELAYS.length)
            continue;
        if (posOff && (attempt > 0 || !sizeOff)) {
            unmaximize(w);
            w.move_frame(true, r.x + 1, r.y + 1);
            w.move_frame(true, r.x, r.y);
            pending = true;
        } else if (sizeOff && attempt < 2) {
            unmaximize(w);
            w.move_resize_frame(true, r.x, r.y, r.width, r.height);
            pending = true;
        }
    }
    if (pending && attempt < REPAIR_DELAYS.length)
        schedule(REPAIR_DELAYS[attempt], () => verifyPlacement(getTargets, schedule, isCurrent, log, attempt + 1));
}

// e.g. "release Super  ·  ←↓↑→ / hjkl focus  ·  Shift move  ·  Ctrl resize  ·  Enter / Esc done"
function arrangeHint(settings) {
    const keys = Object.fromEntries(DIRS.map(d => [d, settings.get_strv(`arrange-key-${d}`).filter(k => k)]));
    const glyph = k => KEY_GLYPH[k] ?? k;
    const n = keys.left.length;
    let focus;
    if (n > 0 && DIRS.every(d => keys[d].length === n)) {
        // Parallel sets, e.g. "←↓↑→ / hjkl"
        focus = [...Array(n).keys()].map(i => DIRS.map(d => glyph(keys[d][i])).join('')).join(' / ');
    } else {
        // Uneven, e.g. "left a · down ↓ j · up ↑ k · right d"
        focus = DIRS.map(d => `${d} ${keys[d].map(glyph).join(' ') || '—'}`).join(' · ');
    }
    const sets = [focus];
    const mv = MODIFIER_LABEL[settings.get_string('arrange-move-modifier')] ?? 'Shift';
    const rs = MODIFIER_LABEL[settings.get_string('arrange-resize-modifier')] ?? 'Ctrl';
    return `release Super  ·  ${sets.join(' / ')} focus  ·  ${mv} move  ·  ${rs} resize  ·  Space layout  ·  Enter / Esc done`;
}

function clampRatio(r) {
    return Math.min(0.85, Math.max(0.15, r));
}

// St.BoxLayout got an `orientation` property in GNOME 48; `vertical` before that.
function vbox(params) {
    const box = new St.BoxLayout(params);
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function rgba(rgb, a) {
    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a.toFixed(3)})`;
}

// ---------------------------------------------------------------------------
// Focus border

class FocusBorder {
    constructor(settings) {
        this._settings = settings;
        this._win = null;
        this._winSignals = [];
        this._arrange = false;

        this._actor = new St.Widget({reactive: false, visible: false});
        global.window_group.add_child(this._actor);
        this._applyStyle();

        this._signals = [
            [global.display, global.display.connect('notify::focus-window', () => this._track())],
            [global.display, global.display.connect('restacked', () => this._update())],
            [global.workspace_manager, global.workspace_manager.connect('active-workspace-changed', () => this._update())],
            [Main.overview, Main.overview.connect('showing', () => this._update())],
            [Main.overview, Main.overview.connect('hidden', () => this._update())],
            [this._settings, this._settings.connect('changed', () => {
                this._applyStyle();
                this._update();
            })],
        ];
        this._track();
    }

    setArrangeMode(on) {
        this._arrange = on;
        this._applyStyle();
        this._update();
    }

    _applyStyle() {
        const w = this._settings.get_int('border-width');
        const r = this._settings.get_int('border-radius');
        const color = parseColor(this._settings.get_string(this._arrange ? 'arrange-border-color' : 'border-color'));
        this._actor.set_style(`border: ${w}px solid ${rgba(color, 1)}; border-radius: ${r}px;`);
    }

    _untrack() {
        for (const [obj, id] of this._winSignals) {
            try {
                obj.disconnect(id);
            } catch (e) {}
        }
        this._winSignals = [];
        this._win = null;
    }

    _track() {
        this._untrack();
        const win = global.display.get_focus_window();
        if (win && isAlive(win)) {
            this._win = win;
            for (const sig of ['position-changed', 'size-changed', 'notify::minimized', 'notify::fullscreen', 'workspace-changed'])
                this._winSignals.push([win, win.connect(sig, () => this._update())]);
            this._winSignals.push([win, win.connect('unmanaged', () => {
                this._untrack();
                this._update();
            })]);
        }
        this._update();
    }

    _update() {
        const win = this._win;
        const show = this._settings.get_boolean('highlight-enabled') &&
            win && isAlive(win) &&
            !win.minimized && !win.is_fullscreen() &&
            !Main.overview.visible &&
            win.located_on_workspace(global.workspace_manager.get_active_workspace());
        if (!show) {
            this._actor.hide();
            return;
        }
        const r = win.get_frame_rect();
        this._actor.set_position(r.x, r.y);
        this._actor.set_size(r.width, r.height);
        const winActor = win.get_compositor_private();
        if (winActor && winActor.get_parent() === global.window_group)
            global.window_group.set_child_above_sibling(this._actor, winActor);
        this._actor.show();
    }

    destroy() {
        this._untrack();
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        this._actor.destroy();
    }
}

// ---------------------------------------------------------------------------
// A tiled group: one monitor on one workspace (or, with "workspaces on primary
// display only", one secondary monitor, whose windows live on every workspace).

class Group {
    constructor(ext, key, ws, monitor) {
        this._ext = ext;
        this.key = key;
        this.ws = ws;               // Meta.Workspace, or null for a secondary monitor shared by all workspaces
        this.monitor = monitor;
        this.order = [];            // layout order; first visible window = master
        this.saved = new Map();     // win -> {rect, maximized}
        this.weights = new Map();   // win -> size weight (master-stack stack, columns)
        this.ratio = ext.settings.get_double('master-ratio'); // master width / first dwindle split
        this.splitRatios = [];      // dwindle split k >= 1 -> first part's share (default 0.5)
        this.layoutName = ext.settings.get_string('default-layout');
        this.lastFocused = null;    // where 'after-focused' inserts new windows
        this.zoomed = null;         // window filling the whole area (tmux-style zoom), or null
        this._winSignals = new Map();
        this._sources = new Set();
        this._queued = false;
        this._gen = 0;              // bumped on every layout; stale placement checks stop
        this._dropped = false;
        this.onLayout = null;       // callback for the arrange overlay

        const wins = global.display.list_all_windows().filter(w => ext.isTileable(w) && ext.keyOf(w) === key);
        wins.sort((a, b) => {
            const ra = frameRect(a), rb = frameRect(b);
            return ra.x - rb.x || ra.y - rb.y;
        });
        for (const w of wins)
            this.add(w, true);
        this.layout();
    }

    has(win) {
        return this.order.includes(win);
    }

    // saveGeometry: true for windows present when tiling starts (kept in on-screen
    // order, restored on untile); false for windows that join later, which are
    // placed according to the 'new-window-position' setting.
    add(win, saveGeometry) {
        if (this.has(win))
            return;
        if (saveGeometry) {
            this.saved.set(win, {rect: frameRect(win), maximized: isFullyMaximized(win)});
            this.order.push(win);
        } else {
            this._insert(win);
            this.zoomed = null; // as in tmux: a new pane ends the zoom
        }
        this.weights.set(win, 1);
        // A new window usually has focus before it is adopted; that focus change
        // happened while it was not ours, so record it here.
        if (global.display.get_focus_window() === win)
            this.lastFocused = win;
        this._ext.claim(win, this);
        // Half-screen snapping (Super+←/→) fights the layout: snap the window back into its slot.
        // A full maximize is left alone until the next layout pass.
        const snapBack = () => {
            if (win.maximized_horizontally !== win.maximized_vertically)
                this.queueLayout();
        };
        this._winSignals.set(win, [
            win.connect('notify::minimized', () => {
                if (this.zoomed === win)
                    this.zoomed = null;
                this.queueLayout();
            }),
            win.connect('notify::fullscreen', () => this.queueLayout()),
            win.connect('notify::maximized-vertically', snapBack),
            win.connect('notify::maximized-horizontally', snapBack),
        ]);
    }

    _insert(win) {
        const pos = this._ext.settings.get_string('new-window-position');
        if (pos === 'main')
            this.order.unshift(win);
        else if (pos === 'after-focused' && this.has(this.lastFocused))
            this.order.splice(this.order.indexOf(this.lastFocused) + 1, 0, win);
        else
            this.order.push(win);
    }

    remove(win) {
        const i = this.order.indexOf(win);
        if (i < 0)
            return;
        this.order.splice(i, 1);
        this.weights.delete(win);
        this.saved.delete(win);
        if (this.lastFocused === win)
            this.lastFocused = null;
        if (this.zoomed === win)
            this.zoomed = null;
        for (const id of this._winSignals.get(win) ?? []) {
            try {
                win.disconnect(id);
            } catch (e) {}
        }
        this._winSignals.delete(win);
        this._ext.release(win, this);
        this.queueLayout();
    }

    visibleWindows() {
        return this.order.filter(w => isAlive(w) && !w.minimized && !w.is_fullscreen());
    }

    workArea() {
        const ws = this.ws ?? global.workspace_manager.get_active_workspace();
        return ws.get_work_area_for_monitor(this.monitor);
    }

    // Work area inset by the outer gap.
    _box(gap) {
        const a = this.workArea();
        return {x: a.x + gap, y: a.y + gap, width: a.width - 2 * gap, height: a.height - 2 * gap};
    }

    _splitFrac(k) {
        return k === 0 ? this.ratio : this.splitRatios[k] ?? 0.5;
    }

    // Where windows are placed: the layout, with a zoomed window over the whole area
    // (the others keep their slots behind it, so unzooming is instant).
    computeRects() {
        const rects = this.layoutRects();
        if (this.zoomed && rects.has(this.zoomed))
            rects.set(this.zoomed, this._box(this._ext.settings.get_int('gap')));
        return rects;
    }

    // The layout's slots, ignoring zoom: what direction keys and the overlay go by.
    layoutRects() {
        const gap = this._ext.settings.get_int('gap');
        const wins = this.visibleWindows();
        const rects = new Map();
        const list = arrange(this.layoutName, wins.length, this._box(gap), gap, {
            ratio: this.ratio,
            weights: wins.map(w => this.weights.get(w)),
            fracAt: k => this._splitFrac(k),
        });
        wins.forEach((w, i) => {
            const r = list[i];
            // Many windows plus a large gap could squeeze a slot to nothing.
            rects.set(w, {x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height)});
        });
        return rects;
    }

    setLayout(name) {
        this.layoutName = LAYOUT_IDS.includes(name) ? name : LAYOUT_IDS[0];
        for (const w of this.order)
            this.weights.set(w, 1);
        this.splitRatios = [];
        this.zoomed = null;
        this.layout();
    }

    // Zoom `win` (null = unzoom). Re-lays out only if something changed.
    setZoom(win) {
        const next = win && this.visibleWindows().includes(win) ? win : null;
        if (next === this.zoomed)
            return;
        this.zoomed = next;
        this.layout();
    }

    // The window reached from `win` in `dir`. Monocle stacks every window in one
    // slot, so there left/up is the previous window and right/down the next.
    neighbourOf(win, dir) {
        if (this.layoutName === 'monocle') {
            const wins = this.visibleWindows();
            const i = wins.indexOf(win);
            if (i < 0)
                return null;
            return wins[dir === 'left' || dir === 'up' ? i - 1 : i + 1] ?? null;
        }
        return neighbour(win, this.layoutRects(), dir);
    }

    // Topmost visible member (the one you see in Monocle).
    topWindow() {
        const wins = this.visibleWindows();
        if (wins.length === 0)
            return null;
        return global.display.sort_windows_by_stacking(wins).at(-1) ?? null;
    }

    _timeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._sources.delete(id);
            try {
                fn();
            } catch (e) {
                logError(e, 'KeyTile');
            }
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    queueLayout() {
        if (this._queued)
            return;
        this._queued = true;
        this._timeout(30, () => {
            this._queued = false;
            this.layout();
        });
    }

    layout() {
        const gen = ++this._gen;
        const apply = () => {
            for (const [w, r] of this.computeRects()) {
                if (!isAlive(w))
                    continue;
                unmaximize(w);
                w.move_resize_frame(true, r.x, r.y, r.width, r.height);
            }
        };
        apply();
        this._timeout(SETTLE_MS, () => {
            if (gen !== this._gen)
                return;
            apply();
            this._timeout(REPAIR_DELAYS[0], () => verifyPlacement(
                () => this.computeRects(),
                (ms, fn) => this._timeout(ms, fn),
                () => gen === this._gen && !this._dropped,
                msg => this._ext.debug(msg)));
        });
        this.onLayout?.();
    }

    swap(win, other) {
        const i = this.order.indexOf(win), j = this.order.indexOf(other);
        if (i < 0 || j < 0)
            return;
        [this.order[i], this.order[j]] = [this.order[j], this.order[i]];
        const wi = this.weights.get(win);
        this.weights.set(win, this.weights.get(other));
        this.weights.set(other, wi);
        this.layout();
    }

    // master-stack: left/right move the main divider, up/down resize a stack window.
    // dwindle:      move the nearest divider on that axis (the window's own split
    //               first, then its ancestors') in the direction pressed.
    // columns:      along the row, right/down grows the window, left/up shrinks it.
    // grid, monocle: nothing to resize.
    resize(win, dir) {
        const wins = this.visibleWindows();
        const i = wins.indexOf(win);
        if (wins.length < 2 || i < 0)
            return;
        const horizontal = dir === 'left' || dir === 'right';
        const forward = dir === 'right' || dir === 'down';
        const step = forward ? RATIO_STEP : -RATIO_STEP;
        switch (this.layoutName) {
        case 'master-stack':
            if (horizontal) {
                this.ratio = clampRatio(this.ratio + step);
            } else {
                if (i === 0 || wins.length < 3)
                    return; // the master and a lone stack window span the full height
                this._scaleWeight(win, forward);
            }
            break;
        case 'dwindle': {
            const gap = this._ext.settings.get_int('gap');
            const {axes} = dwindle(wins.length, this._box(gap), gap, k => this._splitFrac(k));
            const want = horizontal ? 'h' : 'v';
            let k = Math.min(i, wins.length - 2);
            while (k >= 0 && axes[k] !== want)
                k--;
            if (k < 0)
                return;
            const f = clampRatio(this._splitFrac(k) + step);
            if (k === 0)
                this.ratio = f;
            else
                this.splitRatios[k] = f;
            break;
        }
        case 'columns': {
            const gap = this._ext.settings.get_int('gap');
            if (horizontal !== (columnsAxis(this._box(gap)) === 'h'))
                return;
            this._scaleWeight(win, forward);
            break;
        }
        default:
            return;
        }
        this.layout();
    }

    _scaleWeight(win, grow) {
        const f = grow ? WEIGHT_STEP : 1 / WEIGHT_STEP;
        this.weights.set(win, Math.min(8, Math.max(0.125, this.weights.get(win) * f)));
    }

    _disconnectAll() {
        this._dropped = true;
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        for (const [win, ids] of this._winSignals) {
            for (const id of ids) {
                try {
                    win.disconnect(id);
                } catch (e) {}
            }
            this._ext.release(win, this);
        }
        this._winSignals.clear();
        this.onLayout = null;
    }

    // Untile: return windows that existed before tiling to their original geometry.
    restore() {
        const saved = [...this.saved].filter(([w]) => isAlive(w));
        this._disconnectAll();
        const apply = () => {
            for (const [w, s] of saved) {
                if (!isAlive(w))
                    continue;
                unmaximize(w);
                w.move_resize_frame(true, s.rect.x, s.rect.y, s.rect.width, s.rect.height);
            }
        };
        apply();
        const ext = this._ext;
        ext.addTimeout(SETTLE_MS, () => {
            apply();
            for (const [w, s] of saved) {
                if (s.maximized && isAlive(w))
                    maximize(w);
            }
            ext.addTimeout(REPAIR_DELAYS[0], () => verifyPlacement(
                () => new Map(saved
                    .filter(([w, s]) => !s.maximized && !ext.groupOf(w))
                    .map(([w, s]) => [w, s.rect])),
                (ms, fn) => ext.addTimeout(ms, fn),
                () => true,
                msg => ext.debug(msg)));
        });
    }

    // Forget without moving anything (extension disabled, monitor gone, ...).
    drop() {
        this._disconnectAll();
    }
}

// ---------------------------------------------------------------------------
// Arrange-mode overlay: tints every slot of the group at its destination,
// highlights the active window and labels the neighbours with the arrow key
// that reaches them (focus with the arrow, move there with Shift+arrow).

class ArrangeOverlay {
    constructor(ext, group) {
        this._ext = ext;
        this._group = group;
        this._root = new St.Widget({reactive: false});
        Main.uiGroup.add_child(this._root);
        this._dim = new St.Widget({reactive: false});
        this._root.add_child(this._dim);
        this._slots = [];

        this._hint = new St.BoxLayout({style_class: 'keytile-hint', reactive: false});
        this._hintTitle = new St.Label({style_class: 'keytile-hint-title'});
        this._hint.add_child(this._hintTitle);
        this._hint.add_child(new St.Label({text: arrangeHint(ext.settings)}));
        this._root.add_child(this._hint);
        this.update();
    }

    _updateHint() {
        this._hintTitle.text = `ARRANGE · ${layoutLabel(this._group.layoutName).toUpperCase()}   `;
        const mon = Main.layoutManager.monitors[this._group.monitor];
        const [, natW] = this._hint.get_preferred_width(-1);
        this._hint.set_position(Math.round(mon.x + (mon.width - natW) / 2), mon.y + 48);
    }

    update() {
        for (const a of this._slots)
            a.destroy();
        this._slots = [];
        this._updateHint();

        const s = this._ext.settings;
        const show = s.get_boolean('overlay-enabled');
        this._root.visible = true;
        this._dim.visible = show;
        if (!show)
            return;

        const strength = s.get_int('overlay-opacity') / 100;
        const base = parseColor(s.get_string('border-color'));
        const accent = parseColor(s.get_string('arrange-border-color'));
        const radius = s.get_int('border-radius');

        const mon = Main.layoutManager.monitors[this._group.monitor];
        this._dim.set_position(mon.x, mon.y);
        this._dim.set_size(mon.width, mon.height);
        this._dim.set_style(`background-color: rgba(0,0,0,${(0.35 * strength).toFixed(3)});`);

        const g = this._group;
        let rects = g.layoutRects();
        const focus = global.display.get_focus_window();
        const active = rects.has(focus) ? focus : null;

        // Monocle: every slot is the same rect, so draw only the one on top,
        // tagged with its place in the cycle.
        let position = '';
        if (g.layoutName === 'monocle' && rects.size > 0) {
            const shown = active ?? g.topWindow();
            const wins = g.visibleWindows();
            position = `  ·  ${wins.indexOf(shown) + 1} / ${wins.length}`;
            rects = new Map([[shown, rects.get(shown)]]);
        }

        // Which arrow reaches which neighbour from the active window.
        const arrows = new Map();
        if (active) {
            for (const dir of Object.keys(ARROW)) {
                const n = g.neighbourOf(active, dir);
                if (n)
                    arrows.set(n, [...(arrows.get(n) ?? []), ARROW[dir]]);
            }
        }

        for (const [w, r] of rects) {
            const isActive = w === active;
            const color = isActive ? accent : base;
            const slot = new St.Widget({
                reactive: false,
                layout_manager: new Clutter.BinLayout(),
                x: r.x, y: r.y, width: r.width, height: r.height,
            });
            slot.set_style(
                `background-color: ${rgba(color, (isActive ? 0.45 : 0.18) * strength + (isActive ? 0.05 : 0))};` +
                `border: ${isActive ? 4 : 2}px solid ${rgba(color, isActive ? 1 : 0.7)};` +
                `border-radius: ${radius}px;`);

            const box = vbox({
                reactive: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'keytile-slot-box',
            });
            if (isActive) {
                box.add_child(new St.Label({text: `ACTIVE${position}`, style_class: 'keytile-slot-tag', x_align: Clutter.ActorAlign.CENTER}));
            } else if (arrows.has(w)) {
                box.add_child(new St.Label({text: arrows.get(w).join(' '), style_class: 'keytile-slot-arrow', x_align: Clutter.ActorAlign.CENTER}));
            }
            box.add_child(new St.Label({
                text: (w.get_title() ?? '').slice(0, 60),
                style_class: 'keytile-slot-title',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            slot.add_child(box);
            this._root.add_child(slot);
            this._slots.push(slot);
        }
        this._root.set_child_above_sibling(this._hint, null);
    }

    destroy() {
        this._root.destroy();
        this._slots = [];
    }
}

// ---------------------------------------------------------------------------
// Arrange mode: temporary global accelerators, no modal grab.

class ArrangeMode {
    constructor(ext, group) {
        this._ext = ext;
        this.group = group;
        this._actions = new Map();   // action id -> [verb, dir]
        this._timeoutId = 0;

        const settings = ext.settings;
        const mv = MODIFIER[settings.get_string('arrange-move-modifier')] ?? '<Shift>';
        let rs = MODIFIER[settings.get_string('arrange-resize-modifier')] ?? '<Control>';
        if (rs === mv)
            rs = mv === '<Control>' ? '<Shift>' : '<Control>';
        const accels = [];
        for (const dir of DIRS) {
            for (const k of settings.get_strv(`arrange-key-${dir}`)) {
                if (!k)
                    continue;
                accels.push([k, 'focus', dir]);
                accels.push([`${mv}${k}`, 'move', dir]);
                accels.push([`${rs}${k}`, 'resize', dir]);
            }
        }
        for (const k of ['Escape', 'Return', 'KP_Enter'])
            accels.push([k, 'exit', null]);
        accels.push(['space', 'cycle', null]);

        for (const [accel, verb, dir] of accels) {
            const action = global.display.grab_accelerator(accel, Meta.KeyBindingFlags.NONE);
            if (action === Meta.KeyBindingAction.NONE) {
                console.warn(`KeyTile: could not grab ${accel} (already used by another shortcut?)`);
                continue;
            }
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.NORMAL);
            this._actions.set(action, [verb, dir]);
        }

        this._signals = [
            [global.display, global.display.connect('accelerator-activated', (_d, action) => this._onAction(action))],
            [global.display, global.display.connect('notify::focus-window', () => this._onFocus())],
            [Main.overview, Main.overview.connect('showing', () => this._ext.endArrange())],
        ];

        this.overlay = new ArrangeOverlay(ext, group);
        group.onLayout = () => this.overlay?.update();
        ext.border?.setArrangeMode(true);
        this._armTimeout();

        if (!group.has(global.display.get_focus_window()))
            group.visibleWindows()[0]?.activate(global.get_current_time());
    }

    _armTimeout() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        const secs = this._ext.settings.get_int('arrange-timeout');
        if (secs > 0) {
            this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
                this._timeoutId = 0;
                this._ext.endArrange();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _onFocus() {
        // Focus moved elsewhere (mouse click on another monitor, a dialog...): give up quietly.
        const win = global.display.get_focus_window();
        if (win && !this.group.has(win) && win.get_window_type() === Meta.WindowType.NORMAL)
            this._ext.endArrange();
        else
            this.overlay?.update();
    }

    _onAction(action) {
        const entry = this._actions.get(action);
        if (!entry)
            return;
        try {
            this._run(...entry);
        } catch (e) {
            logError(e, 'KeyTile arrange');
            this._ext.endArrange();
        }
    }

    _run(verb, dir) {
        if (verb === 'exit') {
            this._ext.endArrange();
            return;
        }
        this._armTimeout();
        const g = this.group;
        if (verb === 'cycle') {
            g.setLayout(nextLayout(g.layoutName)); // redraws the overlay via onLayout
            return;
        }
        let win = global.display.get_focus_window();
        if (!g.has(win) || !g.visibleWindows().includes(win)) {
            win = g.visibleWindows()[0];
            win?.activate(global.get_current_time());
            this.overlay?.update();
            return;
        }
        if (verb === 'focus') {
            g.neighbourOf(win, dir)?.activate(global.get_current_time());
        } else if (verb === 'move') {
            const other = g.neighbourOf(win, dir);
            if (other)
                g.swap(win, other);
        } else if (verb === 'resize') {
            g.resize(win, dir);
        }
        this.overlay?.update();
    }

    destroy() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        for (const action of this._actions.keys()) {
            global.display.ungrab_accelerator(action);
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.NONE);
        }
        this._actions.clear();
        if (this.group.onLayout)
            this.group.onLayout = null;
        this.overlay?.destroy();
        this.overlay = null;
        this._ext.border?.setArrangeMode(false);
    }
}

// ---------------------------------------------------------------------------

export default class KeyTileExtension extends Extension {
    enable() {
        this.settings = this.getSettings();
        this._mutterSettings = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this._groups = new Map();      // key -> Group
        this._winGroup = new Map();    // win -> Group
        this._winSignals = new Map();  // win -> [ids] (tracking for claimed windows)
        this._wsIds = new Map();       // Meta.Workspace -> number
        this._nextWsId = 1;
        this._sources = new Set();
        this._arrange = null;
        this._toast = null;

        this.border = new FocusBorder(this.settings);
        this._bindKeys();

        const d = global.display, wm = global.workspace_manager;
        this._signals = [
            [d, d.connect('window-created', (_d, win) => this.addTimeout(ADOPT_MS, () => this._reassign(win)))],
            [d, d.connect('window-entered-monitor', (_d, _m, win) => this.addTimeout(30, () => this._reassign(win)))],
            [d, d.connect('grab-op-end', (_d, win) => {
                if (win && this._winGroup.has(win))
                    this.addTimeout(30, () => {
                        this._reassign(win);
                        this._winGroup.get(win)?.queueLayout(); // dragged by mouse: snap back
                    });
            })],
            [d, d.connect('notify::focus-window', () => {
                const win = d.get_focus_window();
                const g = win ? this._winGroup.get(win) : null;
                if (!g)
                    return; // dialogs, other displays, floating windows: zoom stays
                g.lastFocused = win;
                if (g.zoomed && g.zoomed !== win)
                    g.setZoom(null); // as in tmux: selecting another pane ends the zoom
            })],
            [d, d.connect('workareas-changed', () => this._forEachGroup(g => g.queueLayout()))],
            [wm, wm.connect('workspace-removed', () => this._pruneWorkspaces())],
            [wm, wm.connect('active-workspace-changed', () => {
                this.endArrange();
                // Secondary monitors shared by all workspaces use the active workspace's work area.
                this._forEachGroup(g => !g.ws && g.queueLayout());
            })],
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed', () => this._onMonitorsChanged())],
            [Main.sessionMode, Main.sessionMode.connect('updated', () => {
                if (Main.sessionMode.isLocked)
                    this.endArrange();
            })],
            [this.settings, this.settings.connect('changed', (_s, key) => this._onSettingChanged(key))],
            [this._mutterSettings, this._mutterSettings.connect('changed::workspaces-only-on-primary', () => this._untileAll(false))],
        ];
    }

    disable() {
        // Lock screen keeps the extension enabled (session-modes), so this runs on
        // user disable / logout only. Windows are left where they are.
        this.endArrange();
        this._unbindKeys();
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        this._untileAll(false);
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        this._toast?.destroy();
        this._toast = null;
        this.border.destroy();
        this.border = null;
        this._mutterSettings = null;
        this.settings = null;
    }

    // --- keybindings ---------------------------------------------------------

    _bindKey(name) {
        Main.wm.addKeybinding(name, this.settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL, () => this._safe(() => this._dispatch(name)));
    }

    _bindKeys() {
        for (const name of KEYBINDINGS)
            this._bindKey(name);
    }

    _unbindKeys() {
        for (const name of KEYBINDINGS)
            Main.wm.removeKeybinding(name);
    }

    _dispatch(name) {
        if (name === 'toggle-tiling')
            return this.toggle();
        if (name === 'arrange-mode')
            return this.startArrange();
        if (name === 'cycle-layout')
            return this.cycleLayout();
        if (name === 'toggle-zoom')
            return this.toggleZoom();
        const [verb, dir] = name.split('-');
        if (verb === 'focus')
            return this.focusDirection(dir);
        if (verb === 'move' || verb === 'resize')
            return this.groupAction(verb, dir);
        return undefined;
    }

    _onSettingChanged(key) {
        if (KEYBINDINGS.includes(key)) {
            Main.wm.removeKeybinding(key);
            this._bindKey(key);
        } else if (key.startsWith('arrange-key-') || key.endsWith('-modifier')) {
            this.endArrange(); // re-grabbed with the new keys next time
        } else if (key === 'gap') {
            this._forEachGroup(g => g.queueLayout());
        } else if (key === 'master-ratio') {
            const r = this.settings.get_double('master-ratio');
            this._forEachGroup(g => {
                g.ratio = r;
                g.queueLayout();
            });
        } else if (key === 'default-layout') {
            const l = this.settings.get_string('default-layout');
            this._forEachGroup(g => g.setLayout(l));
        } else if (this._arrange) {
            this._arrange.overlay?.update();
        }
    }

    debug(msg) {
        if (this.settings?.get_boolean('debug-logging'))
            console.log(`KeyTile: ${msg}`);
    }

    groupOf(win) {
        return this._winGroup.get(win) ?? null;
    }

    _safe(fn) {
        try {
            fn();
        } catch (e) {
            logError(e, 'KeyTile');
            this.endArrange();
        }
    }

    // --- group bookkeeping ----------------------------------------------------

    addTimeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._sources.delete(id);
            this._safe(fn);
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    _forEachGroup(fn) {
        for (const g of this._groups.values())
            fn(g);
    }

    _wsId(ws) {
        if (!this._wsIds.has(ws))
            this._wsIds.set(ws, this._nextWsId++);
        return this._wsIds.get(ws);
    }

    _onlyPrimary() {
        return this._mutterSettings.get_boolean('workspaces-only-on-primary');
    }

    // Group key for a window, or null if it cannot be tiled by position.
    keyOf(win) {
        if (!isAlive(win))
            return null;
        const m = win.get_monitor();
        if (m < 0)
            return null;
        if (win.is_on_all_workspaces()) {
            // Pinned by the user ("Always on visible workspace"): never tiled.
            if (win.is_always_on_all_workspaces())
                return null;
            return `all:${m}`; // secondary monitor with workspaces on primary only
        }
        const ws = win.get_workspace();
        return ws ? `${this._wsId(ws)}:${m}` : null;
    }

    // The group under the user's attention: focused window's monitor, else the pointer's.
    _activeTarget() {
        const ws = global.workspace_manager.get_active_workspace();
        const focus = global.display.get_focus_window();
        const m = focus && focus.located_on_workspace(ws) ? focus.get_monitor() : global.display.get_current_monitor();
        if (this._onlyPrimary() && m !== Main.layoutManager.primaryIndex)
            return {key: `all:${m}`, ws: null, monitor: m};
        return {key: `${this._wsId(ws)}:${m}`, ws, monitor: m};
    }

    isTileable(win) {
        return isAlive(win) &&
            win.get_window_type() === Meta.WindowType.NORMAL &&
            !win.get_transient_for() &&
            !win.is_skip_taskbar() &&
            !win.is_always_on_all_workspaces() &&
            // allows_resize() is false for maximized windows; check the WM hint instead.
            (win.resizeable ?? true);
    }

    claim(win, group) {
        this._winGroup.set(win, group);
        if (this._winSignals.has(win))
            return;
        const reassign = () => this.addTimeout(30, () => this._reassign(win));
        this._winSignals.set(win, [
            win.connect('workspace-changed', reassign),
            win.connect('notify::on-all-workspaces', reassign),
            win.connect('unmanaged', () => this._winGroup.get(win)?.remove(win)),
        ]);
    }

    release(win, group) {
        if (this._winGroup.get(win) !== group)
            return;
        this._winGroup.delete(win);
        for (const id of this._winSignals.get(win) ?? []) {
            try {
                win.disconnect(id);
            } catch (e) {}
        }
        this._winSignals.delete(win);
    }

    // Put a window into the group it now belongs to (or none).
    _reassign(win) {
        if (!isAlive(win))
            return;
        const key = this.isTileable(win) ? this.keyOf(win) : null;
        const cur = this._winGroup.get(win);
        if (cur && cur.key === key)
            return;
        cur?.remove(win);
        const target = key ? this._groups.get(key) : null;
        if (target) {
            target.add(win, false);
            target.queueLayout();
        }
    }

    _pruneWorkspaces() {
        const wm = global.workspace_manager;
        const alive = new Set();
        for (let i = 0; i < wm.get_n_workspaces(); i++)
            alive.add(wm.get_workspace_by_index(i));
        for (const [key, g] of this._groups) {
            if (g.ws && !alive.has(g.ws)) {
                if (this._arrange?.group === g)
                    this.endArrange();
                g.drop();
                this._groups.delete(key);
            }
        }
        for (const ws of this._wsIds.keys()) {
            if (!alive.has(ws))
                this._wsIds.delete(ws);
        }
    }

    _onMonitorsChanged() {
        this.endArrange();
        const n = Main.layoutManager.monitors.length;
        for (const [key, g] of this._groups) {
            if (g.monitor >= n) {
                g.drop();
                this._groups.delete(key);
            }
        }
        for (const win of [...this._winGroup.keys()])
            this._reassign(win);
        this._forEachGroup(g => g.queueLayout());
    }

    _untileAll(restore) {
        this.endArrange();
        for (const g of this._groups.values()) {
            if (restore)
                g.restore();
            else
                g.drop();
        }
        this._groups.clear();
    }

    // --- user actions -----------------------------------------------------------

    toggle() {
        const t = this._activeTarget();
        const g = this._groups.get(t.key);
        if (g) {
            if (this._arrange?.group === g)
                this.endArrange();
            this._groups.delete(t.key);
            g.restore();
            this._notify(t.monitor, 'Tiling off');
        } else {
            this._groups.set(t.key, new Group(this, t.key, t.ws, t.monitor));
            this._notify(t.monitor, 'Tiling on');
        }
    }

    startArrange() {
        if (this._arrange) {
            this.endArrange();
            return;
        }
        const t = this._activeTarget();
        if (!this._groups.has(t.key)) {
            this._groups.set(t.key, new Group(this, t.key, t.ws, t.monitor));
            this._notify(t.monitor, 'Tiling on');
        }
        const g = this._groups.get(t.key);
        g.setZoom(null); // arrange mode works on the real layout
        this._arrange = new ArrangeMode(this, g);
    }

    // tmux-style zoom: the focused tiled window fills the display until toggled
    // again, another window of the layout is focused, or the layout changes.
    toggleZoom() {
        const win = global.display.get_focus_window();
        const g = win ? this._winGroup.get(win) : null;
        if (!g || !g.visibleWindows().includes(win)) {
            this._notify(win?.get_monitor() ?? global.display.get_current_monitor(), 'Not tiled');
            return;
        }
        if (this._arrange?.group === g)
            this.endArrange();
        const on = g.zoomed !== win;
        g.setZoom(on ? win : null);
        if (on)
            win.raise();
        this._notify(g.monitor, on ? 'Zoom on' : 'Zoom off');
    }

    // Switch the group under focus to its next layout.
    cycleLayout() {
        const t = this._activeTarget();
        const g = this._groups.get(t.key);
        if (!g) {
            this._notify(t.monitor, 'Not tiled');
            return;
        }
        g.setLayout(nextLayout(g.layoutName));
        this._notify(t.monitor, `Layout: ${layoutLabel(g.layoutName)}`);
    }

    // Focus the nearest window in `dir` on the current workspace, across displays.
    // Tiled windows are judged by their slot, floating ones by their frame.
    // In Monocle, first step through the group's windows, then leave the display.
    // From a zoomed window, go by its slot in the layout (which unzooms, as in tmux);
    // with no neighbour there, leave the display.
    focusDirection(dir) {
        const ws = global.workspace_manager.get_active_workspace();
        const focus = global.display.get_focus_window();
        const fg = focus ? this._winGroup.get(focus) : null;
        if (fg && (fg.layoutName === 'monocle' || fg.zoomed === focus)) {
            const next = fg.neighbourOf(focus, dir);
            if (next) {
                next.activate(global.get_current_time());
                return;
            }
        }
        const rects = new Map();
        const hidden = new Set(); // windows covered by a Monocle top window or a zoomed one
        for (const g of this._groups.values()) {
            if (g.ws !== null && g.ws !== ws)
                continue;
            const groupRects = g.computeRects();
            const zoomed = groupRects.has(g.zoomed) ? g.zoomed : null;
            if (g.layoutName === 'monocle' || zoomed) {
                const shown = zoomed ?? (groupRects.has(focus) ? focus : g.topWindow());
                for (const w of groupRects.keys()) {
                    if (w !== shown)
                        hidden.add(w);
                }
            }
            for (const [w, r] of groupRects) {
                if (!hidden.has(w))
                    rects.set(w, r);
            }
        }
        for (const w of global.display.list_all_windows()) {
            if (!rects.has(w) && !hidden.has(w) && isAlive(w) && !w.minimized &&
                w.get_window_type() === Meta.WindowType.NORMAL && !w.is_skip_taskbar() &&
                w.located_on_workspace(ws))
                rects.set(w, frameRect(w));
        }
        if (!focus || !rects.has(focus)) {
            // Nothing focused here: start from the window under the pointer's display.
            const m = global.display.get_current_monitor();
            const first = [...rects.keys()].find(w => w.get_monitor() === m);
            first?.activate(global.get_current_time());
            return;
        }
        neighbour(focus, rects, dir)?.activate(global.get_current_time());
    }

    // Move (swap) or resize the focused window inside its tiled layout.
    groupAction(verb, dir) {
        const win = global.display.get_focus_window();
        const g = win ? this._winGroup.get(win) : null;
        if (!g || !g.visibleWindows().includes(win)) {
            this._notify(win?.get_monitor() ?? global.display.get_current_monitor(), 'Not tiled');
            return;
        }
        g.setZoom(null); // as in tmux: rearranging ends the zoom
        if (verb === 'move') {
            const other = g.neighbourOf(win, dir);
            if (other)
                g.swap(win, other);
        } else {
            g.resize(win, dir);
        }
        this._arrange?.overlay?.update();
    }

    endArrange() {
        const a = this._arrange;
        this._arrange = null;
        a?.destroy();
    }

    _notify(monitor, text) {
        this._toast?.destroy();
        const mon = Main.layoutManager.monitors[monitor] ?? Main.layoutManager.primaryMonitor;
        const wsName = `workspace ${global.workspace_manager.get_active_workspace_index() + 1}`;
        const toast = new St.Label({
            text: `${text}  ·  ${wsName}  ·  display ${monitor + 1}`,
            style_class: 'keytile-toast',
            reactive: false,
        });
        Main.uiGroup.add_child(toast);
        const [, w] = toast.get_preferred_width(-1);
        const [, h] = toast.get_preferred_height(-1);
        toast.set_position(Math.round(mon.x + (mon.width - w) / 2), Math.round(mon.y + mon.height - h - 80));
        this._toast = toast;
        // Hold with a timer rather than an ease delay: with animations turned off
        // (Reduce Animation) an eased fade completes instantly.
        this.addTimeout(1100, () => {
            if (this._toast !== toast)
                return;
            toast.ease({
                opacity: 0,
                duration: 300,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._toast === toast)
                        this._toast = null;
                    toast.destroy();
                },
            });
        });
    }

    // For debugging in Looking Glass:
    //   Main.extensionManager.lookup('keytile@local').stateObj.state
    get state() {
        const out = {};
        for (const [key, g] of this._groups)
            out[key] = g.order.map(w => ({title: w.get_title(), ...frameRect(w)}));
        return out;
    }
}
