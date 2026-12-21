"""Extended Linux primitives (clipboard, window actions, SoM annotation, multi-display & Wayland screenshot fallbacks)."""

import os
import re
import shutil
import subprocess
import tempfile
import uuid

SOM_INTERACTIVE_ROLES = frozenset({
    "push_button", "toggle_button", "link", "text", "entry", "password_text",
    "check_box", "radio_button", "combo_box", "menu_item", "page_tab",
    "slider", "list_item", "tree_item", "spin_button",
})


def private_shot_path(ext):
    uid = os.getuid() if hasattr(os, "getuid") else "user"
    shot_dir = os.path.join(tempfile.gettempdir(), f"computer-driver-shots-{uid}")
    os.makedirs(shot_dir, mode=0o700, exist_ok=True)
    try:
        os.chmod(shot_dir, 0o700)
    except OSError:
        pass
    return os.path.join(shot_dir, f"computer-driver-{uuid.uuid4().hex}.{ext}")


def secure_file(path):
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def has_wayland_screenshot_tool():
    return bool(shutil.which("grim") or shutil.which("spectacle") or shutil.which("gnome-screenshot"))


def capture_wayland_screenshot(out_path, bounds=None):
    valid_crop = bool(bounds and bounds["x"] >= 0 and bounds["y"] >= 0 and bounds["width"] > 0 and bounds["height"] > 0)
    grim = shutil.which("grim")
    if grim:
        cmd = [grim]
        if valid_crop:
            cmd.extend(["-g", f"{bounds['x']},{bounds['y']} {bounds['width']}x{bounds['height']}"])
        cmd.append(out_path)
        return cmd, valid_crop, None
    spectacle = shutil.which("spectacle")
    if spectacle:
        return [spectacle, "-b", "-n", "-f", "-o", out_path], False, None
    gnome = shutil.which("gnome-screenshot")
    if gnome:
        return [gnome, "-f", out_path], False, None
    return None, False, "Neither grim, spectacle, nor gnome-screenshot is installed for Wayland screenshots"


def annotate_screenshot_file(out_path, boxes, win_bounds):
    if not boxes or not out_path or not os.path.exists(out_path):
        return False, None
    try:
        from PIL import Image, ImageDraw  # type: ignore
    except ImportError:
        return False, "Pillow (PIL) is not installed; saved unannotated screenshot."
    try:
        img = Image.open(out_path)
        draw = ImageDraw.Draw(img)
        img_w, img_h = img.size
        wx = win_bounds["x"] if win_bounds else 0
        wy = win_bounds["y"] if win_bounds else 0
        ww = win_bounds["width"] if (win_bounds and win_bounds.get("width", 0) > 1) else img_w
        wh = win_bounds["height"] if (win_bounds and win_bounds.get("height", 0) > 1) else img_h
        sx, sy = img_w / float(ww), img_h / float(wh)
        for box in boxes[:80]:
            b = box["bounds"]
            x1 = max(0, min(img_w - 1, int(round((b["x"] - wx) * sx))))
            y1 = max(0, min(img_h - 1, int(round((b["y"] - wy) * sy))))
            x2 = max(0, min(img_w - 1, int(round((b["x"] + b["width"] - wx) * sx))))
            y2 = max(0, min(img_h - 1, int(round((b["y"] + b["height"] - wy) * sy))))
            if x2 - x1 < 2 or y2 - y1 < 2:
                continue
            draw.rectangle([x1, y1, x2, y2], outline=(235, 56, 36), width=2)
            label = f"#{box['index']}"
            draw.rectangle([x1, y1, min(img_w - 1, x1 + len(label) * 7 + 6), min(img_h - 1, y1 + 14)], fill=(217, 38, 25))
            draw.text((x1 + 3, y1 + 1), label, fill=(255, 255, 255))
        img.save(out_path)
        secure_file(out_path)
        return True, None
    except Exception as exc:
        return False, f"Failed drawing screenshot annotations: {exc}"


def assert_screen_capture_allowed(rt):
    desktop, _ = rt.get_desktop()
    if desktop is None:
        return None
    pol = assert_no_blocked_foreground(rt, desktop)
    if pol:
        return pol
    for _, app in rt.safe_children(desktop):
        try:
            name = (app.get_name() or "").strip()
        except Exception:
            continue
        if not name:
            continue
        has_visible = any(not rt.has_state(w, rt.Atspi.StateType.ICONIFIED) for _, w in rt.safe_children(app))
        if has_visible:
            pol = rt.check_app_policy(name)
            if pol:
                return pol
    return None


def assert_no_blocked_foreground(rt, desktop):
    if desktop is None:
        return None
    for _, app in rt.safe_children(desktop):
        try:
            name = (app.get_name() or "").strip()
        except Exception:
            continue
        if not any(rt.has_state(win, rt.Atspi.StateType.ACTIVE) for _, win in rt.safe_children(app)):
            continue
        pol = rt.check_app_policy(name)
        if pol:
            return pol
    return None


