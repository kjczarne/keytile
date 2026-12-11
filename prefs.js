// KeyTile preferences (GNOME 46+; libadwaita ≥ 1.4, GTK ≥ 4.10).

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {LAYOUTS} from './layouts.js';

const DIRS = ['left', 'down', 'up', 'right'];
const DIR_LABEL = {left: 'Left', down: 'Down', up: 'Up', right: 'Right'};
const MODIFIERS = ['Shift', 'Control', 'Alt'];
const MODIFIER_LABEL = {Shift: 'Shift', Control: 'Ctrl', Alt: 'Alt'};
const RESERVED_PLAIN = new Set([Gdk.KEY_Escape, Gdk.KEY_Return, Gdk.KEY_KP_Enter, Gdk.KEY_BackSpace, Gdk.KEY_space]);

const NEW_WINDOW_POSITIONS = [
    {id: 'after-focused', label: 'After the focused window'},
    {id: 'end', label: 'At the end'},
    {id: 'main', label: 'As the main window'},
];

const KEYTILE_BINDINGS = {
    'toggle-tiling': 'Tile / untile',
    'arrange-mode': 'Arrange mode',
    'cycle-layout': 'Next layout',
    'toggle-zoom': 'Zoom window',
    ...Object.fromEntries(DIRS.map(d => [`focus-${d}`, `Focus ${d === 'up' ? 'above' : d === 'down' ? 'below' : d}`])),
    ...Object.fromEntries(DIRS.map(d => [`move-${d}`, `Move ${d}`])),
    ...Object.fromEntries(DIRS.map(d => [`resize-${d}`, `Resize ${d}`])),
};

const GNOME_SCHEMAS = [
    'org.gnome.desktop.wm.keybindings',
    'org.gnome.shell.keybindings',
    'org.gnome.mutter.keybindings',
    'org.gnome.mutter.wayland.keybindings',
    'org.gnome.settings-daemon.plugins.media-keys',
];

const MODIFIER_KEYS = new Set([
    Gdk.KEY_Shift_L, Gdk.KEY_Shift_R, Gdk.KEY_Control_L, Gdk.KEY_Control_R,
    Gdk.KEY_Alt_L, Gdk.KEY_Alt_R, Gdk.KEY_Meta_L, Gdk.KEY_Meta_R,
    Gdk.KEY_Super_L, Gdk.KEY_Super_R, Gdk.KEY_Hyper_L, Gdk.KEY_Hyper_R,
    Gdk.KEY_ISO_Level3_Shift, Gdk.KEY_Caps_Lock,
]);

// ---------------------------------------------------------------------------
// Conflict detection

function normalize(accel) {
    if (!accel)
        return null;
    const [ok, key, mods] = Gtk.accelerator_parse(accel);
    if (!ok || !key)
        return null;
    return `${Gdk.keyval_to_lower(key)}:${mods}`;
}

function accelLabel(accel) {
    const [ok, key, mods] = Gtk.accelerator_parse(accel);
    return ok ? Gtk.accelerator_get_label(key, mods) : accel;
}

// Every place a shortcut is stored: [{settings, key, type, label, owner}]
function allBindingSlots(own) {
    const slots = [];
    const source = Gio.SettingsSchemaSource.get_default();
    for (const id of GNOME_SCHEMAS) {
        const schema = source.lookup(id, true);
        if (!schema)
            continue;
        const settings = new Gio.Settings({schema_id: id});
        for (const key of schema.list_keys()) {
            const type = schema.get_key(key).get_value_type().dup_string();
            if (type !== 'as' && type !== 's')
                continue;
            if (id.endsWith('media-keys') && key === 'custom-keybindings')
                continue;
            const label = schema.get_key(key).get_summary() || key;
            slots.push({settings, key, type, label, owner: 'GNOME'});
        }
    }
    // Custom shortcuts from GNOME Settings → Keyboard → Custom Shortcuts.
    const customId = 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding';
    if (source.lookup(customId, true)) {
        const media = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.plugins.media-keys'});
        for (const path of media.get_strv('custom-keybindings')) {
            const settings = new Gio.Settings({schema_id: customId, path});
            slots.push({settings, key: 'binding', type: 's', label: settings.get_string('name') || 'Custom shortcut', owner: 'GNOME'});
        }
    }
    for (const [key, label] of Object.entries(KEYTILE_BINDINGS))
        slots.push({settings: own, key, type: 'as', label, owner: 'KeyTile'});
    return slots;
}

