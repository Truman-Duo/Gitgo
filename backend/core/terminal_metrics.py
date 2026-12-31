"""Measure classic Windows console glyphs without changing its active buffer/font."""
import os
import sys
import threading
import unicodedata

_lock = threading.Lock()
_cache = {}
_DASHBOARD_MARKERS = "▸▾▼❯›"


def _missing_marker_glyphs(C, W, font):
    """Report missing glyphs only when GDI resolves the actual console font."""
    gdi = C.WinDLL("gdi32", use_last_error=True)
    gdi.CreateCompatibleDC.argtypes, gdi.CreateCompatibleDC.restype = [W.HDC], W.HDC
    gdi.CreateFontW.argtypes = [C.c_int] * 5 + [W.DWORD] * 8 + [W.LPCWSTR]
    gdi.CreateFontW.restype = W.HFONT
    gdi.SelectObject.argtypes, gdi.SelectObject.restype = [W.HDC, W.HGDIOBJ], W.HGDIOBJ
    gdi.GetTextFaceW.argtypes = [W.HDC, C.c_int, W.LPWSTR]
    gdi.GetGlyphIndicesW.argtypes = [W.HDC, W.LPCWSTR, C.c_int, C.POINTER(W.WORD), W.DWORD]
    gdi.GetGlyphIndicesW.restype = W.DWORD
    gdi.DeleteObject.argtypes, gdi.DeleteDC.argtypes = [W.HGDIOBJ], [W.HDC]
    dc = gdi.CreateCompatibleDC(None)
    if not dc:
        return ()
    face, previous = None, None
    try:
        face = gdi.CreateFontW(-font.cell.y, 0, 0, 0, font.weight, 0, 0, 0, 1, 0, 0, 0, 0, font.face)
        if not face:
            return ()
        previous = gdi.SelectObject(dc, face)
        actual = C.create_unicode_buffer(32)
        if (not previous or not gdi.GetTextFaceW(dc, len(actual), actual)
                or actual.value.casefold() != font.face.casefold()):
            return ()
        glyphs = (W.WORD * len(_DASHBOARD_MARKERS))()
        # GGI_MARK_NONEXISTING_GLYPHS returns 0xffff for a missing glyph.
        if gdi.GetGlyphIndicesW(dc, _DASHBOARD_MARKERS, len(glyphs), glyphs, 1) == 0xFFFFFFFF:
            return ()
        return tuple(char for char, glyph in zip(_DASHBOARD_MARKERS, glyphs) if glyph in (0, 0xFFFF))
    finally:
        if previous:
            gdi.SelectObject(dc, previous)
        if face:
            gdi.DeleteObject(face)
        gdi.DeleteDC(dc)


