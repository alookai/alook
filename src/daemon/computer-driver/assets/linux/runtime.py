#!/usr/bin/env python3
"""Persistent Linux AT-SPI2 + X11/Wayland NDJSON helper for @alook/computer-driver."""

import collections
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid


def _load_primitives():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "primitives.py")
    spec = importlib.util.spec_from_file_location("alook_linux_primitives", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _RuntimeProxy:
    def __getattr__(self, name):
        return globals()[name]


_RT = _RuntimeProxy()
PRIMS = _load_primitives()

MAX_DEPTH = 32
DEFAULT_MAX_NODES = 400
MAX_CACHED_WINDOWS = 32
WALK_DEADLINE_SECONDS = 8.0
SECURITY_AGENTS = (
    "polkit",
    "hyprpolkitagent",
    "pinentry",
    "ssh-askpass",
    "lxpolkit",
)
BLOCKED_APPS = (
    "1password",
    "bitwarden",
    "dashlane",
    "lastpass",
    "nordpass",
    "protonpass",
    "keepass",
    "seahorse",
    "kwallet",
    "enpass",
    "keeper",
    "strongbox",
    "roboform",
)
ATSPI_HINT = (
    "Install python3-gi and gir1.2-atspi-2.0, and ensure at-spi2-core is running "
    "(e.g. `sudo apt install python3-gi gir1.2-atspi-2.0 at-spi2-core`)."
)
XDOTOOL_MODIFIERS = {
    "ctrl": "ctrl", "control": "ctrl", "cmdorctrl": "ctrl",
    "alt": "alt", "opt": "alt", "option": "alt",
    "shift": "shift",
    "meta": "super", "cmd": "super", "command": "super", "win": "super", "windows": "super", "super": "super",
}
XDOTOOL_KEYSYMS = {
    "enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape",
    "tab": "Tab", "space": "space", "spacebar": "space",
    "backspace": "BackSpace", "bs": "BackSpace",
    "del": "Delete", "delete": "Delete", "forwarddelete": "Delete", "insert": "Insert", "ins": "Insert",
    "up": "Up", "down": "Down", "left": "Left", "right": "Right",
    "home": "Home", "end": "End", "pageup": "Page_Up", "pagedown": "Page_Down",
    "-": "minus", "=": "equal", "/": "slash", "[": "bracketleft", "]": "bracketright",
    "\\": "backslash", ";": "semicolon", "'": "apostrophe", ",": "comma", ".": "period",
    "`": "grave", "+": "plus",
}

try:
    import gi  # type: ignore

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi  # type: ignore

    try:
        Atspi.init()
    except Exception:
        pass
    if hasattr(Atspi, "set_timeout"):
        try:
            Atspi.set_timeout(1500, 3000)
        except Exception:
            pass
    ATSPI_IMPORT_ERROR = None
except Exception as exc:  # pragma: no cover
    Atspi = None
    ATSPI_IMPORT_ERROR = str(exc)

SNAPSHOT_SEQ = 0
CACHED_NODES = collections.OrderedDict()


class _PolicyBlockedError(Exception):
    def __init__(self, code, error, hint=None):
        super().__init__(error)
        self.code = code
        self.error = error
        self.hint = hint


def is_wayland():
    return bool(os.environ.get("WAYLAND_DISPLAY", "").strip())


def ok(result):
    return {"ok": True, "result": result}


def fail(code, error, hint=None):
    out = {"ok": False, "code": code, "error": error}
    if hint:
        out["hint"] = hint
    return out


def is_security_agent(name):
    low = (name or "").strip().lower()
    return any(tok in low for tok in SECURITY_AGENTS)


def is_blocked_app(name):
    compact = (name or "").strip().lower().replace(" ", "")
    return any(tok in compact for tok in BLOCKED_APPS)


def check_app_policy(name):
    if is_security_agent(name):
        return fail("security_prompt_blocked", f"Blocked OS security prompt: {name}")
    if is_blocked_app(name):
        return fail("app_blocked", f"Blocked sensitive credential manager: {name}")
    return None


def cache_window_nodes(win_id, nodes):
    CACHED_NODES[win_id] = nodes
    CACHED_NODES.move_to_end(win_id)
    while len(CACHED_NODES) > MAX_CACHED_WINDOWS:
        CACHED_NODES.popitem(last=False)


def to_xdotool_key(combo):
    raw = (combo or "").strip()
    if not raw:
        return None
    if raw == "+":
        return "plus"
    trailing_plus = raw.endswith("++")
    head = raw[:-2] if trailing_plus else raw
    if trailing_plus and (not head or head.endswith("+")):
        return None
    parts = []
    if head:
        for seg in head.split("+"):
            tok = seg.strip()
            if not tok:
                return None
            parts.append(tok)
    if trailing_plus:
        parts.append("+")
    if not parts:
        return None
    out = []
    for idx, token in enumerate(parts):
        if token in XDOTOOL_KEYSYMS:
            out.append(XDOTOOL_KEYSYMS[token])
            continue
        if token.startswith("-"):
            return None
        low = token.lower().replace(" ", "").replace("_", "").replace("-", "")
        if not low:
            return None
        is_last = idx == len(parts) - 1
        if (not is_last or len(parts) == 1) and low in XDOTOOL_MODIFIERS:
            out.append(XDOTOOL_MODIFIERS[low])
        elif low in XDOTOOL_KEYSYMS:
            out.append(XDOTOOL_KEYSYMS[low])
        elif low.startswith("f") and low[1:].isdigit() and 1 <= int(low[1:]) <= 24:
            out.append(f"F{int(low[1:])}")
        elif len(token) == 1 and token.isascii() and token.isalnum():
            out.append(token)
        else:
            return None
    return "+".join(out) if out else None


def clean_text(raw):
    return " ".join((raw or "").replace("\r", " ").replace("\n", " ").replace("\t", " ").split())[:160]


def get_desktop():
    if Atspi is None:
        return None, fail("helper_unavailable", f"AT-SPI2 Python bindings unavailable: {ATSPI_IMPORT_ERROR}", ATSPI_HINT)
    try:
        desktop = Atspi.get_desktop(0)
        return (desktop, None) if desktop is not None else (None, fail("permission_denied", "AT-SPI2 desktop returned None.", ATSPI_HINT))
    except Exception as exc:
        return None, fail("permission_denied", f"Failed to connect to AT-SPI2 desktop: {exc}", ATSPI_HINT)


def has_state(node, state_type):
    try:
        ss = node.get_state_set()
        return bool(ss and ss.contains(state_type))
    except Exception:
        return False


def node_bounds(node):
    try:
        comp = node.get_component_iface()
        ext = comp.get_extents(Atspi.CoordType.SCREEN) if comp else None
        if ext and ext.width > 0 and ext.height > 0:
            return {"x": int(ext.x), "y": int(ext.y), "width": int(ext.width), "height": int(ext.height)}
    except Exception:
        pass
    return None


def safe_pid(app_node):
    try:
        return int(app_node.get_process_id())
    except Exception:
        return 0


def safe_children(node):
    out = []
    try:
        count = node.get_child_count()
    except Exception:
        return out
    for i in range(count):
        try:
            child = node.get_child_at_index(i)
            if child is not None:
                out.append((i, child))
        except Exception:
            continue
    return out


def app_info(app_node):
    try:
        name = (app_node.get_name() or "unknown").strip() or "unknown"
    except Exception:
        name = "unknown"
    pid = safe_pid(app_node)
    active = any(has_state(win, Atspi.StateType.ACTIVE) for _, win in safe_children(app_node))
    return {"id": f"{name.lower()}:{pid}", "name": name, "pid": pid, "active": active}


def window_info(win_node, index, pid):
    try:
        title = (win_node.get_name() or "").strip()
    except Exception:
        title = ""
    bounds = node_bounds(win_node)
    info = {
        "id": f"atspi:{pid}:{index}",
        "index": index,
        "title": title,
        "appPid": pid,
        "minimized": has_state(win_node, Atspi.StateType.ICONIFIED),
        "focused": has_state(win_node, Atspi.StateType.ACTIVE),
    }
    if bounds:
        info["bounds"] = bounds
    return info


def assert_no_security_foreground(desktop):
    for _, app in safe_children(desktop):
        try:
            name = (app.get_name() or "").strip()
        except Exception:
            continue
        if not is_security_agent(name):
            continue
        if any(has_state(win, Atspi.StateType.ACTIVE) for _, win in safe_children(app)):
            return fail("security_prompt_blocked", f"Blocked active OS security prompt: {name}")
    return None


def find_app(desktop, selector):
    needle = (selector or "").strip().lower()
    if not needle:
        return None, fail("app_not_found", "Application selector cannot be empty.")
    pol = check_app_policy(needle)
    if pol:
        return None, pol
    num_pid = int(needle) if needle.isdigit() else None
    partial = None
    for _, app in safe_children(desktop):
        try:
            name = (app.get_name() or "").strip()
        except Exception:
            continue
        pid = safe_pid(app)
        exact = (num_pid is not None and pid == num_pid) or name.lower() == needle
        if exact or (needle and needle in name.lower()):
            pol = check_app_policy(name)
            if pol:
                return None, pol
            if exact:
                return app, None
            if partial is None:
                partial = app
    return (partial, None) if partial is not None else (None, fail("app_not_found", f"Application not found: {selector}"))


def select_window(app_node, window_id=None, window_index=None):
    pid = safe_pid(app_node)
    wins = safe_children(app_node)
    if not wins:
        return None, -1, fail("window_not_found", "No accessible windows found.")
    if window_id:
        for idx, (orig, win) in enumerate(wins):
            if window_id in (f"atspi:{pid}:{idx}", f"atspi:{pid}:{orig}"):
                return win, idx, None
        return None, -1, fail("window_not_found", f"Window id not found: {window_id}")
    if window_index is not None:
        if 0 <= window_index < len(wins):
            return wins[window_index][1], window_index, None
        return None, -1, fail("window_not_found", f"Window index out of range: {window_index}")
    for idx, (_, win) in enumerate(wins):
        if has_state(win, Atspi.StateType.ACTIVE):
            return win, idx, None
    return wins[0][1], 0, None


def resolve_target(params, need_window=True):
    desktop, err = get_desktop()
    if err:
        return None, None, None, -1, err
    app, err = find_app(desktop, params.get("app"))
    if err:
        return desktop, None, None, -1, err
    if not need_window:
        return desktop, app, None, -1, None
    win, win_index, err = select_window(app, params.get("windowId"), params.get("windowIndex"))
    return desktop, app, win, win_index, err


def _private_screenshot_dir():
    uid = os.getuid()
    shot_dir = os.path.join(tempfile.gettempdir(), f"computer-driver-shots-{uid}")
    try:
        st = os.lstat(shot_dir)
    except FileNotFoundError:
        os.makedirs(shot_dir, mode=0o700, exist_ok=True)
        st = os.lstat(shot_dir)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
        raise PermissionError(f"Refusing untrusted screenshot directory: {shot_dir}")
    os.chmod(shot_dir, 0o700)
    return shot_dir


def capture_screenshot(bounds, fmt="png", som_boxes=None, max_edge=None, scale=None, desktop=None, require_crop=False):
    out_fmt = "jpeg" if fmt == "jpeg" else "png"
    valid_crop = bool(bounds and bounds["x"] >= 0 and bounds["y"] >= 0 and bounds["width"] > 0 and bounds["height"] > 0)
    if require_crop and not valid_crop:
        return {"path": "", "format": out_fmt, "error": "Target window has no valid screen bounds for cropped capture."}
    crop_rect = bounds if valid_crop else None
    pol = PRIMS.assert_no_blocked_window_overlaps_rect(_RT, desktop, crop_rect)
    if pol:
        out = {"path": "", "format": out_fmt, "code": pol["code"], "error": pol["error"]}
        if pol.get("hint"):
            out["hint"] = pol["hint"]
        return out
    try:
        shot_dir = _private_screenshot_dir()
    except Exception as exc:
        return {"path": "", "format": out_fmt, "error": str(exc)}
    ext = "jpg" if out_fmt == "jpeg" else "png"
    out_path = os.path.join(shot_dir, f"computer-driver-{uuid.uuid4().hex}.{ext}")
    if is_wayland():
        candidates = PRIMS.wayland_screenshot_candidates(out_path, bounds, out_fmt, require_crop=require_crop)
        if not candidates:
            err_msg = "Wayland `grim` is required for cropped window screenshots." if require_crop else "Neither grim, spectacle, nor gnome-screenshot is installed for Wayland screenshots"
            return {"path": "", "format": out_fmt, "error": err_msg}
    else:
        candidates = []
        imp = shutil.which("import")
        if imp and (valid_crop or not require_crop):
            cmd = [imp, "-window", "root"]
            if valid_crop:
                cmd.extend(["-crop", f"{bounds['width']}x{bounds['height']}+{bounds['x']}+{bounds['y']}"])
            cmd.append(out_path)
            candidates.append((cmd, valid_crop, out_fmt))
        if not candidates:
            return {"path": "", "format": out_fmt, "error": "ImageMagick `import` is required for X11 screenshots"}

    last_err = "screenshot failed"
    used_crop = False
    actual_fmt = out_fmt
    succeeded = False
    for cmd, cand_crop, cand_fmt in candidates:
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10, check=False)
            if proc.returncode == 0 and os.path.exists(out_path):
                used_crop = cand_crop
                actual_fmt = cand_fmt
                succeeded = True
                break
            last_err = (proc.stderr or f"screenshot exit {proc.returncode}").strip()
        except Exception as exc:
            last_err = str(exc)
        if os.path.exists(out_path):
            try:
                os.unlink(out_path)
            except OSError:
                pass
    if not succeeded:
        return {"path": "", "format": out_fmt, "error": last_err}

    pol_after = PRIMS.assert_no_blocked_window_overlaps_rect(_RT, desktop, crop_rect)
    if pol_after:
        try:
            os.unlink(out_path)
        except OSError:
            pass
        out = {"path": "", "format": actual_fmt, "code": pol_after["code"], "error": pol_after["error"]}
        if pol_after.get("hint"):
            out["hint"] = pol_after["hint"]
        return out

    os.chmod(out_path, 0o600)
    info = {"path": out_path, "format": actual_fmt}
    if used_crop and bounds:
        info.update({"width": bounds["width"], "height": bounds["height"]})
    pw, ph, eff_scale, annotated, note = PRIMS.postprocess_screenshot(
        out_path, actual_fmt, max_edge=max_edge, scale=scale,
        boxes=som_boxes, win_bounds=bounds if used_crop else None,
    )
    if pw is not None and ph is not None:
        info.update({"width": pw, "height": ph})
    if eff_scale is not None and (max_edge is not None or scale is not None):
        info["scale"] = eff_scale
    if som_boxes is not None:
        info["annotated"] = annotated
        if note:
            info["annotationNote"] = note
    return info