function slotAccels(slot) {
    return slot.type === 'as' ? slot.settings.get_strv(slot.key) : [slot.settings.get_string(slot.key)];
}

function findConflicts(accel, own, selfKey) {
    const n = normalize(accel);
    if (!n)
        return [];
    return allBindingSlots(own).filter(slot =>
        !(slot.owner === 'KeyTile' && slot.key === selfKey) &&
        slotAccels(slot).some(a => normalize(a) === n));
}

function unassign(slot, accel) {
    const n = normalize(accel);
    if (slot.type === 'as')
        slot.settings.set_strv(slot.key, slot.settings.get_strv(slot.key).filter(a => normalize(a) !== n));
    else
        slot.settings.set_string(slot.key, '');
}

function describeConflicts(conflicts) {
    return conflicts.map(c => `${c.owner}: “${c.label}”`).join(', ');
}

// ---------------------------------------------------------------------------
// Key capture dialog.
//   plain = false: a global shortcut; needs at least one modifier.
//   plain = true:  an arrange-mode key; no modifiers (they select move / resize).
// onDone(accel | '' to clear)

function captureKey(parent, {plain, title, check}, onDone) {
    const prompt = new Gtk.Label({
        label: plain
            ? 'Press a single key (no modifiers)…\n\n<small>Esc cancels · Backspace clears</small>'
            : 'Press a key combination…\n\n<small>Esc cancels · Backspace disables the shortcut</small>',
        use_markup: true,
        justify: Gtk.Justification.CENTER,
        margin_top: 24, margin_bottom: 12, margin_start: 24, margin_end: 24,
    });
    const message = new Gtk.Label({wrap: true, justify: Gtk.Justification.CENTER, visible: false,
        margin_start: 24, margin_end: 24, margin_bottom: 12});
    const buttons = new Gtk.Box({spacing: 12, halign: Gtk.Align.CENTER, visible: false, margin_bottom: 18});
    const cancel = new Gtk.Button({label: 'Cancel'});
    const confirm = new Gtk.Button({label: 'Use it here', css_classes: ['suggested-action']});
    buttons.append(cancel);
    buttons.append(confirm);

    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
    box.append(prompt);
    box.append(message);
    box.append(buttons);

    const dialog = new Adw.Window({transient_for: parent, modal: true, title, default_width: 420, content: box});
    let pending = null; // accel awaiting confirmation

    const showError = text => {
        message.label = text;
        message.css_classes = ['error'];
        message.visible = true;
        buttons.visible = false;
        pending = null;
    };

    const finish = accel => {
        onDone(accel);
        dialog.close();
    };

    cancel.connect('clicked', () => dialog.close());
    confirm.connect('clicked', () => {
        if (pending !== null)
            finish(pending);
    });

    const controller = new Gtk.EventControllerKey();
    controller.connect('key-pressed', (_c, keyval, _keycode, state) => {
        let mask = state & Gtk.accelerator_get_default_mod_mask();
        mask &= ~Gdk.ModifierType.LOCK_MASK;

        if (mask === 0 && keyval === Gdk.KEY_Escape) {
            dialog.close();
            return Gdk.EVENT_STOP;
        }
        if (mask === 0 && keyval === Gdk.KEY_BackSpace) {
            finish('');
            return Gdk.EVENT_STOP;
        }
        if (MODIFIER_KEYS.has(keyval))
            return Gdk.EVENT_STOP;

        const key = Gdk.keyval_to_lower(keyval);
        if (plain) {
            if (mask !== 0) {
                showError('Arrange-mode keys are single keys. Shift, Ctrl and Alt are added automatically for move and resize.');
                return Gdk.EVENT_STOP;
            }
            if (RESERVED_PLAIN.has(key)) {
                showError('Esc, Enter and Backspace are reserved for leaving arrange mode, and Space for switching layout.');
                return Gdk.EVENT_STOP;
            }
        } else if (mask === 0) {
            showError('Use at least one modifier (Super, Ctrl, Alt or Shift).');
            return Gdk.EVENT_STOP;
        }
        if (!Gtk.accelerator_valid(key, mask) && !plain) {
            showError('That combination cannot be used as a shortcut.');
            return Gdk.EVENT_STOP;
        }
        const accel = plain ? Gdk.keyval_name(key) : Gtk.accelerator_name(key, mask);
        const warning = check?.(accel);
        if (warning) {
            pending = accel;
            message.label = `${accelLabel(accel)} is already used by ${warning}.\nUsing it here unassigns it there.`;
            message.css_classes = ['warning'];
            message.visible = true;
            buttons.visible = true;
            confirm.grab_focus();
            return Gdk.EVENT_STOP;
        }
        finish(accel);
        return Gdk.EVENT_STOP;
    });
    dialog.add_controller(controller);

    // Let Super+… reach this window instead of GNOME Shell while recording.
    // GNOME may ask once whether to allow this.
    dialog.connect('map', () => {
        try {
            dialog.get_surface()?.inhibit_system_shortcuts(null);
        } catch (e) {}
    });
    dialog.connect('unmap', () => {
        try {
            dialog.get_surface()?.restore_system_shortcuts();
        } catch (e) {}
    });
    dialog.present();
}

