#!/usr/bin/env python3
"""Persistent Linux AT-SPI2 + X11/Wayland NDJSON helper for @alook/computer-driver."""

import collections
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

MAX_DEPTH = 32
DEFAULT_MAX_NODES = 400
MAX_CACHED_WINDOWS = 32
WALK_DEADLINE_SECONDS = 8.0
SECURITY_AGENTS = (
    "polkit-gnome-authentication-agent",
    "polkit-kde-authentication-agent",
    "polkit-mate-authentication-agent",
    "lxpolkit",
    "xfce-polkit",
)
ATSPI_HINT = (
    "Install python3-gi and gir1.2-atspi-2.0, and ensure at-spi2-core is running "
    "(e.g. `sudo apt install python3-gi gir1.2-atspi-2.0 at-spi2-core`)."
)
XDOTOOL_MODIFIERS = {
    "ctrl": "ctrl",
    "control": "ctrl",
    "alt": "alt",
    "opt": "alt",
    "option": "alt",
    "shift": "shift",
    "meta": "super",
    "cmd": "super",
    "command": "super",
    "win": "super",
    "windows": "super",
    "super": "super",
    "cmdorctrl": "ctrl",
}
XDOTOOL_KEYSYMS = {
    "enter": "Return",
    "return": "Return",
    "esc": "Escape",
    "escape": "Escape",
    "tab": "Tab",
    "space": "space",
    "spacebar": "space",
    "backspace": "BackSpace",
    "bs": "BackSpace",
    "del": "Delete",
    "delete": "Delete",
    "forwarddelete": "Delete",
    "up": "Up",
    "down": "Down",
    "left": "Left",
    "right": "Right",
    "home": "Home",
    "end": "End",
    "pageup": "Page_Up",
    "pagedown": "Page_Down",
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


def cache_window_nodes(win_id, nodes):
    CACHED_NODES[win_id] = nodes
    CACHED_NODES.move_to_end(win_id)
    while len(CACHED_NODES) > MAX_CACHED_WINDOWS:
        CACHED_NODES.popitem(last=False)


def to_xdotool_key(combo):
    raw = (combo or "").strip()
    if not raw:
        return ""
    parts = [part.strip() for part in raw.split("+") if part.strip()]
    if not parts:
        return "plus" if "+" in raw else ""
    out = []
    for idx, token in enumerate(parts):
        low = token.lower().replace(" ", "").replace("_", "").replace("-", "")
        is_last = idx == len(parts) - 1
        if not is_last and low in XDOTOOL_MODIFIERS:
            out.append(XDOTOOL_MODIFIERS[low])
        elif is_last and len(parts) == 1 and low in XDOTOOL_MODIFIERS:
            out.append(XDOTOOL_MODIFIERS[low])
        elif low in XDOTOOL_KEYSYMS:
            out.append(XDOTOOL_KEYSYMS[low])
        elif low.startswith("f") and low[1:].isdigit() and 1 <= int(low[1:]) <= 24:
            out.append(f"F{int(low[1:])}")
        elif len(token) == 1:
            out.append(token)
        else:
            out.append(token)
    return "+".join(out)


def is_wayland():
    return bool(os.environ.get("WAYLAND_DISPLAY", "").strip())


def ok(result):
    return {"ok": True, "result": result}


def fail(code, error, hint=None, details=None):
    out = {"ok": False, "code": code, "error": error}
    if hint:
        out["hint"] = hint
    if details:
        out["details"] = details
    return out


def is_security_agent(name):
    low = (name or "").strip().lower()
    return any(tok in low for tok in SECURITY_AGENTS)


def clean_text(raw):
    return " ".join((raw or "").replace("\r", " ").replace("\n", " ").replace("\t", " ").split())[:160]


def get_desktop():
    if Atspi is None:
        return None, fail("helper_unavailable", f"AT-SPI2 Python bindings unavailable: {ATSPI_IMPORT_ERROR}", ATSPI_HINT)
    try:
        desktop = Atspi.get_desktop(0)
        if desktop is None:
            return None, fail("permission_denied", "AT-SPI2 desktop returned None.", ATSPI_HINT)
        return desktop, None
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


def app_info(app_node):
    name = (app_node.get_name() or "unknown").strip() or "unknown"
    pid = safe_pid(app_node)
    active = False
    try:
        for i in range(app_node.get_child_count()):
            win = app_node.get_child_at_index(i)
            if win and has_state(win, Atspi.StateType.ACTIVE):
                active = True
                break
    except Exception:
        pass
    return {"id": f"{name.lower()}:{pid}", "name": name, "pid": pid, "active": active}


def window_info(win_node, index, pid):
    bounds = node_bounds(win_node)
    info = {
        "id": f"atspi:{pid}:{index}",
        "index": index,
        "title": (win_node.get_name() or "").strip(),
        "appPid": pid,
        "minimized": has_state(win_node, Atspi.StateType.ICONIFIED),
        "focused": has_state(win_node, Atspi.StateType.ACTIVE),
    }
    if bounds:
        info["bounds"] = bounds
    return info


def find_app(desktop, selector):
    needle = (selector or "").strip().lower()
    if is_security_agent(needle):
        return None, fail("security_prompt_blocked", f"Blocked polkit authentication prompt: {selector}")
    num_pid = int(needle) if needle.isdigit() else None
    partial = None
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        name = (app.get_name() or "").strip()
        if is_security_agent(name):
            if needle and needle in name.lower():
                return None, fail("security_prompt_blocked", f"Blocked polkit authentication prompt: {name}")
            continue
        if (num_pid is not None and safe_pid(app) == num_pid) or name.lower() == needle:
            return app, None
        if partial is None and needle and needle in name.lower():
            partial = app
    return (partial, None) if partial is not None else (None, fail("app_not_found", f"Application not found: {selector}"))


def select_window(app_node, window_id=None, window_index=None):
    pid = safe_pid(app_node)
    wins = [(i, app_node.get_child_at_index(i)) for i in range(app_node.get_child_count())]
    wins = [(i, w) for i, w in wins if w is not None]
    if not wins:
        return None, -1, fail("window_not_found", f"No accessible windows for {app_node.get_name()}")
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


def capture_screenshot(bounds, fmt="png"):
    out_fmt = "jpeg" if fmt == "jpeg" else "png"
    out_path = os.path.join(tempfile.gettempdir(), f"alook-computer-{uuid.uuid4().hex}.{('jpg' if out_fmt == 'jpeg' else 'png')}")
    if is_wayland():
        grim = shutil.which("grim")
        if not grim:
            return {"path": "", "format": out_fmt, "error": "grim not installed for Wayland screenshots"}
        cmd = [grim] + (["-g", f"{bounds['x']},{bounds['y']} {bounds['width']}x{bounds['height']}"] if bounds else []) + [out_path]
    else:
        imp, scrot = shutil.which("import"), shutil.which("scrot")
        if imp:
            cmd = [imp, "-window", "root"] + (["-crop", f"{bounds['width']}x{bounds['height']}+{bounds['x']}+{bounds['y']}"] if bounds else []) + [out_path]
        elif scrot:
            cmd = [scrot, out_path]
        else:
            return {"path": "", "format": out_fmt, "error": "Neither ImageMagick `import` nor `scrot` is installed"}
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10, check=False)
        if proc.returncode != 0 or not os.path.exists(out_path):
            return {"path": "", "format": out_fmt, "error": (proc.stderr or f"screenshot exit {proc.returncode}").strip()}
        info = {"path": out_path, "format": out_fmt}
        if bounds:
            info.update({"width": bounds["width"], "height": bounds["height"]})
        return info
    except Exception as exc:
        return {"path": "", "format": out_fmt, "error": str(exc)}