def walk_tree(node, depth, max_nodes, nodes, lines, state, deadline=None, som_boxes=None):
    if node is None or depth > MAX_DEPTH:
        return
    if len(nodes) >= max_nodes or (deadline is not None and time.monotonic() >= deadline):
        state["truncated"] = True
        return
    idx = len(nodes)
    nodes.append(node)
    try:
        role_enum = node.get_role()
        role_name = (node.get_role_name() or "element").replace(" ", "_")
    except Exception:
        role_enum, role_name = None, "element"
    try:
        name = clean_text(node.get_name())
    except Exception:
        name = ""
    val = "[REDACTED]" if role_enum == getattr(Atspi.Role, "PASSWORD_TEXT", object()) else ""
    if not val:
        try:
            ti = node.get_text_iface()
            n_chars = min(ti.get_character_count(), 160) if ti else 0
            if n_chars > 0:
                val = clean_text(ti.get_text(0, n_chars))
        except Exception:
            pass
    parts = ["\t" * depth + f"{idx} {role_name}"]
    if name:
        parts.append('"' + name.replace('"', "'") + '"')
    if val:
        parts.append('val="' + val.replace('"', "'") + '"')
    if not has_state(node, Atspi.StateType.ENABLED):
        parts.append("[disabled]")
    bounds = node_bounds(node)
    if bounds:
        parts.append(f"@({bounds['x']},{bounds['y']} {bounds['width']}x{bounds['height']})")
        if som_boxes is not None and len(som_boxes) < 80 and depth > 0 and role_name.lower() in PRIMS.SOM_INTERACTIVE_ROLES:
            som_boxes.append({"index": idx, "bounds": bounds})
    lines.append(" ".join(parts))
    if deadline is not None and time.monotonic() >= deadline:
        state["truncated"] = True
        return
    for _, child in safe_children(node):
        if len(nodes) >= max_nodes or (deadline is not None and time.monotonic() >= deadline):
            state["truncated"] = True
            break
        walk_tree(child, depth + 1, max_nodes, nodes, lines, state, deadline, som_boxes)