// ---------------------------------------------------------------------------
// Rows

function trackSetting(settings, key, widget, fn) {
    const id = settings.connect(`changed::${key}`, fn);
    widget.connect('destroy', () => settings.disconnect(id));
    fn();
}

function shortcutRow(window, settings, key, subtitle = '') {
    const label = new Gtk.ShortcutLabel({disabled_text: 'Disabled', valign: Gtk.Align.CENTER});
    const warn = new Gtk.Image({icon_name: 'dialog-warning-symbolic', css_classes: ['warning'], visible: false});
    const reset = new Gtk.Button({
        icon_name: 'edit-undo-symbolic', tooltip_text: 'Reset to default',
        valign: Gtk.Align.CENTER, css_classes: ['flat'],
    });
    const row = new Adw.ActionRow({title: KEYTILE_BINDINGS[key], subtitle, activatable: true});
    row.add_suffix(warn);
    row.add_suffix(label);
    row.add_suffix(reset);

    const refresh = () => {
        const accel = settings.get_strv(key)[0] ?? '';
        label.accelerator = accel;
        const conflicts = accel ? findConflicts(accel, settings, key) : [];
        warn.visible = conflicts.length > 0;
        row.subtitle = conflicts.length ? `Also used by ${describeConflicts(conflicts)}` : subtitle;
        reset.sensitive = settings.get_user_value(key) !== null;
    };
    trackSetting(settings, key, row, refresh);
    window._keytileRefreshers.push(refresh);

    reset.connect('clicked', () => settings.reset(key));
    row.connect('activated', () => captureKey(window, {
        plain: false,
        title: KEYTILE_BINDINGS[key],
        check: accel => {
            const c = findConflicts(accel, settings, key);
            return c.length ? describeConflicts(c) : null;
        },
    }, accel => {
        if (accel) {
            for (const c of findConflicts(accel, settings, key))
                unassign(c, accel);
        }
        settings.set_strv(key, accel ? [accel] : []);
        window._keytileRefreshers.forEach(f => f());
    }));
    return row;
}

// Arrange-mode direction: two plain-key slots (e.g. ← and h).
function arrangeKeyRow(window, settings, dir) {
    const key = `arrange-key-${dir}`;
    const row = new Adw.ActionRow({title: DIR_LABEL[dir]});
    const slots = [0, 1].map(i => {
        const label = new Gtk.ShortcutLabel({disabled_text: '—'});
        const button = new Gtk.Button({child: label, valign: Gtk.Align.CENTER, tooltip_text: 'Click to change'});
        button.connect('clicked', () => captureKey(window, {
            plain: true,
            title: `Arrange mode: ${DIR_LABEL[dir]}`,
            check: accel => {
                const owner = DIRS.find(d => d !== dir && settings.get_strv(`arrange-key-${d}`).includes(accel));
                return owner ? `arrange mode “${DIR_LABEL[owner]}”` : null;
            },
        }, accel => {
            if (accel) {
                for (const d of DIRS.filter(d => d !== dir))
                    settings.set_strv(`arrange-key-${d}`, settings.get_strv(`arrange-key-${d}`).filter(k => k !== accel));
            }
            const current = settings.get_strv(key);
            const next = [current[0] ?? '', current[1] ?? ''];
            next[i] = accel;
            settings.set_strv(key, next.filter(k => k));
        }));
        row.add_suffix(button);
        return label;
    });
    const reset = new Gtk.Button({
        icon_name: 'edit-undo-symbolic', tooltip_text: 'Reset to default',
        valign: Gtk.Align.CENTER, css_classes: ['flat'],
    });
    reset.connect('clicked', () => settings.reset(key));
    row.add_suffix(reset);
    trackSetting(settings, key, row, () => {
        const v = settings.get_strv(key);
        slots.forEach((l, i) => {
            l.accelerator = v[i] ?? '';
        });
    });
    return row;
}