def walk_tree(node, depth, max_nodes, nodes, lines, state, deadline=None):
    if node is None or depth > MAX_DEPTH:
        return
    if deadline is not None and time.monotonic() >= deadline:
        state["truncated"] = True
        return
    if len(nodes) >= max_nodes:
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
    lines.append(" ".join(parts))
    if deadline is not None and time.monotonic() >= deadline:
        state["truncated"] = True
        return
    try:
        count = node.get_child_count()
    except Exception:
        count = 0
    for i in range(count):
        if len(nodes) >= max_nodes or (deadline is not None and time.monotonic() >= deadline):
            state["truncated"] = True
            break
        try:
            child = node.get_child_at_index(i)
        except Exception:
            child = None
        if child is not None:
            walk_tree(child, depth + 1, max_nodes, nodes, lines, state, deadline)


def build_snapshot(app_node, win_node, win_index, max_nodes=DEFAULT_MAX_NODES, no_shot=False, fmt="png"):
    global SNAPSHOT_SEQ
    nodes, lines, state = [], [], {"truncated": False}
    deadline = time.monotonic() + WALK_DEADLINE_SECONDS
    walk_tree(win_node, 0, max_nodes or DEFAULT_MAX_NODES, nodes, lines, state, deadline)
    win = window_info(win_node, win_index, safe_pid(app_node))
    cache_window_nodes(win["id"], nodes)
    SNAPSHOT_SEQ += 1
    snap_id = f"linux-{SNAPSHOT_SEQ}"
    snap = {"id": snap_id, "app": app_info(app_node), "window": win, "treeText": "\n".join(lines), "elementCount": len(nodes)}
    if state["truncated"]:
        snap["truncated"] = True
    if not no_shot:
        shot = capture_screenshot(win.get("bounds"), fmt)
        shot["captureId"] = snap_id
        snap["screenshot"] = shot
    return snap, nodes