def console_display_metrics():
    # Windows Terminal owns the visible font, even if the piped Host can
    # attach to a Win32 console while probing its parent.
    if sys.platform != "win32" or os.environ.get("WT_SESSION"):
        return None
    import ctypes as C
    from ctypes import wintypes as W

    class Coord(C.Structure):
        _fields_ = [("x", W.SHORT), ("y", W.SHORT)]
    class Rect(C.Structure):
        _fields_ = [("left", W.SHORT), ("top", W.SHORT), ("right", W.SHORT), ("bottom", W.SHORT)]
    class Info(C.Structure):
        _fields_ = [("size", Coord), ("cursor", Coord), ("attributes", W.WORD), ("window", Rect), ("maximum", Coord)]
    class Font(C.Structure):
        _fields_ = [("size", W.ULONG), ("index", W.DWORD), ("cell", Coord), ("family", W.UINT),
                    ("weight", W.UINT), ("face", W.WCHAR * 32)]

    kernel = C.WinDLL("kernel32", use_last_error=True)
    user = C.WinDLL("user32", use_last_error=True)
    kernel.GetConsoleWindow.restype = W.HWND
    kernel.AttachConsole.argtypes = [W.DWORD]
    kernel.GetConsoleProcessList.argtypes = [C.POINTER(W.DWORD), W.DWORD]
    user.IsWindowVisible.argtypes = [W.HWND]
    kernel.CreateConsoleScreenBuffer.argtypes = [W.DWORD, W.DWORD, C.c_void_p, W.DWORD, C.c_void_p]
    kernel.CreateConsoleScreenBuffer.restype = W.HANDLE
    kernel.GetCurrentConsoleFontEx.argtypes = [W.HANDLE, W.BOOL, C.POINTER(Font)]
    kernel.SetConsoleCursorPosition.argtypes = [W.HANDLE, Coord]
    kernel.WriteConsoleW.argtypes = [W.HANDLE, W.LPCWSTR, W.DWORD, C.POINTER(W.DWORD), C.c_void_p]
    kernel.GetConsoleScreenBufferInfo.argtypes = [W.HANDLE, C.POINTER(Info)]
    kernel.CloseHandle.argtypes = [W.HANDLE]

    with _lock:
        attached, handle = False, None
        try:
            if not kernel.GetConsoleWindow():
                attached = bool(kernel.AttachConsole(0xFFFFFFFF))
                if not attached and C.get_last_error() == 5:
                    # Bun windowsHide may give the piped Host a private,
                    # windowless console. It still counts as attached, so
                    # AttachConsole fails with ACCESS_DENIED. Release only
                    # that unshared console, never an emulator/user console.
                    owners = (W.DWORD * 2)()
                    if (kernel.GetConsoleProcessList(owners, 2) == 1
                            and owners[0] == os.getpid() and kernel.FreeConsole()):
                        attached = bool(kernel.AttachConsole(0xFFFFFFFF))
            window = kernel.GetConsoleWindow()
            # ConPTY exposes an invisible pseudo window; its emulator owns
            # glyph widths. Only a visible classic console uses these metrics.
            if not window or not user.IsWindowVisible(window):
                return None
            handle = kernel.CreateConsoleScreenBuffer(0xC0000000, 3, None, 1, None)
            if handle in (None, C.c_void_p(-1).value):
                handle = None
                return None
            font = Font(size=C.sizeof(Font))
            if not kernel.GetCurrentConsoleFontEx(handle, False, C.byref(font)):
                return None
            key = (font.face, font.cell.x, font.cell.y, font.family, font.weight, kernel.GetConsoleOutputCP())
            if key in _cache:
                return {**_cache[key], "codepoint_widths": dict(_cache[key]["codepoint_widths"])}

            def width(char):
                written, info = W.DWORD(), Info()
                if (not kernel.SetConsoleCursorPosition(handle, Coord(0, 0))
                    or not kernel.WriteConsoleW(handle, char, 1, C.byref(written), None)
                    or written.value != 1 or not kernel.GetConsoleScreenBufferInfo(handle, C.byref(info))
                    or info.cursor.y != 0 or info.cursor.x not in (1, 2)):
                    raise OSError("Console glyph measurement unavailable")
                return info.cursor.x

            if width("A") != 1 or width("中") != 2:
                return None
            measured = {}
            # Assigned BMP ambiguous characters plus symbols/punctuation with
            # narrow Unicode width. Wide CJK and zero-width controls are left
            # to the existing Unicode/grapheme rules. Never activate this buffer.
            for codepoint in range(0xA0, 0x10000):
                char = chr(codepoint)
                category, asian = unicodedata.category(char), unicodedata.east_asian_width(char)
                if category[0] in "CM" or asian in {"W", "F"} or not (asian == "A" or category[0] in "SP"):
                    continue
                if width(char) == 2:
                    measured[str(codepoint)] = 2
            result = {"kind": "windows_console", "font": font.face, "codepoint_widths": measured,
                      "missing_marker_glyphs": _missing_marker_glyphs(C, W, font)}
            if len(_cache) >= 4:
                _cache.clear()
            _cache[key] = result
            return {**result, "codepoint_widths": dict(measured)}
        except OSError:
            return None
        finally:
            if handle is not None:
                kernel.CloseHandle(handle)
            if attached:
                kernel.FreeConsole()