def find_x11_window_id(xdotool, pid, title):
    wids = []
    clean_title = (title or "").strip()
    if clean_title:
        s1 = subprocess.run([xdotool, "search", "--onlyvisible", "--pid", str(pid), "--name", "--", re.escape(clean_title)], capture_output=True, text=True, timeout=5, check=False)
        if s1.returncode == 0:
            wids = [line.strip() for line in s1.stdout.splitlines() if line.strip()]
    if not wids:
        s2 = subprocess.run([xdotool, "search", "--onlyvisible", "--pid", str(pid)], capture_output=True, text=True, timeout=5, check=False)
        if s2.returncode == 0:
            wids = [line.strip() for line in s2.stdout.splitlines() if line.strip()]
    return wids[0] if wids else None


def read_clipboard(rt, params):
    desktop, _ = rt.get_desktop()
    pol = assert_no_blocked_foreground(rt, desktop)
    if pol:
        return pol
    max_chars = max(1, min(65536, int(params.get("maxChars") or 16384)))
    if rt.is_wayland():
        wl = shutil.which("wl-paste")
        if not wl:
            return rt.fail("helper_unavailable", "wl-paste is required to read clipboard on Wayland.", "Install wl-clipboard (`sudo apt install wl-clipboard`).")
        cmd = [wl, "--no-newline"]
    else:
        xclip, xsel = shutil.which("xclip"), shutil.which("xsel")
        if xclip:
            cmd = [xclip, "-o", "-selection", "clipboard"]
        elif xsel:
            cmd = [xsel, "-ob"]
        else:
            return rt.fail("helper_unavailable", "Neither xclip nor xsel is installed for X11 clipboard access.", "Install xclip or xsel (`sudo apt install xclip`).")
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=5, check=False)
        if proc.returncode != 0:
            err_low = (proc.stderr or "").lower()
            if "nothing is copied" in err_low or "not available" in err_low or "no selection" in err_low or not (proc.stderr or "").strip():
                text = ""
            else:
                return rt.fail("accessibility_error", f"Clipboard read failed: {proc.stderr.strip()}")
        else:
            text = proc.stdout or ""
    except Exception as exc:
        return rt.fail("accessibility_error", f"Clipboard read failed: {exc}")
    truncated = len(text) > max_chars
    return rt.ok({"ok": True, "text": text[:max_chars] if truncated else text, "length": len(text), "truncated": truncated, "empty": len(text) == 0})