def run_x11_synthetic(kind, params, pid, bounds):
    if is_wayland():
        return None, fail(
            "unsupported_capability",
            f"Synthetic {kind} is not supported on Wayland.",
            "Wayland restricts synthetic pointer/keyboard injection; use semantic element actions instead.",
        )
    if not os.environ.get("DISPLAY", "").strip():
        return None, fail("unsupported_capability", "No X11 DISPLAY available for synthetic input.")
    if not params.get("restoreWindow"):
        return None, fail("window_not_focused", f"Synthetic {kind} on X11 requires focusing the target window.", "Pass restoreWindow: true.")
    xdotool = shutil.which("xdotool")
    if not xdotool:
        return None, fail("helper_unavailable", "xdotool is required for X11 synthetic input.", "Install xdotool.")
    saved = {}
    loc = subprocess.run([xdotool, "getmouselocation", "--shell"], capture_output=True, text=True, check=False)
    for line in loc.stdout.splitlines() if loc.returncode == 0 else []:
        if "=" in line:
            k, v = line.split("=", 1)
            saved[k.strip()] = v.strip()
    moved_cursor = False
    try:
        search = subprocess.run([xdotool, "search", "--pid", str(pid)], capture_output=True, text=True, check=False)
        wids = [line.strip() for line in search.stdout.splitlines() if line.strip()]
        if wids:
            subprocess.run([xdotool, "windowactivate", "--sync", wids[0]], capture_output=True, check=False, timeout=5)
        if kind == "click":
            btn = {"left": "1", "middle": "2", "right": "3"}.get(str(params.get("button", "left")).lower(), "1")
            cx = int(params["x"]) if params.get("x") is not None else int(bounds["x"] + bounds["width"] / 2)
            cy = int(params["y"]) if params.get("y") is not None else int(bounds["y"] + bounds["height"] / 2)
            moved_cursor = True
            subprocess.run([xdotool, "mousemove", "--sync", str(cx), str(cy), "click", "--repeat", str(max(1, int(params.get("clicks") or 1))), btn], check=True, timeout=5)
            return {"effect": "confirmed", "delivery": "foreground", "route": "synthetic_events", "evidence": f"xdotool:click:{btn}"}, None
        if kind == "typeText":
            subprocess.run([xdotool, "type", "--clearmodifiers", "--", str(params.get("text") or "")], check=True, timeout=10)
            return {"effect": "unverifiable", "delivery": "foreground", "route": "synthetic_events", "committed": "unproven", "evidence": "xdotool:type"}, None
        if kind in ("pressKey", "hotkey"):
            key = to_xdotool_key(str(params.get("key") or ""))
            if not key:
                return None, fail("invalid_argument", "Empty key combo.")
            subprocess.run([xdotool, "key", "--clearmodifiers", key], check=True, timeout=5)
            return {"effect": "unverifiable", "delivery": "foreground", "route": "synthetic_events", "evidence": f"xdotool:key:{key}"}, None
        if kind == "scroll":
            btn = {"up": "4", "down": "5", "left": "6", "right": "7"}.get(str(params.get("direction") or "down"), "5")
            cx = int(params["x"]) if params.get("x") is not None else int(bounds["x"] + bounds["width"] / 2)
            cy = int(params["y"]) if params.get("y") is not None else int(bounds["y"] + bounds["height"] / 2)
            moved_cursor = True
            subprocess.run([xdotool, "mousemove", "--sync", str(cx), str(cy), "click", "--repeat", str(max(1, int(params.get("amount") or 3))), btn], check=True, timeout=5)
            return {"effect": "confirmed", "delivery": "foreground", "route": "synthetic_events", "evidence": f"xdotool:scroll:{btn}"}, None
        return None, fail("action_not_supported", f"Unsupported action: {kind}")
    except Exception as exc:
        return None, fail("accessibility_error", f"X11 synthetic {kind} failed: {exc}")
    finally:
        if moved_cursor and "X" in saved and "Y" in saved:
            time.sleep(0.025)
            subprocess.run([xdotool, "mousemove", saved["X"], saved["Y"]], capture_output=True, check=False)


