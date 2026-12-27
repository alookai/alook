"""Extended Linux primitives (clipboard, window actions, SoM annotation, multi-display & Wayland screenshot fallbacks)."""

import math
import os
import re
import shutil
import stat
import subprocess
import threading
import time
import unicodedata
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


def is_point_inside_bounds(x, y, bounds):
    if not bounds or bounds.get("width", 0) <= 0 or bounds.get("height", 0) <= 0:
        return False
    bx, by, bw, bh = bounds["x"], bounds["y"], bounds["width"], bounds["height"]
    return bx <= x < bx + bw and by <= y < by + bh


def rects_intersect(a, b):
    if not a or not b:
        return False
    if a.get("width", 0) <= 0 or a.get("height", 0) <= 0 or b.get("width", 0) <= 0 or b.get("height", 0) <= 0:
        return False
    return (
        a["x"] < b["x"] + b["width"]
        and a["x"] + a["width"] > b["x"]
        and a["y"] < b["y"] + b["height"]
        and a["y"] + a["height"] > b["y"]
    )


def has_wayland_screenshot_tool():
    return bool(shutil.which("grim"))


def clamp_crop_bounds(bounds):
    if not bounds:
        return None
    x, y = int(bounds.get("x", 0)), int(bounds.get("y", 0))
    w, h = int(bounds.get("width", 0)), int(bounds.get("height", 0))
    if w <= 0 or h <= 0:
        return None
    cx, cy = max(0, x), max(0, y)
    cw, ch = (x + w) - cx, (y + h) - cy
    return {"x": cx, "y": cy, "width": cw, "height": ch} if (cw > 0 and ch > 0) else None


def wayland_screenshot_candidates(out_path, bounds=None, fmt="png", require_crop=False):
    crop = clamp_crop_bounds(bounds)
    valid_crop = bool(crop)
    candidates = []
    grim = shutil.which("grim")
    if grim and (valid_crop or not require_crop):
        cmd = [grim]
        if fmt == "jpeg":
            cmd.extend(["-t", "jpeg"])
        if valid_crop:
            cmd.extend(["-g", f"{crop['x']},{crop['y']} {crop['width']}x{crop['height']}"])
        cmd.append(out_path)
        candidates.append((cmd, valid_crop, fmt))
    if not require_crop:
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


def assert_active_app_policy(rt, desktop):
    if desktop is None:
        return None
    for _, app in rt.safe_children(desktop):
        try:
            name = (app.get_name() or "").strip()
        except Exception:
            continue
        if not name:
            continue
        if any(rt.has_state(w, rt.Atspi.StateType.ACTIVE) for _, w in rt.safe_children(app)):
            pol = rt.check_app_policy(name)
            if pol:
                return pol
    return None


def _is_atspi_win_showing(rt, win):
    if rt.has_state(win, rt.Atspi.StateType.ICONIFIED):
        return False
    showing = getattr(getattr(rt.Atspi, "StateType", None), "SHOWING", None)
    if showing is not None and not rt.has_state(win, showing):
        return False
    return True


def _iter_visible_blocked_windows(rt, desktop):
    for _, app in rt.safe_children(desktop):
        try:
            name = (app.get_name() or "").strip()
        except Exception:
            continue
        if not name:
            continue
        pol = rt.check_app_policy(name)
        if not pol:
            continue
        app_pid = rt.safe_pid(app)
        for _, win in rt.safe_children(app):
            if not _is_atspi_win_showing(rt, win):
                continue
            yield pol, app_pid, win, rt.node_bounds(win)


def _query_x11_current_desktop(rt, xprop):
    res = rt.subprocess.run([xprop, "-root", "_NET_CURRENT_DESKTOP"], capture_output=True, text=True, timeout=5, check=False)
    if res.returncode != 0:
        return None
    m = re.search(r"_NET_CURRENT_DESKTOP\([^)]*\)\s*=\s*(-?\d+)", res.stdout or "")
    return int(m.group(1)) if m else None


def _x11_prop_on_current_desktop(prop_text, current_desktop):
    if current_desktop is None:
        return True
    m = re.search(r"_NET_WM_DESKTOP\([^)]*\)\s*=\s*(-?\d+|0x[0-9a-fA-F]+)", prop_text)
    if not m:
        return True
    return int(m.group(1), 0) in (current_desktop, 0xFFFFFFFF, -1)