def write_clipboard(rt, params):
    text = params.get("text")
    if not isinstance(text, str):
        return rt.fail("invalid_argument", '"text" must be a string.')
    if len(text) > 262144:
        return rt.fail("invalid_argument", "Clipboard text exceeds 262144 characters.")
    if rt.is_wayland():
        wl = shutil.which("wl-copy")
        if not wl:
            return rt.fail("helper_unavailable", "wl-copy is required to write clipboard on Wayland.", "Install wl-clipboard (`sudo apt install wl-clipboard`).")
        cmd = [wl]
    else:
        xclip, xsel = shutil.which("xclip"), shutil.which("xsel")
        if xclip:
            cmd = [xclip, "-i", "-selection", "clipboard"]
        elif xsel:
            cmd = [xsel, "-ib"]
        else:
            return rt.fail("helper_unavailable", "Neither xclip nor xsel is installed for X11 clipboard access.", "Install xclip or xsel (`sudo apt install xclip`).")
    try:
        proc = subprocess.run(cmd, input=text.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
        if proc.returncode != 0:
            return rt.fail("accessibility_error", f"Clipboard write failed (exit {proc.returncode}).")
    except Exception as exc:
        return rt.fail("accessibility_error", f"Clipboard write failed: {exc}")
    return rt.ok({"ok": True, "length": len(text)})


def handle_window_action(rt, desktop, app, win, win_index, pid, win_meta, params):
    if rt.is_wayland():
        return rt.fail("unsupported_capability", "windowAction is not supported on Wayland.", "Wayland compositors restrict external window geometry and lifecycle control.")
    if not os.environ.get("DISPLAY", "").strip():
        return rt.fail("unsupported_capability", "No X11 DISPLAY available for windowAction.")
    sec_err = rt.assert_no_security_foreground(desktop)
    if sec_err:
        return sec_err
    xdotool = shutil.which("xdotool")
    if not xdotool:
        return rt.fail("helper_unavailable", "xdotool is required for X11 windowAction.", "Install xdotool.")
    wid = find_x11_window_id(xdotool, pid, win_meta.get("title") or "")
    if not wid:
        return rt.fail("window_not_found", f"Could not locate visible X11 window for pid {pid}.")
    act = str(params.get("action") or "")
    try:
        if act == "move":
            subprocess.run([xdotool, "windowmove", "--sync", "--", wid, str(int(params["x"])), str(int(params["y"]))], check=True, timeout=5)
        elif act == "resize":
            w, h = int(params["width"]), int(params["height"])
            if w < 50 or h < 50:
                return rt.fail("invalid_argument", "windowAction resize requires width and height >= 50.")
            subprocess.run([xdotool, "windowsize", "--sync", "--", wid, str(w), str(h)], check=True, timeout=5)
        elif act == "minimize":
            subprocess.run([xdotool, "windowminimize", "--sync", "--", wid], check=True, timeout=5)
        elif act in ("maximize", "restore"):
            wmctrl = shutil.which("wmctrl")
            if act == "maximize":
                if not wmctrl:
                    return rt.fail("helper_unavailable", "wmctrl is required for X11 window maximize.", "Install wmctrl (`sudo apt install wmctrl`).")
                subprocess.run([wmctrl, "-i", "-r", wid, "-b", "add,maximized_vert,maximized_horz"], check=True, timeout=5)
            else:
                if wmctrl:
                    subprocess.run([wmctrl, "-i", "-r", wid, "-b", "remove,maximized_vert,maximized_horz"], check=False, timeout=5)
                subprocess.run([xdotool, "windowmap", "--sync", "--", wid], check=False, timeout=5)
        elif act == "close":
            if params.get("allowClose") is not True:
                return rt.fail("permission_denied", 'Closing a window requires explicit "allowClose": true.')
            subprocess.run([xdotool, "windowclose", "--", wid], check=True, timeout=5)
            snap = {"id": f"linux-closed-{pid}", "app": rt.app_info(app), "window": win_meta, "treeText": "", "elementCount": 0}
            return rt.ok({"action": "windowAction", "effect": "confirmed", "delivery": "background", "route": "x11_window", "evidence": "xdotool:close", "verified": True, "snapshot": snap})
        else:
            return rt.fail("invalid_argument", f"Unsupported windowAction: {act}")
    except Exception as exc:
        return rt.fail("accessibility_error", f"X11 windowAction {act} failed: {exc}")
    no_shot = bool(params.get("noScreenshot") or params.get("textOnly") or act == "minimize")
    snap = rt.build_snapshot(app, win, win_index, rt.DEFAULT_MAX_NODES, no_shot, "png")
    return rt.ok({"action": "windowAction", "effect": "confirmed", "delivery": "background", "route": "x11_window", "evidence": f"x11:{act}", "verified": True, "snapshot": snap})


def capture_display(rt, params):
    pol = assert_screen_capture_allowed(rt)
    if pol:
        return pol
    req_idx = int(params.get("displayIndex") or 0)
    if req_idx < 0:
        return rt.fail("invalid_argument", f"Invalid displayIndex: {req_idx}")
    fmt = "jpeg" if params.get("format") == "jpeg" else "png"
    displays = []
    if not rt.is_wayland():
        xrandr = shutil.which("xrandr")
        if xrandr:
            proc = subprocess.run([xrandr, "--query"], capture_output=True, text=True, timeout=5, check=False)
            for line in (proc.stdout or "").splitlines():
                m = re.match(r"^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(\d+)\+(\d+)", line)
                if m:
                    displays.append({
                        "id": m.group(1), "isPrimary": bool(m.group(2)),
                        "width": int(m.group(3)), "height": int(m.group(4)),
                        "x": int(m.group(5)), "y": int(m.group(6)), "scale": 1.0,
                    })
    if displays:
        displays.sort(key=lambda d: 0 if d["isPrimary"] else 1)
        if req_idx >= len(displays):
            return rt.fail("invalid_argument", f"displayIndex {req_idx} out of range (0..<{len(displays)}).")
        sel = displays[req_idx]
        crop = {"x": sel["x"], "y": sel["y"], "width": sel["width"], "height": sel["height"]}
    else:
        if req_idx != 0:
            return rt.fail("invalid_argument", f"displayIndex {req_idx} out of range (only primary display 0 detected).")
        crop = None
    shot = rt.capture_screenshot(crop, fmt)
    if shot.get("error"):
        return rt.fail("screenshot_failed", shot["error"])
    capture_id = f"linux-disp-{uuid.uuid4().hex[:8]}"
    shot["captureId"] = capture_id
    out_displays = [
        {"index": i, "id": d["id"], "width": d["width"], "height": d["height"], "scale": d["scale"], "isPrimary": d["isPrimary"]}
        for i, d in enumerate(displays)
    ] or [{"index": 0, "id": "display-0", "width": shot.get("width", 0), "height": shot.get("height", 0), "scale": 1.0, "isPrimary": True}]
    return rt.ok({"ok": True, "displays": out_displays, "displayIndex": req_idx, "screenshot": shot})