function modifierRow(settings, key, otherKey, title, subtitle) {
    const row = new Adw.ComboRow({
        title, subtitle,
        model: Gtk.StringList.new(MODIFIERS.map(m => MODIFIER_LABEL[m])),
    });
    let updating = false;
    trackSetting(settings, key, row, () => {
        updating = true;
        row.selected = Math.max(0, MODIFIERS.indexOf(settings.get_string(key)));
        updating = false;
    });
    row.connect('notify::selected', () => {
        if (updating)
            return;
        const value = MODIFIERS[row.selected];
        if (settings.get_string(otherKey) === value) // keep move and resize distinct: swap
            settings.set_string(otherKey, settings.get_string(key));
        settings.set_string(key, value);
    });
    return row;
}

// A string setting with a fixed set of values; choices = [{id, label}].
function choiceRow(settings, key, title, subtitle, choices) {
    const row = new Adw.ComboRow({
        title, subtitle,
        model: Gtk.StringList.new(choices.map(c => c.label)),
    });
    let updating = false;
    trackSetting(settings, key, row, () => {
        updating = true;
        row.selected = Math.max(0, choices.findIndex(c => c.id === settings.get_string(key)));
        updating = false;
    });
    row.connect('notify::selected', () => {
        if (!updating)
            settings.set_string(key, choices[row.selected].id);
    });
    return row;
}

function colorRow(settings, key, title, subtitle = '') {
    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({with_alpha: false}),
        valign: Gtk.Align.CENTER,
    });
    trackSetting(settings, key, button, () => {
        const c = new Gdk.RGBA();
        if (c.parse(settings.get_string(key)) && !c.equal(button.rgba))
            button.rgba = c;
    });
    button.connect('notify::rgba', () => {
        const s = button.rgba.to_string();
        if (s !== settings.get_string(key))
            settings.set_string(key, s);
    });
    const row = new Adw.ActionRow({title, subtitle});
    row.add_suffix(button);
    row.activatable_widget = button;
    return row;
}

