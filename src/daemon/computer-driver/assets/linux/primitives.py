"""Extended Linux primitives (clipboard, window actions, SoM annotation, multi-display & Wayland screenshot fallbacks)."""

import math
import os
import re
import shutil
import subprocess
import time
import uuid

SOM_INTERACTIVE_ROLES = frozenset({
    "push_button", "toggle_button", "link", "text", "entry", "password_text",
    "check_box", "radio_button", "combo_box", "menu_item", "page_tab",
    "slider", "list_item", "tree_item", "spin_button",
})

CONCEALED_CLIPBOARD_MIMES = frozenset({
    "x-kde-passwordmanagerhint",
    "application/x-password",
    "org.nspasteboard.concealedtype",
})

MAX_CLIPBOARD_WRITE_CHARS = 196_608


def secure_file(path):
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def require_int(params, key):
    val = params.get(key)
    if val is None or isinstance(val, bool) or not isinstance(val, (int, float)):
        return None, f'"{key}" must be a finite number.'
    if math.isnan(val) or math.isinf(val):
        return None, f'"{key}" must be a finite number.'
    return int(round(val)), None


def has_wayland_screenshot_tool():
    return bool(shutil.which("grim") or shutil.which("spectacle") or shutil.which("gnome-screenshot"))


def wayland_screenshot_candidates(out_path, bounds=None, fmt="png"):
    valid_crop = bool(bounds and bounds["x"] >= 0 and bounds["y"] >= 0 and bounds["width"] > 0 and bounds["height"] > 0)
    candidates = []
    grim = shutil.which("grim")
    if grim:
        cmd = [grim]
        if fmt == "jpeg":
            cmd.extend(["-t", "jpeg"])
        if valid_crop:
            cmd.extend(["-g", f"{bounds['x']},{bounds['y']} {bounds['width']}x{bounds['height']}"])
        cmd.append(out_path)
        candidates.append((cmd, valid_crop, fmt))
    spectacle = shutil.which("spectacle")
    if spectacle:
        candidates.append(([spectacle, "-b", "-n", "-f", "-o", out_path], False, fmt))
    gnome = shutil.which("gnome-screenshot")
    if gnome:
        candidates.append(([gnome, "-f", out_path], False, "png"))
    return candidates


def postprocess_screenshot(out_path, fmt, max_edge=None, scale=None, boxes=None, win_bounds=None):
    """Returns (width, height, eff_scale, annotated, note)."""
    if not out_path or not os.path.exists(out_path):
        return None, None, None, False, None
    wants_annotate = boxes is not None
    wants_resize = max_edge is not None or scale is not None
    try:
        from PIL import Image, ImageDraw  # type: ignore
    except ImportError:
        note = "Pillow (PIL) is not installed; saved unannotated screenshot." if wants_annotate else None
        return None, None, None, False, note
    try:
        with Image.open(out_path) as opened:
            img = opened.copy()
        orig_w, orig_h = img.size
        eff_scale = 1.0
        if wants_resize and orig_w > 0 and orig_h > 0:
            req_scale = max(0.25, min(2.0, float(scale))) if scale is not None else 1.0
            raw_w, raw_h = orig_w * req_scale, orig_h * req_scale
            cap_ratio = min(1.0, float(max_edge) / max(raw_w, raw_h)) if max_edge and max(raw_w, raw_h) > max_edge else 1.0
            tw, th = max(1, int(round(raw_w * cap_ratio))), max(1, int(round(raw_h * cap_ratio)))
            if tw != orig_w or th != orig_h:
                img = img.resize((tw, th))
                eff_scale = round(tw / float(orig_w), 3)
        img_w, img_h = img.size
        annotated = False
        if boxes:
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGB")
            draw = ImageDraw.Draw(img)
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
            annotated = True
        if annotated or wants_resize:
            save_img = img.convert("RGB") if fmt == "jpeg" and img.mode != "RGB" else img
            save_img.save(out_path, format="JPEG" if fmt == "jpeg" else "PNG")
            secure_file(out_path)
        return img_w, img_h, eff_scale, annotated, None
    except Exception as exc:
        return None, None, None, False, f"Failed processing screenshot image: {exc}"


def annotate_screenshot_file(out_path, boxes, win_bounds):
    if not boxes or not out_path or not os.path.exists(out_path):
        return False, None
    fmt = "jpeg" if out_path.lower().endswith((".jpg", ".jpeg")) else "png"
    _, _, _, annotated, note = postprocess_screenshot(out_path, fmt, boxes=boxes, win_bounds=win_bounds)
    return annotated, note


def assert_active_app_policy(rt, desktop, block_all_visible=False):
    if desktop is None:
        return None
    for _, app in rt.safe_children(desktop):
        try:
            name = (app.get_name() or "").strip()
        except Exception:
            continue
        if not name:
            continue
        wins = list(rt.safe_children(app))
        active = any(rt.has_state(w, rt.Atspi.StateType.ACTIVE) for _, w in wins)
        visible = block_all_visible and any(not rt.has_state(w, rt.Atspi.StateType.ICONIFIED) for _, w in wins)
        if active or visible:
            pol = rt.check_app_policy(name)
            if pol:
                return pol
    return None


def assert_screen_capture_allowed(rt):
    desktop, _ = rt.get_desktop()
    if desktop is None:
        return rt.fail("accessibility_error", "AT-SPI desktop unavailable; refusing full-screen capture without blocked-app verification.")
    return assert_active_app_policy(rt, desktop, block_all_visible=True)


