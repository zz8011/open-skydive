# Native Wayland (Hyprland / wlroots) Support

Open Skydive supports zero-privilege native Wayland desktop control on **Hyprland** (and wlroots-based compositors) while preserving full backward compatibility with X11, macOS, and Windows.

No `sudo`, no `uinput` / `input` group membership, no `ydotool`, and no external npm dependencies are required.

## Architecture (Zero-Privilege Native Wayland)

| Capability | Implementation | Notes |
| --- | --- | --- |
| Pointer movement, clicks, drag, scroll | Pure Node.js Wayland wire client (`desktop/wayland.mjs`) speaking `zwlr_virtual_pointer_manager_v1` over `$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY` | Multi-monitor, HiDPI (`scale`), and rotated (`transform % 2 === 1`) logical bounding-box mapping |
| Keyboard shortcuts & Unicode text | `wtype` invoked via `execFile` (never shell) | Uses `--` for safe text injection and preserves the clipboard |
| Screenshots & region capture | `grim` (`zwlr_screencopy_manager_v1`) via `execFile` | Zero portal popups; captures exact primary display or selected region with `-g` and masks the control bar |
| Window focus, cursor polling, monitor layout | Hyprland IPC Unix socket (`$XDG_RUNTIME_DIR/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock`) with safe `hyprctl` fallback | Queries `j/monitors`, `j/activewindow`, `cursorpos`, and `dispatch focuswindow address:<addr>` (strict hex address allowlist) |
| Electron UI & click-through overlay | Electron Ozone Wayland (`--ozone-platform-hint=auto`) | Automatically enabled on Linux Wayland sessions before `app.whenReady()` |

## Prerequisites

Install `grim` and `wtype` from your distribution packages:

- **Arch Linux / Hyprland**:
  ```bash
  pacman -S grim wtype
  ```
- **Debian / Ubuntu**:
  ```bash
  apt install grim wtype
  ```
- **Fedora**:
  ```bash
  dnf install grim wtype
  ```

Verify readiness with:

```bash
npm run doctor
```

`npm run doctor` checks:
- `WAYLAND_DISPLAY` / `XDG_RUNTIME_DIR` socket availability
- Live `zwlr_virtual_pointer_manager_v1` compositor protocol probe
- `grim` availability
- `wtype` availability
- `HYPRLAND_INSTANCE_SIGNATURE` and Hyprland IPC connectivity

## Backend Selection & Emergency Override

On Linux, Open Skydive selects the backend automatically:
1. If `SKYDIVE_LINUX_BACKEND=wayland` or `SKYDIVE_LINUX_BACKEND=x11` is set, that backend is forced.
2. Otherwise, `XDG_SESSION_TYPE=wayland` or a non-empty `WAYLAND_DISPLAY` (unless `XDG_SESSION_TYPE=x11`) selects the native Wayland driver (`desktop/wayland.mjs`).
3. Otherwise, X11 (`desktop/x11.mjs`) is used unchanged.

## Recommended Hyprland Window Rules

Because Wayland clients cannot unilaterally force arbitrary top-level overlay placement or focus behavior, add these rules to `~/.config/hypr/hyprland.conf` for the cleanest control-bar and click-through annotation experience:

```ini
# Open Skydive click-through annotation overlay (title: 屏幕标注)
windowrule = float on, match:class ^(open-skydive|Electron)$, match:title ^(屏幕标注)$
windowrule = pin on, match:class ^(open-skydive|Electron)$, match:title ^(屏幕标注)$
windowrule = no_focus on, match:class ^(open-skydive|Electron)$, match:title ^(屏幕标注)$
windowrule = no_blur on, match:class ^(open-skydive|Electron)$, match:title ^(屏幕标注)$
windowrule = no_shadow on, match:class ^(open-skydive|Electron)$, match:title ^(屏幕标注)$
windowrule = border_size 0, match:class ^(open-skydive|Electron)$, match:title ^(屏幕标注)$

# Open Skydive floating control bar (optional when in desktop control mode)
windowrule = float on, match:class ^(open-skydive|Electron)$, match:title ^(Open Skydive)$
windowrule = pin on, match:class ^(open-skydive|Electron)$, match:title ^(Open Skydive)$
```

> **Note:** Hyprland 0.53+ uses the `windowrule = <effect>, match:<prop> <regex>` syntax shown above. On older Hyprland releases (<= 0.52), use the equivalent `windowrulev2 = float, class:^(open-skydive|Electron)$, title:^(屏幕标注)$` syntax.

## Human Takeover Behavior on Wayland

Open Skydive polls Hyprland IPC every 16 ms during active desktop control:
- **Physical mouse movement**: moving the mouse away from recent synthetic pointer positions (within 100 ms) immediately yields control to the user.
- **Unexpected window focus switch**: switching the foreground window (e.g. via `Alt+Tab` or Hyprland workspace/window keybinds) immediately yields control.
- **Interrupt shortcuts**: pressing `Esc` while the Open Skydive bar is focused, clicking Stop, or toggling `Ctrl+Space` cancels the active task.

## Known Limitations

1. **Compositor protocol requirement**: Pointer control requires `zwlr_virtual_pointer_manager_v1` and screenshot capture requires `zwlr_screencopy_manager_v1` (`grim`). Hyprland and wlroots compositors support these; GNOME Mutter and KDE KWin do not currently expose `zwlr_virtual_pointer_manager_v1`.
2. **Non-Hyprland wlroots compositors (Sway, River, labwc)**: Pointer movement, clicks, scroll, and `grim` capture work when the virtual-pointer and screencopy protocols are exposed, but without Hyprland IPC (`HYPRLAND_INSTANCE_SIGNATURE`), real-time cursor position polling, window focus restoration, and unexpected focus-switch takeover are unavailable. Keyboard actions fail closed when foreground window focus cannot be confirmed.
3. **No global keystroke / physical mouse-button sniffing**: By design (zero-privilege Wayland security model), Open Skydive does not read `/dev/input` or intercept global keystrokes while another application is focused. Unlike X11, pressing a key or holding a physical mouse button without moving the cursor or switching focus will not trigger takeover on its own; move the cursor, switch focus, press `Esc` on the control bar, or use `Ctrl+Space`.
4. **Primary-display capture scope**: Multi-monitor layouts with mixed HiDPI scales (`scale: 2`, fractional scaling) and rotated outputs (`transform: 1/3/5/7`) are mapped across the full logical bounding box for accurate `motion_absolute` delivery, while screenshots remain scoped to the primary display (or a user-selected region on it).
5. **Wayland overlay & global shortcuts**: Window placement and global shortcut registration (`Ctrl+Space`, `Alt+Space`) on Wayland depend on compositor rules and `xdg-desktop-portal` GlobalShortcuts support.