def _resolve_unambiguous_x11_wid(rt, target_pid, target_title):
    clean_title = (target_title or "").strip()
    if not clean_title or not target_pid:
        return None
    xdotool = rt.shutil.which("xdotool")
    if not xdotool:
        return None
    res = rt.subprocess.run(
        [xdotool, "search", "--onlyvisible", "--pid", str(target_pid), "--name", "--", f"^{re.escape(clean_title)}$"],
        capture_output=True, text=True, timeout=5, check=False,
    )
    if res.returncode != 0:
        return None
    wids = [line.strip() for line in (res.stdout or "").splitlines() if line.strip()]
    return wids[0] if len(wids) == 1 else None


def _is_x11_pid_strictly_behind(rt, target_pid, blocked_pid, target_wid=None, target_title=None):
    if not target_pid or not blocked_pid or rt.is_wayland():
        return False
    xprop = rt.shutil.which("xprop")
    if not xprop:
        return False
    stack = rt.subprocess.run([xprop, "-root", "_NET_CLIENT_LIST_STACKING"], capture_output=True, text=True, timeout=5, check=False)
    if stack.returncode != 0:
        return False
    wids = re.findall(r"0x[0-9a-fA-F]+", stack.stdout or "")
    if not wids:
        return False
    resolved_wid = target_wid if target_wid is not None else _resolve_unambiguous_x11_wid(rt, target_pid, target_title)
    target_wid_int = None
    if resolved_wid is not None:
        try:
            target_wid_int = int(str(resolved_wid).strip(), 0)
        except ValueError:
            return False
    cur_desk = _query_x11_current_desktop(rt, xprop)
    target_rank, blocked_rank = None, None
    for rank, wid_hex in enumerate(wids):
        props = rt.subprocess.run(
            [xprop, "-id", wid_hex, "_NET_WM_STATE", "_NET_WM_DESKTOP", "_NET_WM_PID"],
            capture_output=True, text=True, timeout=5, check=False,
        )
        prop_text = props.stdout or "" if props.returncode == 0 else ""
        if "_NET_WM_STATE_HIDDEN" in prop_text or not _x11_prop_on_current_desktop(prop_text, cur_desk):
            continue
        pid_m = re.search(r"_NET_WM_PID\([^)]*\)\s*=\s*(\d+)", prop_text)
        if not pid_m:
            continue
        wpid = int(pid_m.group(1))
        if wpid == target_pid:
            if target_wid_int is not None:
                if int(wid_hex, 16) == target_wid_int:
                    target_rank = rank
            elif target_rank is None:
                target_rank = rank
        elif wpid == blocked_pid:
            blocked_rank = rank
    return target_rank is not None and blocked_rank is not None and blocked_rank < target_rank


def assert_no_blocked_window_overlaps_rect(rt, desktop, crop_rect=None, target_pid=None, target_wid=None, target_title=None):
    if desktop is None:
        desktop, _ = rt.get_desktop()
    if desktop is None:
        return rt.fail("accessibility_error", "AT-SPI desktop unavailable; refusing capture without blocked-app verification.")
    sec_err = rt.assert_no_security_foreground(desktop)
    if sec_err:
        return sec_err
    for pol, blocked_pid, win, wb in _iter_visible_blocked_windows(rt, desktop):
        if crop_rect is None:
            if wb is not None or rt.has_state(win, rt.Atspi.StateType.ACTIVE):
                return pol
            continue
        if wb is None or not rects_intersect(crop_rect, wb):
            continue
        if _is_x11_pid_strictly_behind(rt, target_pid, blocked_pid, target_wid=target_wid, target_title=target_title):
            continue
        return pol
    return None


def _read_proc_comm(pid):
    if not pid or pid <= 0:
        return ""
    try:
        with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="ignore") as f:
            return f.read().strip()
    except OSError:
        return ""


def _read_proc_exe(pid):
    if not pid or pid <= 0:
        return ""
    try:
        return os.path.realpath(f"/proc/{pid}/exe")
    except OSError:
        return ""


def _atspi_app_name_for_pid(rt, desktop, pid):
    if desktop is None or not pid:
        return ""
    for _, app in rt.safe_children(desktop):
        if rt.safe_pid(app) == pid:
            try:
                return (app.get_name() or "").strip()
            except Exception:
                return ""
    return ""