def build_snapshot(app_node, win_node, win_index, max_nodes=DEFAULT_MAX_NODES, no_shot=False, fmt="png", annotate=False, desktop=None):
    global SNAPSHOT_SEQ
    nodes, lines, state = [], [], {"truncated": False}
    som_boxes = [] if (not no_shot and annotate) else None
    deadline = time.monotonic() + WALK_DEADLINE_SECONDS
    walk_tree(win_node, 0, max_nodes or DEFAULT_MAX_NODES, nodes, lines, state, deadline, som_boxes)
    win = window_info(win_node, win_index, safe_pid(app_node))
    cache_window_nodes(win["id"], nodes)
    SNAPSHOT_SEQ += 1
    snap_id = f"linux-{SNAPSHOT_SEQ}"
    snap = {"id": snap_id, "app": app_info(app_node), "window": win, "treeText": "\n".join(lines), "elementCount": len(nodes)}
    if state["truncated"]:
        snap["truncated"] = True
    if not no_shot:
        shot = capture_screenshot(win.get("bounds"), fmt, som_boxes=som_boxes, desktop=desktop, require_crop=True)
        if shot.get("code") in ("app_blocked", "security_prompt_blocked"):
            raise _PolicyBlockedError(shot["code"], shot["error"], shot.get("hint"))
        shot["captureId"] = snap_id
        snap["screenshot"] = shot
    return snap