def find_x11_window_id(xdotool, pid, title, include_hidden=False):
    clean_title = (title or "").strip()
    queries = []
    if clean_title:
        queries.append([xdotool, "search", "--onlyvisible", "--pid", str(pid), "--name", "--", re.escape(clean_title)])
    queries.append([xdotool, "search", "--onlyvisible", "--pid", str(pid)])
    if include_hidden:
        if clean_title:
            queries.append([xdotool, "search", "--pid", str(pid), "--name", "--", re.escape(clean_title)])
        queries.append([xdotool, "search", "--pid", str(pid)])
    for cmd in queries:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=5, check=False)
        if res.returncode == 0:
            wids = [line.strip() for line in res.stdout.splitlines() if line.strip()]
            if wids:
                return wids[0]
    return None


def _has_concealed_mime(mime_cmd):
    try:
        proc = subprocess.run(mime_cmd, capture_output=True, text=True, timeout=3, check=False)
        if proc.returncode != 0:
            return False
        for line in (proc.stdout or "").splitlines():
            if line.strip().lower() in CONCEALED_CLIPBOARD_MIMES:
                return True
    except Exception:
        pass
    return False


def read_clipboard(rt, params):
    desktop, _ = rt.get_desktop()
    pol = assert_active_app_policy(rt, desktop)
    if pol:
        return pol
    max_chars = max(1, min(65536, int(params.get("maxChars") or 16384)))
    if rt.is_wayland():
        wl = shutil.which("wl-paste")
        if not wl:
            return rt.fail("helper_unavailable", "wl-paste is required to read clipboard on Wayland.", "Install wl-clipboard (`sudo apt install wl-clipboard`).")
        if _has_concealed_mime([wl, "--list-types"]):
            return rt.fail("app_blocked", "Clipboard contains concealed or password-manager MIME type.", "Password managers and concealed clipboard entries are blocked to protect secrets.")
        cmd = [wl, "--no-newline"]
    else:
        xclip, xsel = shutil.which("xclip"), shutil.which("xsel")
        if xclip:
            if _has_concealed_mime([xclip, "-o", "-selection", "clipboard", "-t", "TARGETS"]):
                return rt.fail("app_blocked", "Clipboard contains concealed or password-manager MIME type.", "Password managers and concealed clipboard entries are blocked to protect secrets.")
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
    if "\0" in text:
        return rt.fail("invalid_argument", "Clipboard text must not contain NUL bytes.")
    if len(text) > MAX_CLIPBOARD_WRITE_CHARS:
        return rt.fail("invalid_argument", f"Clipboard text exceeds {MAX_CLIPBOARD_WRITE_CHARS} characters.")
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
    act = str(params.get("action") or "")
    wid = find_x11_window_id(xdotool, pid, win_meta.get("title") or "", include_hidden=(act == "restore"))
    if not wid:
        return rt.fail("window_not_found", f"Could not locate X11 window for pid {pid}.")
    try:
        if act == "move":
            mx, err_x = require_int(params, "x")
            my, err_y = require_int(params, "y")
            if err_x or err_y:
                return rt.fail("invalid_argument", err_x or err_y)
            subprocess.run([xdotool, "windowmove", "--", wid, str(mx), str(my)], capture_output=True, text=True, check=True, timeout=5)
            time.sleep(0.04)
        elif act == "resize":
            w, err_w = require_int(params, "width")
            h, err_h = require_int(params, "height")
            if err_w or err_h or w < 50 or h < 50:
                return rt.fail("invalid_argument", err_w or err_h or "windowAction resize requires width and height >= 50.")
            subprocess.run([xdotool, "windowsize", "--", wid, str(w), str(h)], capture_output=True, text=True, check=True, timeout=5)
            time.sleep(0.04)
        elif act == "minimize":
            subprocess.run([xdotool, "windowminimize", "--", wid], capture_output=True, text=True, check=True, timeout=5)
            time.sleep(0.04)
        elif act in ("maximize", "restore"):
            wmctrl = shutil.which("wmctrl")
            if act == "maximize":
                if not wmctrl:
                    return rt.fail("helper_unavailable", "wmctrl is required for X11 window maximize.", "Install wmctrl (`sudo apt install wmctrl`).")
                subprocess.run([wmctrl, "-i", "-r", wid, "-b", "add,maximized_vert,maximized_horz"], capture_output=True, text=True, check=True, timeout=5)
            else:
                if wmctrl:
                    subprocess.run([wmctrl, "-i", "-r", wid, "-b", "remove,maximized_vert,maximized_horz"], capture_output=True, text=True, check=False, timeout=5)
                subprocess.run([xdotool, "windowmap", "--", wid], capture_output=True, text=True, check=False, timeout=5)
            time.sleep(0.04)
        elif act == "close":
            if params.get("allowClose") is not True:
                return rt.fail("permission_denied", 'Closing a window requires explicit "allowClose": true.')
            subprocess.run([xdotool, "windowclose", "--", wid], capture_output=True, text=True, check=True, timeout=5)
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
    max_edge = params.get("maxEdge")
    scale = params.get("scale")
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
    shot = rt.capture_screenshot(crop, fmt, max_edge=max_edge, scale=scale)
    if shot.get("error"):
        return rt.fail("screenshot_failed", shot["error"])
    shot["captureId"] = f"linux-disp-{uuid.uuid4().hex[:8]}"
    out_displays = [
        {"index": i, "id": d["id"], "width": d["width"], "height": d["height"], "scale": d["scale"], "isPrimary": d["isPrimary"]}
        for i, d in enumerate(displays)
    ] or [{"index": 0, "id": "display-0", "width": shot.get("width", 0), "height": shot.get("height", 0), "scale": shot.get("scale", 1.0), "isPrimary": True}]
    return rt.ok({"ok": True, "displays": out_displays, "displayIndex": req_idx, "screenshot": shot})