def handle_action(kind, params):
    desktop, err = get_desktop()
    if err:
        return err
    app, err = find_app(desktop, params.get("app"))
    if err:
        return err
    win, win_index, err = select_window(app, params.get("windowId"), params.get("windowIndex"))
    if err:
        return err
    pid = safe_pid(app)
    win_meta = window_info(win, win_index, pid)
    el_idx = params.get("elementIndex")
    is_right = kind == "click" and str(params.get("button", "left")).lower() == "right"

    if el_idx is not None and kind in ("click", "setValue", "typeText") and not is_right:
        nodes = CACHED_NODES.get(win_meta["id"])
        if not nodes or el_idx >= len(nodes):
            _, nodes = build_snapshot(app, win, win_index, max(DEFAULT_MAX_NODES, el_idx + 1), True)
        if el_idx < 0 or el_idx >= len(nodes):
            return fail("element_not_found", f"Element index {el_idx} not found.")
        target = nodes[el_idx]
        if not has_state(target, Atspi.StateType.ENABLED):
            return fail("element_not_enabled", f"Element {el_idx} is disabled.")
        if kind == "click":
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
                is_pwd = target.get_role() == getattr(Atspi.Role, "PASSWORD_TEXT", object())
                rb = desired if is_pwd else (target.get_text_iface().get_text(0, -1) if target.get_text_iface() else desired)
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
        else:
            text = str(params.get("text") or "")
            editable = target.get_editable_text_iface()
            if editable is None:
                return fail("background_unavailable", f"Element {el_idx} does not support EditableText.")
            ti = target.get_text_iface()
            existing = ti.get_text(0, -1) if ti else ""
            editable.insert_text(len(existing), text, len(text.encode("utf-8")))
            after = ti.get_text(0, -1) if ti else existing + text
            committed = "committed" if after.endswith(text) else "not_committed"
            meta = {"effect": "confirmed" if committed == "committed" else "suspected_noop", "delivery": "background", "route": "accessibility", "committed": committed, "evidence": "atspi:EditableText.insert_text"}
    else:
        meta, err = run_x11_synthetic(kind, params, pid, win_meta.get("bounds") or {"x": 0, "y": 0, "width": 100, "height": 100})
        if err:
            return err

    snap, _ = build_snapshot(app, win, win_index, DEFAULT_MAX_NODES, bool(params.get("noScreenshot")), "png")
    result = {"action": kind, "verified": meta["effect"] == "confirmed", "snapshot": snap, **meta}
    return ok(result)


def dispatch(req):
    op, params = req.get("op"), req.get("params") or {}
    if op == "permissions":
        desktop, err = get_desktop()
        a11y_ok = err is None and desktop is not None
        a11y_hint = (err.get("hint") or err.get("error")) if err else None
        shot_ok = bool(shutil.which("grim")) if is_wayland() else bool(shutil.which("import") or shutil.which("scrot"))
        shot_hint = None if shot_ok else ("Install `grim` for Wayland screenshots." if is_wayland() else "Install `import` or `scrot` for X11 screenshots.")
        return ok([
            {"id": "accessibility", "granted": a11y_ok, "status": "granted" if a11y_ok else "denied", **({"hint": a11y_hint} if a11y_hint else {})},
            {"id": "screenshots", "granted": shot_ok, "status": "granted" if shot_ok else "denied", **({"hint": shot_hint} if shot_hint else {})},
        ])
    if op == "listApps":
        desktop, err = get_desktop()
        if err:
            return err
        apps = []
        for i in range(desktop.get_child_count()):
            app = desktop.get_child_at_index(i)
            name = (app.get_name() or "").strip() if app else ""
            if name and not is_security_agent(name):
                apps.append(app_info(app))
        return ok(apps)
    if op == "launchApp":
        app_name = (params.get("app") or "").strip()
        if is_security_agent(app_name):
            return fail("security_prompt_blocked", f"Refused to launch security prompt: {app_name}")
        exe = shutil.which(app_name)
        if not exe and not os.path.exists(app_name):
            return fail("app_not_found", f"Executable not found: {app_name}")
        proc = subprocess.Popen([exe or app_name], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        time.sleep(0.2)
        return ok({"id": f"{os.path.basename(app_name).lower()}:{proc.pid}", "name": os.path.basename(app_name), "pid": proc.pid, "active": bool(params.get("activate", True))})
    if op == "listWindows":
        desktop, err = get_desktop()
        if err:
            return err
        app, err = find_app(desktop, params.get("app"))
        if err:
            return err
        pid = safe_pid(app)
        wins = [app.get_child_at_index(i) for i in range(app.get_child_count())]
        return ok([window_info(w, idx, pid) for idx, w in enumerate(w for w in wins if w is not None)])
    if op == "getAppState":
        desktop, err = get_desktop()
        if err:
            return err
        app, err = find_app(desktop, params.get("app"))
        if err:
            return err
        win, win_index, err = select_window(app, params.get("windowId"), params.get("windowIndex"))
        if err:
            return err
        snap, _ = build_snapshot(app, win, win_index, params.get("maxElements") or DEFAULT_MAX_NODES, bool(params.get("noScreenshot") or params.get("textOnly")), params.get("screenshotFormat") or "png")
        return ok(snap)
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