def run_x11_synthetic(desktop, kind, params, pid, win_meta, target_node=None, after_hover=None):
    if is_wayland():
        return None, fail(
            "unsupported_capability",
            f"Synthetic {kind} is not supported on Wayland.",
            "Wayland restricts synthetic pointer/keyboard injection; use semantic element actions instead.",
        )
    if not os.environ.get("DISPLAY", "").strip():
        return None, fail("unsupported_capability", "No X11 DISPLAY available for synthetic input.")
    sec_err = assert_no_security_foreground(desktop)
    if sec_err:
        return None, sec_err
    already_focused = bool(win_meta.get("focused"))
    if not already_focused and not params.get("restoreWindow"):
        return None, fail("window_not_focused", f"Synthetic {kind} on X11 requires focusing the target window.", 'Pass "restoreWindow": true.')
    xdotool = shutil.which("xdotool")
    if not xdotool:
        return None, fail("helper_unavailable", "xdotool is required for X11 synthetic input.", "Install xdotool.")
    bounds = win_meta.get("bounds")
    pre_coords = []
    if kind in ("click", "scroll"):
        if params.get("x") is not None and params.get("y") is not None:
            pre_coords.append((int(params["x"]), int(params["y"]), f"{kind} coordinate"))
        elif bounds and bounds.get("width", 0) > 0 and bounds.get("height", 0) > 0:
            pre_coords.append((int(bounds["x"] + bounds["width"] / 2), int(bounds["y"] + bounds["height"] / 2), f"{kind} coordinate"))
        else:
            return None, fail("window_not_focused", "Target window has no valid on-screen bounds for synthetic pointer input.")
    elif kind == "hover":
        hx, ex = PRIMS.require_int(params, "x")
        hy, ey = PRIMS.require_int(params, "y")
        if ex or ey:
            return None, fail("invalid_argument", ex or ey)
        pre_coords.append((hx, hy, "Hover coordinate"))
    elif kind == "drag":
        fx, e1 = PRIMS.require_int(params, "fromX")
        fy, e2 = PRIMS.require_int(params, "fromY")
        tx, e3 = PRIMS.require_int(params, "toX")
        ty, e4 = PRIMS.require_int(params, "toY")
        if e1 or e2 or e3 or e4:
            return None, fail("invalid_argument", e1 or e2 or e3 or e4)
        pre_coords.extend([(fx, fy, "Drag start coordinate"), (tx, ty, "Drag end coordinate")])
    for px, py, lbl in pre_coords:
        b_err = PRIMS.assert_x11_bounds_contained(_RT, win_meta, px, py, label=lbl)
        if b_err:
            return None, b_err
    saved = {}
    loc = subprocess.run([xdotool, "getmouselocation", "--shell"], capture_output=True, text=True, timeout=5, check=False)
    for line in loc.stdout.splitlines() if loc.returncode == 0 else []:
        if "=" in line:
            k, v = line.split("=", 1)
            saved[k.strip()] = v.strip()
    prev_active_wid = None
    if kind in ("hover", "drag") and not already_focused and params.get("restoreWindow"):
        aw = subprocess.run([xdotool, "getactivewindow"], capture_output=True, text=True, timeout=5, check=False)
        if aw.returncode == 0 and (aw.stdout or "").strip():
            prev_active_wid = aw.stdout.strip().splitlines()[0].strip()
    moved_cursor = False
    activated_target = False
    try:
        if not already_focused:
            wid = PRIMS.find_x11_window_id(xdotool, pid, win_meta.get("title") or "")
            if not wid:
                return None, fail("window_not_focused", f"Could not locate visible X11 window for pid {pid} to focus.")
            act_res = subprocess.run([xdotool, "windowactivate", "--sync", wid], capture_output=True, text=True, timeout=5, check=False)
            if act_res.returncode != 0:
                return None, fail("window_not_focused", f"Failed to focus X11 window {wid}: {(act_res.stderr or '').strip() or act_res.returncode}")
            activated_target = True
            sec_err = assert_no_security_foreground(desktop)
            if sec_err:
                return None, sec_err
        if kind in ("click", "scroll"):
            if kind == "click":
                btn = {"left": "1", "middle": "2", "right": "3"}.get(str(params.get("button", "left")).lower(), "1")
                repeat = max(1, int(params.get("clicks") or 1))
            else:
                btn = {"up": "4", "down": "5", "left": "6", "right": "7"}.get(str(params.get("direction") or "down"), "5")
                repeat = max(1, int(params.get("amount") or 3))
            cx, cy, lbl = pre_coords[0]
            hit_err, probed = PRIMS.assert_x11_pointer_target_allowed(_RT, desktop, xdotool, pid, win_meta, cx, cy, label=lbl, probe_cursor=True)
            if probed:
                moved_cursor = True
            if hit_err:
                return None, hit_err
            moved_cursor = True
            subprocess.run([xdotool, "mousemove", "--sync", "--", str(cx), str(cy), "click", "--repeat", str(repeat), btn], capture_output=True, text=True, check=True, timeout=5)
            return {"effect": "unverifiable", "delivery": "foreground", "route": "synthetic_events", "evidence": f"xdotool:{kind}:{btn}"}, None
        if kind == "typeText":
            if target_node is not None or (params.get("x") is not None and params.get("y") is not None):
                focused_el = False
                if target_node is not None:
                    try:
                        comp = target_node.get_component_iface()
                        if comp is not None and hasattr(comp, "grab_focus"):
                            focused_el = bool(comp.grab_focus())
                    except Exception:
                        focused_el = False
                if not focused_el:
                    if params.get("x") is not None and params.get("y") is not None:
                        cx, cy = int(params["x"]), int(params["y"])
                        hit_err, probed = PRIMS.assert_x11_pointer_target_allowed(_RT, desktop, xdotool, pid, win_meta, cx, cy, label="Element focus coordinate", probe_cursor=True)
                        if probed:
                            moved_cursor = True
                        if hit_err:
                            return None, hit_err
                        moved_cursor = True
                        subprocess.run([xdotool, "mousemove", "--sync", "--", str(cx), str(cy), "click", "1"], capture_output=True, text=True, check=True, timeout=5)
                    elif target_node is not None:
                        return None, fail("element_not_clickable", "Target element cannot be focused for synthetic typing.")
            subprocess.run([xdotool, "type", "--clearmodifiers", "--", str(params.get("text") or "")], capture_output=True, text=True, check=True, timeout=10)
            return {"effect": "unverifiable", "delivery": "foreground", "route": "synthetic_events", "committed": "unproven", "evidence": "xdotool:type"}, None
        if kind == "hover":
            cx, cy, lbl = pre_coords[0]
            hit_err, probed = PRIMS.assert_x11_pointer_target_allowed(_RT, desktop, xdotool, pid, win_meta, cx, cy, label=lbl, probe_cursor=True)
            if probed:
                moved_cursor = True
            if hit_err:
                return None, hit_err
            if not probed:
                moved_cursor = True
                subprocess.run([xdotool, "mousemove", "--sync", "--", str(cx), str(cy)], capture_output=True, text=True, check=True, timeout=5)
            wait_ms = max(0, min(3000, int(params.get("waitMs") if params.get("waitMs") is not None else 100)))
            if wait_ms > 0:
                time.sleep(wait_ms / 1000.0)
            snap = after_hover() if after_hover else None
            meta = {"effect": "unverifiable", "delivery": "foreground", "route": "synthetic_events", "evidence": f"xdotool:hover:{cx},{cy}"}
            if snap is not None:
                meta["_snapshot"] = snap
            return meta, None
        if kind == "drag":
            btn = "3" if str(params.get("button", "left")).lower() == "right" else "1"
            (fx, fy, flbl), (tx, ty, tlbl) = pre_coords[0], pre_coords[1]
            for px, py, lbl in ((fx, fy, flbl), (tx, ty, tlbl)):
                hit_err, probed = PRIMS.assert_x11_pointer_target_allowed(_RT, desktop, xdotool, pid, win_meta, px, py, label=lbl, probe_cursor=True)
                if probed:
                    moved_cursor = True
                if hit_err:
                    return None, hit_err
            steps = max(2, min(30, int(params.get("steps") or 10)))
            dur_ms = max(50, min(3000, int(params.get("durationMs") or 250)))
            moved_cursor = True
            subprocess.run([xdotool, "mousemove", "--sync", "--", str(fx), str(fy), "mousedown", btn], capture_output=True, text=True, check=True, timeout=5)
            try:
                step_s = (dur_ms / 1000.0) / steps
                for i in range(1, steps + 1):
                    time.sleep(step_s)
                    ix = int(round(fx + (tx - fx) * (i / steps)))
                    iy = int(round(fy + (ty - fy) * (i / steps)))
                    subprocess.run([xdotool, "mousemove", "--sync", "--", str(ix), str(iy)], capture_output=True, text=True, check=True, timeout=5)
            finally:
                subprocess.run([xdotool, "mouseup", btn], capture_output=True, text=True, timeout=5, check=False)
            return {"effect": "unverifiable", "delivery": "foreground", "route": "synthetic_events", "evidence": f"xdotool:drag:{btn}"}, None
        if kind in ("pressKey", "hotkey"):
            key = to_xdotool_key(str(params.get("key") or ""))
            if not key:
                return None, fail("invalid_argument", f"Invalid or unsupported X11 key combo: {params.get('key')}")
            subprocess.run([xdotool, "key", "--clearmodifiers", "--", key], capture_output=True, text=True, check=True, timeout=5)
            return {"effect": "unverifiable", "delivery": "foreground", "route": "synthetic_events", "evidence": f"xdotool:key:{key}"}, None
        return None, fail("action_not_supported", f"Unsupported action: {kind}")
    except Exception as exc:
        return None, fail("accessibility_error", f"X11 synthetic {kind} failed: {exc}")
    finally:
        if moved_cursor and "X" in saved and "Y" in saved:
            time.sleep(0.025)
            subprocess.run([xdotool, "mousemove", "--", saved["X"], saved["Y"]], capture_output=True, text=True, timeout=5, check=False)
        if activated_target and params.get("restoreWindow") and prev_active_wid:
            subprocess.run([xdotool, "windowactivate", "--", prev_active_wid], capture_output=True, text=True, timeout=5, check=False)