def _parse_shell_kv(stdout):
    out = {}
    for line in (stdout or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def _extract_wm_classes(prop_text):
    out = []
    for line in (prop_text or "").splitlines():
        if line.startswith("WM_CLASS"):
            out.extend(re.findall(r'"([^"]+)"', line))
    return out


def _check_identity_policy(rt, desktop, win_pid, wm_classes=()):
    exe_path = _read_proc_exe(win_pid)
    candidates = (
        *wm_classes,
        _read_proc_comm(win_pid),
        exe_path,
        os.path.basename(exe_path) if exe_path else "",
        _atspi_app_name_for_pid(rt, desktop, win_pid),
    )
    for cand in candidates:
        if cand:
            pol = rt.check_app_policy(cand)
            if pol:
                return pol
    return None


def _check_window_owner(rt, desktop, xdotool, wid_str, target_pid, cx, cy, label):
    if not wid_str or wid_str == "0":
        return rt.fail("window_not_focused", f"{label} ({cx}, {cy}) did not resolve to any X11 window.")
    pid_res = rt.subprocess.run([xdotool, "getwindowpid", wid_str], capture_output=True, text=True, timeout=5, check=False)
    pid_lines = (pid_res.stdout or "").strip().splitlines() if pid_res.returncode == 0 else []
    win_pid = int(pid_lines[0]) if (pid_lines and pid_lines[0].isdigit()) else None
    wm_classes = []
    xprop = rt.shutil.which("xprop")
    if xprop:
        cls_res = rt.subprocess.run([xprop, "-id", wid_str, "WM_CLASS"], capture_output=True, text=True, timeout=5, check=False)
        if cls_res.returncode == 0:
            wm_classes = _extract_wm_classes(cls_res.stdout)
    if not wm_classes:
        cls_res = rt.subprocess.run([xdotool, "getwindowclassname", wid_str], capture_output=True, text=True, timeout=5, check=False)
        if cls_res.returncode == 0 and (cls_res.stdout or "").strip():
            wm_classes = [cls_res.stdout.strip().splitlines()[0].strip()]
    pol = _check_identity_policy(rt, desktop, win_pid, wm_classes)
    if pol:
        return pol
    if win_pid is None or win_pid != target_pid:
        owner_label = (wm_classes[0] if wm_classes else "") or _read_proc_comm(win_pid) or str(win_pid or "unknown")
        return rt.fail(
            "window_not_focused",
            f'{label} ({cx}, {cy}) is occluded by foreign window "{owner_label}".',
            "Bring the target window to the front and ensure no other window covers the target point.",
        )
    return None


def _oob_error(rt, bounds, cx, cy, label):
    return rt.fail(
        "invalid_argument",
        f"{label} ({cx}, {cy}) is outside target window bounds ({bounds['x']},{bounds['y']} {bounds['width']}x{bounds['height']}).",
        "Re-observe the window and choose coordinates strictly inside the target window.",
    )


def _has_same_pid_atspi_window_at(rt, desktop, target_pid, cx, cy):
    if desktop is None or not target_pid:
        return False
    for _, app in rt.safe_children(desktop):
        if rt.safe_pid(app) != target_pid:
            continue
        for _, win in rt.safe_children(app):
            if not _is_atspi_win_showing(rt, win):
                continue
            wb = rt.node_bounds(win)
            if wb is not None and is_point_inside_bounds(cx, cy, wb):
                return True
    return False


def assert_x11_point_not_occluded_by_blocked_atspi(rt, desktop, cx, cy, target_pid=None):
    if desktop is None:
        return None
    for pol, blocked_pid, _, wb in _iter_visible_blocked_windows(rt, desktop):
        if wb is not None and is_point_inside_bounds(cx, cy, wb):
            if _is_x11_pid_strictly_behind(rt, target_pid, blocked_pid):
                continue
            return pol
    return None


def _hit_test_via_xprop_stacking(rt, desktop, xdotool, xprop, target_pid, cx, cy, label):
    stack = rt.subprocess.run([xprop, "-root", "_NET_CLIENT_LIST_STACKING"], capture_output=True, text=True, timeout=5, check=False)
    if stack.returncode != 0:
        return None, "unavailable"
    wids = re.findall(r"0x[0-9a-fA-F]+", stack.stdout or "")
    if not wids:
        return None, "unavailable"
    cur_desk = _query_x11_current_desktop(rt, xprop)
    for wid_hex in reversed(wids):
        props = rt.subprocess.run(
            [xprop, "-id", wid_hex, "_NET_WM_STATE", "_NET_WM_DESKTOP", "_NET_WM_PID", "WM_CLASS"],
            capture_output=True, text=True, timeout=5, check=False,
        )
        prop_text = props.stdout or "" if props.returncode == 0 else ""
        if "_NET_WM_STATE_HIDDEN" in prop_text or not _x11_prop_on_current_desktop(prop_text, cur_desk):
            continue
        wid_dec = str(int(wid_hex, 16))
        geom_res = rt.subprocess.run([xdotool, "getwindowgeometry", "--shell", wid_dec], capture_output=True, text=True, timeout=5, check=False)
        if geom_res.returncode != 0:
            continue
        kv = _parse_shell_kv(geom_res.stdout)
        try:
            rect = {"x": int(kv["X"]), "y": int(kv["Y"]), "width": int(kv["WIDTH"]), "height": int(kv["HEIGHT"])}
        except (KeyError, ValueError):
            continue
        if not is_point_inside_bounds(cx, cy, rect):
            continue
        pid_m = re.search(r"_NET_WM_PID\([^)]*\)\s*=\s*(\d+)", prop_text)
        win_pid = int(pid_m.group(1)) if pid_m else None
        if win_pid is None:
            pr = rt.subprocess.run([xdotool, "getwindowpid", wid_dec], capture_output=True, text=True, timeout=5, check=False)
            if pr.returncode == 0 and (pr.stdout or "").strip().isdigit():
                win_pid = int(pr.stdout.strip())
        wm_classes = _extract_wm_classes(prop_text)
        pol = _check_identity_policy(rt, desktop, win_pid, wm_classes)
        if pol:
            return pol, "occluded"
        if win_pid == target_pid:
            return None, "matched_target"
        owner_label = (wm_classes[0] if wm_classes else "") or _read_proc_comm(win_pid) or str(win_pid or "unknown")
        return rt.fail(
            "window_not_focused",
            f'{label} ({cx}, {cy}) is occluded by foreign window "{owner_label}".',
            "Bring the target window to the front and ensure no other window covers the target point.",
        ), "occluded"
    return rt.fail("window_not_focused", f"Target window is not on-screen at {label.lower()} ({cx}, {cy})."), "not_found"


def assert_x11_pointer_target_allowed(rt, desktop, xdotool, target_pid, win_meta, cx, cy, label="Coordinate", probe_cursor=True):
    sec_err = rt.assert_no_security_foreground(desktop)
    if sec_err:
        return sec_err, False
    bounds = win_meta.get("bounds")
    if not bounds or bounds.get("width", 0) <= 0 or bounds.get("height", 0) <= 0:
        return rt.fail("window_not_focused", "Target window has no valid on-screen bounds for synthetic pointer input."), False
    atspi_err = assert_x11_point_not_occluded_by_blocked_atspi(rt, desktop, cx, cy, target_pid=target_pid)
    if atspi_err:
        return atspi_err, False
    inside_bounds = is_point_inside_bounds(cx, cy, bounds)
    xprop = rt.shutil.which("xprop")
    stack_status = "unavailable"
    if xprop:
        err, stack_status = _hit_test_via_xprop_stacking(rt, desktop, xdotool, xprop, target_pid, cx, cy, label)
        if stack_status == "occluded":
            if err and err.get("code") in ("app_blocked", "security_prompt_blocked"):
                return err, False
            if inside_bounds:
                return err, False
            if not _has_same_pid_atspi_window_at(rt, desktop, target_pid, cx, cy):
                return _oob_error(rt, bounds, cx, cy, label), False
        elif stack_status == "not_found":
            if not inside_bounds and not _has_same_pid_atspi_window_at(rt, desktop, target_pid, cx, cy):
                return _oob_error(rt, bounds, cx, cy, label), False
            if inside_bounds and not probe_cursor:
                return err, False
    elif not inside_bounds and not _has_same_pid_atspi_window_at(rt, desktop, target_pid, cx, cy):
        return _oob_error(rt, bounds, cx, cy, label), False
    if not probe_cursor:
        if stack_status == "matched_target":
            return None, False
        aw = rt.subprocess.run([xdotool, "getactivewindow"], capture_output=True, text=True, timeout=5, check=False)
        aw_id = (aw.stdout or "").strip().splitlines()[0].strip() if (aw.returncode == 0 and (aw.stdout or "").strip()) else ""
        return _check_window_owner(rt, desktop, xdotool, aw_id, target_pid, cx, cy, label), False
    rt.subprocess.run([xdotool, "mousemove", "--sync", "--", str(cx), str(cy)], capture_output=True, text=True, check=True, timeout=5)
    loc = rt.subprocess.run([xdotool, "getmouselocation", "--shell"], capture_output=True, text=True, timeout=5, check=False)
    kv = _parse_shell_kv(loc.stdout if loc.returncode == 0 else "")
    return _check_window_owner(rt, desktop, xdotool, kv.get("WINDOW", ""), target_pid, cx, cy, label), True


def assert_x11_coords_in_target_or_popup(rt, desktop, xdotool, target_pid, win_meta, coords):
    bounds = win_meta.get("bounds")
    if not bounds or bounds.get("width", 0) <= 0 or bounds.get("height", 0) <= 0:
        return rt.fail("window_not_focused", "Target window has no valid on-screen bounds for synthetic pointer input.")
    xprop = rt.shutil.which("xprop")
    for cx, cy, lbl in coords:
        if is_point_inside_bounds(cx, cy, bounds) or _has_same_pid_atspi_window_at(rt, desktop, target_pid, cx, cy):
            continue
        if xprop:
            err, status = _hit_test_via_xprop_stacking(rt, desktop, xdotool, xprop, target_pid, cx, cy, lbl)
            if status == "matched_target":
                continue
            if err and err.get("code") in ("app_blocked", "security_prompt_blocked"):
                return err
        return _oob_error(rt, bounds, cx, cy, lbl)
    return None


def parse_x11_pointer_coords(rt, kind, params, win_meta, require_bounds=True):
    coords = []
    if kind in ("click", "scroll"):
        if params.get("x") is not None and params.get("y") is not None:
            coords.append((int(params["x"]), int(params["y"]), f"{kind} coordinate"))
        elif require_bounds:
            bounds = win_meta.get("bounds")
            if not bounds or bounds.get("width", 0) <= 0 or bounds.get("height", 0) <= 0:
                return None, rt.fail("window_not_focused", "Target window has no valid on-screen bounds for synthetic pointer input.")
            coords.append((int(bounds["x"] + bounds["width"] / 2), int(bounds["y"] + bounds["height"] / 2), f"{kind} coordinate"))
    elif kind == "hover":
        hx, ex = require_int(params, "x")
        hy, ey = require_int(params, "y")
        if ex or ey:
            return None, rt.fail("invalid_argument", ex or ey)
        coords.append((hx, hy, "Hover coordinate"))
    elif kind == "drag":
        fx, e1 = require_int(params, "fromX")
        fy, e2 = require_int(params, "fromY")
        tx, e3 = require_int(params, "toX")
        ty, e4 = require_int(params, "toY")
        if e1 or e2 or e3 or e4:
            return None, rt.fail("invalid_argument", e1 or e2 or e3 or e4)
        coords.extend([(fx, fy, "Drag start coordinate"), (tx, ty, "Drag end coordinate")])
    return coords, None


def refresh_x11_win_meta(rt, desktop, xdotool, pid, wid, win_meta):
    refreshed = dict(win_meta)
    if desktop is not None:
        for _, app in rt.safe_children(desktop):
            if rt.safe_pid(app) != pid:
                continue
            w, widx, err = rt.select_window(app, window_id=win_meta.get("id"), window_index=win_meta.get("index"))
            if not err and w is not None:
                refreshed = rt.window_info(w, widx, pid)
                break
    if not refreshed.get("bounds") and wid:
        geom = rt.subprocess.run([xdotool, "getwindowgeometry", "--shell", str(wid)], capture_output=True, text=True, timeout=5, check=False)
        if geom.returncode == 0:
            kv = _parse_shell_kv(geom.stdout)
            try:
                bw, bh = int(kv["WIDTH"]), int(kv["HEIGHT"])
                if bw > 0 and bh > 0:
                    refreshed["bounds"] = {"x": int(kv["X"]), "y": int(kv["Y"]), "width": bw, "height": bh}
            except (KeyError, ValueError):
                pass
    return refreshed


def launch_app_safely(rt, params):
    raw = params.get("app")
    if not isinstance(raw, str):
        return rt.fail("invalid_argument", '"app" must be a string.')
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in raw):
        return rt.fail("invalid_argument", "Application target must not contain control or format characters.")
    app_name = raw.strip()
    if not app_name:
        return rt.fail("invalid_argument", '"app" is required.')
    if ".." in app_name or "\\" in app_name or ("/" in app_name and not os.path.isabs(app_name)):
        return rt.fail("invalid_argument", f"Application target must not contain relative or traversal paths: {app_name}")
    pol = rt.check_app_policy(app_name)
    if pol:
        return pol
    candidate = app_name if os.path.isabs(app_name) else rt.shutil.which(app_name)
    if not candidate or not os.path.exists(candidate):
        return rt.fail("app_not_found", f"Executable not found: {app_name}")
    canonical = os.path.realpath(candidate)
    try:
        st = os.stat(canonical)
    except OSError:
        return rt.fail("app_not_found", f"Executable not found: {app_name}")
    if not stat.S_ISREG(st.st_mode) or not os.access(canonical, os.X_OK):
        return rt.fail("permission_denied", f"Resolved target is not an executable regular file: {canonical}")
    for ident in (app_name, candidate, os.path.basename(candidate), canonical, os.path.basename(canonical)):
        if ident:
            pol = rt.check_app_policy(ident)
            if pol:
                return pol
    proc = rt.subprocess.Popen(
        [canonical],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    threading.Thread(target=proc.wait, daemon=True).start()
    rt.time.sleep(0.2)
    comm = _read_proc_comm(proc.pid)
    exe_path = _read_proc_exe(proc.pid)
    for ident in (comm, exe_path, os.path.basename(exe_path) if exe_path else ""):
        if ident:
            pol = rt.check_app_policy(ident)
            if pol:
                try:
                    proc.kill()
                except OSError:
                    pass
                return pol
    resolved_name = comm or (os.path.basename(exe_path) if exe_path else "") or os.path.basename(canonical)
    return rt.ok({
        "id": f"{resolved_name.lower()}:{proc.pid}",
        "name": resolved_name,
        "pid": proc.pid,
        "active": bool(params.get("activate", True)),
    })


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
    snap = rt.build_snapshot(app, win, win_index, rt.DEFAULT_MAX_NODES, no_shot, "png", desktop=desktop, fail_on_shot_policy=False)
    return rt.ok({"action": "windowAction", "effect": "confirmed", "delivery": "background", "route": "x11_window", "evidence": f"x11:{act}", "verified": True, "snapshot": snap})


def capture_display(rt, params):
    desktop, _ = rt.get_desktop()
    if desktop is not None:
        sec_err = rt.assert_no_security_foreground(desktop)
        if sec_err:
            return sec_err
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
    shot = rt.capture_screenshot(crop, fmt, max_edge=max_edge, scale=scale, require_crop=False)
    if shot.get("code") in ("app_blocked", "security_prompt_blocked"):
        return rt.fail(shot["code"], shot["error"], shot.get("hint"))
    if shot.get("error"):
        return rt.fail("screenshot_failed", shot["error"])
    shot["captureId"] = f"linux-disp-{uuid.uuid4().hex[:8]}"
    fallback_scale = float(shot.get("scale") or 1.0) or 1.0
    out_displays = [
        {
            "index": i,
            "id": d["id"],
            "x": d["x"],
            "y": d["y"],
            "width": d["width"],
            "height": d["height"],
            "scale": d["scale"],
            "isPrimary": d["isPrimary"],
        }
        for i, d in enumerate(displays)
    ] or [{
        "index": 0, "id": "display-0", "x": 0, "y": 0,
        "width": int(round(shot.get("width", 0) / fallback_scale)),
        "height": int(round(shot.get("height", 0) / fallback_scale)),
        "scale": fallback_scale, "isPrimary": True,
    }]
    return rt.ok({"ok": True, "displays": out_displays, "displayIndex": req_idx, "screenshot": shot})