function spinRow(settings, key, title, subtitle, lower, upper, step, digits = 0) {
    const row = new Adw.SpinRow({
        title, subtitle: subtitle ?? '', digits,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

// ---------------------------------------------------------------------------

export default class KeyTilePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._keytileSettings = settings; // keep alive with the window
        window._keytileRefreshers = [];
        window.set_default_size(680, 820);
        window.search_enabled = true;

        // --- Shortcuts page ---------------------------------------------------
        const keysPage = new Adw.PreferencesPage({title: 'Shortcuts', icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic'});

        const general = new Adw.PreferencesGroup({
            title: 'General',
            description: 'Click a row to record a shortcut. A warning icon means GNOME or another KeyTile action uses the same keys; ' +
                'recording it again offers to unassign it there.',
        });
        general.add(shortcutRow(window, settings, 'toggle-tiling', 'This display on this workspace only; untiling restores positions'));
        general.add(shortcutRow(window, settings, 'arrange-mode', 'Tiles first if needed'));
        general.add(shortcutRow(window, settings, 'cycle-layout',
            `This display on this workspace: ${LAYOUTS.map(l => l.label).join(' → ')}`));
        general.add(shortcutRow(window, settings, 'toggle-zoom',
            'The focused tiled window fills the display; press again, or focus another window, to restore'));
        keysPage.add(general);

        const focus = new Adw.PreferencesGroup({
            title: 'Focus',
            description: 'Works on any workspace, tiled or not, and across displays. ' +
                'In Monocle it steps through the stacked windows before leaving the display.',
        });
        DIRS.forEach(d => focus.add(shortcutRow(window, settings, `focus-${d}`)));
        keysPage.add(focus);

        const move = new Adw.PreferencesGroup({
            title: 'Move',
            description: 'Swaps the focused window with its neighbour in the layout (in Monocle: the previous / next window).',
        });
        DIRS.forEach(d => move.add(shortcutRow(window, settings, `move-${d}`)));
        keysPage.add(move);

        const resize = new Adw.PreferencesGroup({
            title: 'Resize',
            description: 'Main + stack: left / right move the divider between the main column and the stack, ' +
                'up / down resize a stack window. Dwindle: moves the nearest divider in that direction. ' +
                'Columns: grows or shrinks the focused window. Grid and Monocle: no effect.',
        });
        DIRS.forEach(d => resize.add(shortcutRow(window, settings, `resize-${d}`)));
        keysPage.add(resize);

        const arrange = new Adw.PreferencesGroup({
            title: 'Inside arrange mode',
            description: 'Single keys, active only while arrange mode is on. Each direction can have two keys. ' +
                'Enter and Esc always leave; Space switches the layout.',
        });
        DIRS.forEach(d => arrange.add(arrangeKeyRow(window, settings, d)));
        arrange.add(modifierRow(settings, 'arrange-move-modifier', 'arrange-resize-modifier', 'Hold to move', 'Modifier + direction key'));
        arrange.add(modifierRow(settings, 'arrange-resize-modifier', 'arrange-move-modifier', 'Hold to resize', 'Modifier + direction key'));
        keysPage.add(arrange);

        const resetGroup = new Adw.PreferencesGroup();
        const resetAll = new Gtk.Button({label: 'Reset all KeyTile shortcuts', halign: Gtk.Align.CENTER, css_classes: ['destructive-action', 'pill']});
        resetAll.connect('clicked', () => {
            for (const key of [...Object.keys(KEYTILE_BINDINGS), ...DIRS.map(d => `arrange-key-${d}`),
                'arrange-move-modifier', 'arrange-resize-modifier'])
                settings.reset(key);
        });
        resetGroup.add(resetAll);
        keysPage.add(resetGroup);
        window.add(keysPage);

        // --- Appearance & behaviour page --------------------------------------
        const page = new Adw.PreferencesPage({title: 'Appearance', icon_name: 'applications-graphics-symbolic'});

        const border = new Adw.PreferencesGroup({title: 'Active window highlight'});
        border.add(switchRow(settings, 'highlight-enabled', 'Highlight the focused window'));
        border.add(colorRow(settings, 'border-color', 'Color'));
        border.add(colorRow(settings, 'arrange-border-color', 'Color in arrange mode', 'Also used for the active slot of the overlay'));
        border.add(spinRow(settings, 'border-width', 'Thickness', 'Pixels', 1, 16, 1));
        border.add(spinRow(settings, 'border-radius', 'Corner radius', 'Pixels', 0, 32, 1));
        page.add(border);

        const layout = new Adw.PreferencesGroup({title: 'Layout'});
        layout.add(choiceRow(settings, 'default-layout', 'Default layout',
            'Applies to every tiled display; the Next layout shortcut changes one display at a time', LAYOUTS));
        layout.add(choiceRow(settings, 'new-window-position', 'New windows go',
            'Where newly opened windows join', NEW_WINDOW_POSITIONS));
        layout.add(spinRow(settings, 'gap', 'Window spacing', 'Pixels between windows and around the screen edge', 0, 64, 1));
        layout.add(spinRow(settings, 'master-ratio', 'Main column width',
            'Fraction used by the left window (Main + stack) or the first split (Dwindle)', 0.15, 0.85, 0.05, 2));
        page.add(layout);

        const overlay = new Adw.PreferencesGroup({title: 'Arrange mode'});
        overlay.add(switchRow(settings, 'overlay-enabled', 'Tint overlay',
            'Shows where windows land, the active window and where each direction key leads'));
        overlay.add(spinRow(settings, 'overlay-opacity', 'Overlay strength', 'Percent', 10, 100, 5));
        overlay.add(spinRow(settings, 'arrange-timeout', 'Leave after inactivity', 'Seconds without a key press · 0 = never', 0, 300, 5));
        page.add(overlay);

        const debug = new Adw.PreferencesGroup({
            title: 'Troubleshooting',
            description: 'View with: journalctl --user -b -o cat /usr/bin/gnome-shell | grep KeyTile',
        });
        debug.add(switchRow(settings, 'debug-logging', 'Log window placement corrections',
            'Records windows that did not land where they were sent (e.g. Firefox) and the corrections made'));
        page.add(debug);
        window.add(page);
    }
}