def handle_action(kind, params):
    desktop, app, win, win_index, err = resolve_target(params, need_window=True)
    if err:
        return err
    pid = safe_pid(app)
    win_meta = window_info(win, win_index, pid)
    if kind == "windowAction":
        return PRIMS.handle_window_action(_RT, desktop, app, win, win_index, pid, win_meta, params)
    el_idx = params.get("elementIndex")
    meta = None
    synth_params = dict(params)
    no_shot = bool(params.get("noScreenshot") or params.get("textOnly"))

    if kind == "drag":
        def ensure_nodes(idx):
            nodes = CACHED_NODES.get(win_meta["id"])
            if not nodes or idx >= len(nodes):
                build_snapshot(app, win, win_index, max(DEFAULT_MAX_NODES, idx + 1), True)
                nodes = CACHED_NODES.get(win_meta["id"]) or []
            return nodes
        for idx_k, x_k, y_k in (("fromElementIndex", "fromX", "fromY"), ("toElementIndex", "toX", "toY")):
            if params.get(idx_k) is not None:
                idx = int(params[idx_k])
                nodes = ensure_nodes(idx)
                if idx < 0 or idx >= len(nodes):
                    return fail("element_not_found", f"Element index {idx} not found.")
                eb = node_bounds(nodes[idx])
                if not eb:
                    return fail("element_not_clickable", f"Element {idx} has no valid screen bounds.")
                synth_params[x_k] = int(eb["x"] + eb["width"] / 2)
                synth_params[y_k] = int(eb["y"] + eb["height"] / 2)
        meta, err = run_x11_synthetic(desktop, "drag", synth_params, pid, win_meta)
        if err:
            return err
        snap = build_snapshot(app, win, win_index, DEFAULT_MAX_NODES, no_shot, "png", desktop=desktop)
        return ok({"action": kind, "verified": False, "snapshot": snap, **meta})

    if el_idx is not None:
        nodes = CACHED_NODES.get(win_meta["id"])
        if not nodes or el_idx >= len(nodes):
            build_snapshot(app, win, win_index, max(DEFAULT_MAX_NODES, el_idx + 1), True)
            nodes = CACHED_NODES.get(win_meta["id"]) or []
        if el_idx < 0 or el_idx >= len(nodes):
            return fail("element_not_found", f"Element index {el_idx} not found.")
        target = nodes[el_idx]
        if kind in ("click", "setValue", "typeText") and not has_state(target, Atspi.StateType.ENABLED):
            return fail("element_not_enabled", f"Element {el_idx} is disabled.")
        el_bounds = node_bounds(target)
        if el_bounds and synth_params.get("x") is None and synth_params.get("y") is None:
            synth_params["x"] = int(el_bounds["x"] + el_bounds["width"] / 2)
            synth_params["y"] = int(el_bounds["y"] + el_bounds["height"] / 2)

        btn = str(params.get("button", "left")).lower()
        clicks = max(1, int(params.get("clicks") or 1))
        is_pwd = target.get_role() == getattr(Atspi.Role, "PASSWORD_TEXT", object())

        if kind == "click" and btn == "left" and clicks == 1:
            act = target.get_action_iface()
            if act is None or act.get_n_actions() <= 0:
                return fail("element_not_clickable", f"Element {el_idx} exposes no AT-SPI2 actions.")
            chosen_idx, chosen_name = 0, act.get_action_name(0) or "action0"
            for i in range(act.get_n_actions()):
                aname = (act.get_action_name(i) or "").lower()
                if aname in ("click", "press", "activate"):
                    chosen_idx, chosen_name = i, aname
                    break
            ok_act = bool(act.do_action(chosen_idx))
            meta = {"effect": "confirmed" if ok_act else "suspected_noop", "delivery": "background", "route": "accessibility", "evidence": f"atspi_action:{chosen_name}"}
        elif kind == "setValue":
            desired = str(params.get("value") or "")
            editable, val_iface = target.get_editable_text_iface(), target.get_value_iface()
            if editable is not None:
                editable.set_text_contents(desired)
                if is_pwd:
                    meta = {"effect": "unverifiable", "delivery": "background", "route": "accessibility", "committed": "unproven", "evidence": "atspi:EditableText:[REDACTED]"}
                else:
                    rb = target.get_text_iface().get_text(0, -1) if target.get_text_iface() else desired
                    committed = "committed" if rb == desired else "not_committed"
                    meta = {"effect": "confirmed" if committed == "committed" else "suspected_noop", "delivery": "background", "route": "accessibility", "committed": committed, "evidence": "atspi:EditableText.set_text_contents"}
            elif val_iface is not None:
                try:
                    num = float(desired)
                except ValueError:
                    return fail("invalid_argument", "Value interface requires a numeric value.")
                val_iface.set_current_value(num)
                committed = "committed" if abs(val_iface.get_current_value() - num) < 0.001 else "not_committed"
                meta = {"effect": "confirmed" if committed == "committed" else "suspected_noop", "delivery": "background", "route": "accessibility", "committed": committed, "evidence": "atspi:Value.set_current_value"}
            else:
                return fail("value_not_settable", f"Element {el_idx} does not support EditableText or Value.")
        elif kind == "typeText":
            text = str(params.get("text") or "")
            editable = None if is_pwd else target.get_editable_text_iface()
            if editable is not None:
                ti = target.get_text_iface()
                existing = ti.get_text(0, -1) if ti else ""
                editable.insert_text(len(existing), text, len(text.encode("utf-8")))
                after = ti.get_text(0, -1) if ti else existing + text
                committed = "committed" if after.endswith(text) else "not_committed"
                meta = {"effect": "confirmed" if committed == "committed" else "suspected_noop", "delivery": "background", "route": "accessibility", "committed": committed, "evidence": "atspi:EditableText.insert_text"}
            else:
                meta, err = run_x11_synthetic(desktop, "typeText", synth_params, pid, win_meta, target_node=target)
                if err:
                    return err
        else:
            if kind in ("click", "scroll", "hover") and (synth_params.get("x") is None or synth_params.get("y") is None):
                return fail("element_not_clickable", f"Element {el_idx} has no valid screen bounds.")
            if kind == "hover":
                meta, err = run_x11_synthetic(desktop, kind, synth_params, pid, win_meta, after_hover=lambda: build_snapshot(app, win, win_index, DEFAULT_MAX_NODES, no_shot, "png", desktop=desktop))
            else:
                meta, err = run_x11_synthetic(desktop, kind, synth_params, pid, win_meta)
            if err:
                return err
    else:
        if kind == "hover":
            meta, err = run_x11_synthetic(desktop, kind, synth_params, pid, win_meta, after_hover=lambda: build_snapshot(app, win, win_index, DEFAULT_MAX_NODES, no_shot, "png", desktop=desktop))
        else:
            meta, err = run_x11_synthetic(desktop, kind, synth_params, pid, win_meta)
        if err:
            return err

    snap = meta.pop("_snapshot", None) if isinstance(meta, dict) else None
    if snap is None:
        snap = build_snapshot(app, win, win_index, DEFAULT_MAX_NODES, no_shot, "png", desktop=desktop)
    return ok({"action": kind, "verified": meta["effect"] == "confirmed", "snapshot": snap, **meta})


