# KeyTile 2

Minimal keyboard-only tiling for GNOME Shell 46–51 (Wayland).

## Scope

Tiling is per **display × workspace**. `Super+T` tiles only the display that has the focused
window (or the pointer), on the current workspace. Every other display and workspace stays as it is.
With GNOME's default "Workspaces on primary display only", a secondary display has one shared
layout across all workspaces, matching how GNOME treats its windows.

## Keys (defaults; all configurable in Preferences → Shortcuts)

| Keys | Action |
|---|---|
| `Super+T` | Tile / untile this display on this workspace. Untiling restores each window's original position and size. |
| `Super+Alt+Space` | Switch this display on this workspace to the next [layout](#layouts) |
| `Super+Z` | [Zoom](#zoom) the focused tiled window to fill the display; again to unzoom |
| `Super+Alt+H/J/K/L` | Focus the window left / below / above / right. Works tiled or floating, across displays. |
| `Super+Alt+Shift+H/J/K/L` | Move (swap) the focused window in its layout |
| `Super+Alt+Ctrl+H/J/K/L` | Resize in the layout (what this does [depends on the layout](#layouts)) |
| `Super+Enter` | Arrange mode (tiles first if needed), with the tint overlay |
| ↳ `←↓↑→` / `hjkl` | Focus (each direction can have two keys) |
| ↳ `Shift` + direction | Move (modifier configurable) |
| ↳ `Ctrl` + direction | Resize (modifier configurable) |
| ↳ `Space` | Next layout |
| ↳ `Enter` / `Esc` / `Super+Enter` | Leave |

`Super+H` (minimize) and `Super+L` (lock screen) are GNOME's, which is why the direct shortcuts
default to `Super+Alt`. To use plain `Super+H/J/K/L`, record them in Preferences: the recorder
shows which GNOME shortcut uses a combination and offers to unassign it there. To give a GNOME
shortcut back later: `gsettings reset <schema> <key>` (e.g.
`gsettings reset org.gnome.settings-daemon.plugins.media-keys screensaver` for Super+L lock).

Release Super after pressing `Super+Enter`: `Super+arrows` are GNOME's own half-screen shortcuts.

## Layouts

Each tiled display/workspace has its own layout. `Super+Alt+Space` (or `Space` in arrange mode)
cycles through them; Preferences → Appearance → Layout → "Default layout" sets the one used when
tiling starts (changing it there re-lays every tiled display).

| Layout | Arrangement | Resize (`Super+Alt+Ctrl` + direction) |
|---|---|---|
| **Main + stack** | One main window on the left, the rest stacked on the right | Left / right move the main divider; up / down resize a stack window |
| **Dwindle** | Each window splits the remaining space in half along its longer side, so windows spiral inward | Moves the nearest divider on that axis in the direction pressed |
| **Columns** | All windows side by side (rows on a portrait display) | Along the row: right / down grows the focused window, left / up shrinks it |
| **Grid** | About √n × √n cells; the last row stretches to fill | — |
| **Monocle** | Every window fills the display; the focused one is on top | — |

In Monocle, focus left / up and right / down step to the previous / next window; at either end
they move on to the neighbouring display as usual. Move swaps with the previous / next window.

"Main column width" in Preferences sets both the main column (Main + stack) and the first split
(Dwindle). Switching layout resets per-window sizes.

### Where new windows go

Preferences → Appearance → Layout → "New windows go":

- **After the focused window** (default): the new window follows the one you were working in. In
  Dwindle it splits that window's space; in Main + stack, opened from the main window it goes to
  the top of the stack.
- **At the end**: always last (bottom of the stack in Main + stack).
- **As the main window**: takes the first slot; everything else moves down one place.

## Zoom

`Super+Z` works like tmux's `prefix + z`: the focused tiled window temporarily fills its display
(inside the usual gap), on top of the others, which keep their slots behind it. Press it again to
put the window back. The zoom also ends, as in tmux, when you:

- focus another window of the same layout (direction keys, Alt+Tab, a click),
- open a new window on that display,
- move or resize a window, switch the layout, or enter arrange mode.

Focusing a window on another display, or a dialog of the zoomed window, keeps the zoom. From a
zoomed window, the direction keys go by its slot in the layout, so `Super+Alt+H` reaches the
window that is left of it when unzoomed.

## How arrange mode captures keys

It does **not** take a modal grab of the keyboard and mouse. While active it registers its
own keys (arrows, hjkl, their Shift/Ctrl variants, Enter, Esc) as temporary global shortcuts and
releases them on exit. Mouse, other shortcuts and the lock screen keep working at all times.
Version 1 used a modal grab, which could leave the desktop unresponsive.

## Behaviour

- New windows on a tiled display/workspace join the layout ([where](#where-new-windows-go) is configurable). Closed or minimized ones leave and the rest re-tile.
- Windows moved to another display/workspace leave the layout (and join the target's if it is tiled).
- A tiled window dragged with the mouse, or snapped with `Super+←/→`, snaps back into its slot.
- Windows opened after tiling stay where they are on untile.
- Skipped: dialogs, transient and non-resizable windows, windows pinned to all workspaces.
- Lock screen keeps the layout; disabling the extension leaves windows where they are.

## Firefox and other windows that land in the wrong place

On GNOME 50+ Wayland, Firefox can end up at the wrong position after a move/resize
(Mozilla bug 2059949: size correct, position off; a titlebar drag fixes it).
KeyTile checks where every window actually landed about 0.4 s after each layout or untile,
and corrects stragglers: a pure move if only the position is off (the programmatic
equivalent of that drag), a repeated resize if the size is off. It gives up after three
checks, e.g. when an app's minimum size is larger than its slot.

Settings → Troubleshooting → "Log window placement corrections" writes each correction to the journal:
```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep KeyTile
```

## Install

```bash
gnome-extensions pack --force --extra-source=layouts.js   # builds keytile@local.shell-extension.zip
gnome-extensions install --force keytile@local.shell-extension.zip
# Wayland: log out and back in, then
gnome-extensions enable keytile@local
gnome-extensions prefs keytile@local      # settings window
```

When recording a shortcut in the settings window, GNOME asks once whether "Extensions" may inhibit
system shortcuts; allow it so combinations like Super+… reach the recorder.

## If the shell ever misbehaves

From a text console (`Ctrl+Alt+F3`, log in):
```bash
DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus gnome-extensions disable keytile@local
```
then return with `Ctrl+Alt+F2` (or F1). Logs:
```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -iE 'keytile|JS ERROR'
```

## License

MIT. See [LICENSE](LICENSE).