def dispatch(req):
    try:
        return _dispatch_inner(req)
    except _PolicyBlockedError as exc:
        return fail(exc.code, exc.error, exc.hint)


def _dispatch_inner(req):
    op, params = req.get("op"), req.get("params") or {}
    if op == "permissions":
        desktop, err = get_desktop()
        a11y_ok = err is None and desktop is not None
        a11y_hint = (err.get("hint") or err.get("error")) if err else None
        shot_ok = PRIMS.has_wayland_screenshot_tool() if is_wayland() else bool(shutil.which("import"))
        shot_hint = None if shot_ok else ("Install `grim`, `spectacle`, or `gnome-screenshot` for Wayland screenshots." if is_wayland() else "Install ImageMagick `import` for X11 screenshots.")
        return ok([
            {"id": "accessibility", "granted": a11y_ok, "status": "granted" if a11y_ok else "denied", **({"hint": a11y_hint} if a11y_hint else {})},
            {"id": "screenshots", "granted": shot_ok, "status": "granted" if shot_ok else "denied", **({"hint": shot_hint} if shot_hint else {})},
        ])
    if op == "listApps":
        desktop, err = get_desktop()
        if err:
            return err
        apps = []
        for _, app in safe_children(desktop):
            try:
                name = (app.get_name() or "").strip()
            except Exception:
                continue
            if name and not is_security_agent(name):
                apps.append(app_info(app))
        return ok(apps)
    if op == "launchApp":
        app_name = (params.get("app") or "").strip()
        pol = check_app_policy(app_name)
        if pol:
            return pol
        exe = shutil.which(app_name)
        if not exe and not os.path.exists(app_name):
            return fail("app_not_found", f"Executable not found: {app_name}")
        proc = subprocess.Popen([exe or app_name], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        threading.Thread(target=proc.wait, daemon=True).start()
        time.sleep(0.2)
        return ok({"id": f"{os.path.basename(app_name).lower()}:{proc.pid}", "name": os.path.basename(app_name), "pid": proc.pid, "active": bool(params.get("activate", True))})
    if op == "listWindows":
        _, app, _, _, err = resolve_target(params, need_window=False)
        if err:
            return err
        pid = safe_pid(app)
        return ok([window_info(w, idx, pid) for idx, (_, w) in enumerate(safe_children(app))])
    if op == "getAppState":
        desktop, app, win, win_index, err = resolve_target(params, need_window=True)
        if err:
            return err
        return ok(build_snapshot(
            app, win, win_index,
            params.get("maxElements") or DEFAULT_MAX_NODES,
            bool(params.get("noScreenshot") or params.get("textOnly")),
            params.get("screenshotFormat") or "png",
            bool(params.get("annotate")),
            desktop=desktop,
        ))
    if op == "readClipboard":
        return PRIMS.read_clipboard(_RT, params)
    if op == "writeClipboard":
        return PRIMS.write_clipboard(_RT, params)
    if op == "captureDisplay":
        return PRIMS.capture_display(_RT, params)
    if op == "action":
        return handle_action(req.get("kind"), params)
    return fail("invalid_argument", f"Unknown helper operation: {op}")


def main():
    if "--serve" not in sys.argv:
        sys.stdout.write(json.dumps(ok({"ready": True})) + "\n")
        sys.stdout.flush()
        return
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            resp = dispatch(json.loads(line))
        except Exception as exc:
            resp = fail("accessibility_error", str(exc))
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
