"""Windowless Windows tray controller for K.A.R.N.A.

This module uses only the Python standard library and Win32 APIs. Backend
preparation is invoked directly with the project virtual environment, so the
tray does not infer a child's exit status through a nested PowerShell window.
"""

from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
import urllib.error
import urllib.request
import webbrowser
import winreg
from dataclasses import dataclass


ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "frontend"
LOG_DIR = BACKEND / "logs" / "tray"
STATE_FILE = LOG_DIR / "controller-state.json"
RUNTIME_FILE = ROOT / "scripts" / "runtime.json"
VITE_CLI = FRONTEND / "node_modules" / "vite" / "bin" / "vite.js"
ICON_FILE = FRONTEND / "public" / "branding" / "karna-mark.ico"
TRAY_TIP = "K.A.R.N.A. – AI Trading Agent"
TOAST_SCRIPT = ROOT / "scripts" / "toast.ps1"
TOAST_AUMID = "KARNA.TradingAgent"
POWERSHELL = shutil.which("powershell.exe") or str(
    Path(os.environ.get("SystemRoot", r"C:\Windows"))
    / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
)
PG_CTL = Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "PostgreSQL" / "18" / "bin" / "pg_ctl.exe"
PG_ISREADY = PG_CTL.with_name("pg_isready.exe")
PG_CONTROLDATA = PG_CTL.with_name("pg_controldata.exe")
PG_DATA = ROOT / ".pgdata"
PG_BACKUPS = ROOT / ".database-backups"
PG_START_TIMEOUT_SECONDS = 120
PG_RECOVERY_COPY_MIN_TIMEOUT_SECONDS = 300
PG_RECOVERY_COPY_MAX_TIMEOUT_SECONDS = 1800
PG_RECOVERY_COPY_MIN_BYTES_PER_SECOND = 4 * 1024 * 1024

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
# Readiness and shutdown requests always target configured loopback services.
# Bypass proxies so their responses cannot masquerade as a healthy local app.
LOCAL_HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
PROCESS_RIGHTS = 0x00100000 | 0x00001000 | 0x00000100  # SYNCHRONIZE | QUERY_LIMITED | TERMINATE
SYNCHRONIZE = 0x00100000
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 0x102
ERROR_INVALID_PARAMETER = 87
ERROR_ALREADY_EXISTS = 183
CRYPTPROTECT_UI_FORBIDDEN = 0x1

WM_CLOSE = 0x0010
WM_DESTROY = 0x0002
WM_COMMAND = 0x0111
WM_TIMER = 0x0113
WM_NULL = 0x0000
WM_APP = 0x8000
WM_TRAY = WM_APP + 1
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
WM_CONTEXTMENU = 0x007B

NIM_ADD = 0
NIM_MODIFY = 1
NIM_DELETE = 2
NIM_SETVERSION = 4
NIF_MESSAGE = 0x1
NIF_ICON = 0x2
NIF_TIP = 0x4
NIF_INFO = 0x10
NOTIFYICON_VERSION_4 = 4
NIIF_INFO = 1
NIIF_WARNING = 2
NIIF_ERROR = 3


MF_STRING = 0
MF_SEPARATOR = 0x800
MF_GRAYED = 0x1
TPM_RIGHTBUTTON = 0x2
TPM_RETURNCMD = 0x100

IMAGE_ICON = 1
LR_LOADFROMFILE = 0x10
SM_CXSMICON = 49

CMD_OPEN = 1001
CMD_START = 1002
CMD_RESTART_FRONTEND = 1003
CMD_RESTART_BACKEND = 1004
CMD_RESTART_ALL = 1005
CMD_STOP = 1006
CMD_STARTUP = 1007
CMD_UNINSTALL = 1008
CMD_EXIT = 1009

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE = "KARNA"

kernel32 = ctypes.windll.kernel32
user32 = ctypes.windll.user32
shell32 = ctypes.windll.shell32
crypt32 = ctypes.windll.crypt32

kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.GetProcessTimes.argtypes = (
    wintypes.HANDLE, ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME),
    ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME),
)
kernel32.GetProcessTimes.restype = wintypes.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD),
)
kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
kernel32.WaitForSingleObject.restype = wintypes.DWORD
kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
kernel32.GetExitCodeProcess.restype = wintypes.BOOL
kernel32.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
kernel32.TerminateProcess.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.LocalFree.argtypes = (wintypes.HLOCAL,)
kernel32.LocalFree.restype = wintypes.HLOCAL
kernel32.GetModuleHandleW.argtypes = (wintypes.LPCWSTR,)
kernel32.GetModuleHandleW.restype = wintypes.HMODULE
kernel32.CreateMutexW.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR)
kernel32.CreateMutexW.restype = wintypes.HANDLE
kernel32.GetLastError.restype = wintypes.DWORD
kernel32.ReleaseMutex.argtypes = (wintypes.HANDLE,)
kernel32.ReleaseMutex.restype = wintypes.BOOL

class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8),
    ]


class NotifyUnion(ctypes.Union):
    _fields_ = [("uTimeout", wintypes.UINT), ("uVersion", wintypes.UINT)]


class NotifyIconData(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD), ("hWnd", wintypes.HWND), ("uID", wintypes.UINT),
        ("uFlags", wintypes.UINT), ("uCallbackMessage", wintypes.UINT),
        ("hIcon", wintypes.HICON), ("szTip", wintypes.WCHAR * 128),
        ("dwState", wintypes.DWORD), ("dwStateMask", wintypes.DWORD),
        ("szInfo", wintypes.WCHAR * 256), ("timeout_version", NotifyUnion),
        ("szInfoTitle", wintypes.WCHAR * 64), ("dwInfoFlags", wintypes.DWORD),
        ("guidItem", GUID), ("hBalloonIcon", wintypes.HICON),
    ]


class Point(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]


class WndClass(ctypes.Structure):
    pass


LRESULT = ctypes.c_ssize_t
WPARAM = ctypes.c_size_t
LPARAM = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, WPARAM, LPARAM)
WndClass._fields_ = [
    ("style", wintypes.UINT), ("lpfnWndProc", WNDPROC),
    ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
    ("hInstance", wintypes.HINSTANCE), ("hIcon", wintypes.HICON),
    ("hCursor", wintypes.HANDLE), ("hbrBackground", wintypes.HANDLE),
    ("lpszMenuName", wintypes.LPCWSTR), ("lpszClassName", wintypes.LPCWSTR),
]

user32.RegisterClassW.argtypes = (ctypes.POINTER(WndClass),)
user32.RegisterClassW.restype = wintypes.ATOM
user32.CreateWindowExW.argtypes = (
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.HWND,
    wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
)
user32.CreateWindowExW.restype = wintypes.HWND
user32.DefWindowProcW.argtypes = (wintypes.HWND, wintypes.UINT, WPARAM, LPARAM)
user32.DefWindowProcW.restype = LRESULT
user32.DestroyWindow.argtypes = (wintypes.HWND,)
user32.DestroyWindow.restype = wintypes.BOOL
user32.PostQuitMessage.argtypes = (ctypes.c_int,)
user32.CreatePopupMenu.restype = wintypes.HMENU
user32.AppendMenuW.argtypes = (wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR)
user32.AppendMenuW.restype = wintypes.BOOL
user32.GetCursorPos.argtypes = (ctypes.POINTER(Point),)
user32.GetCursorPos.restype = wintypes.BOOL
user32.SetForegroundWindow.argtypes = (wintypes.HWND,)
user32.SetForegroundWindow.restype = wintypes.BOOL
user32.TrackPopupMenuEx.argtypes = (
    wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int, wintypes.HWND, wintypes.LPVOID,
)
user32.TrackPopupMenuEx.restype = wintypes.UINT
user32.PostMessageW.argtypes = (wintypes.HWND, wintypes.UINT, WPARAM, LPARAM)
user32.PostMessageW.restype = wintypes.BOOL
user32.DestroyMenu.argtypes = (wintypes.HMENU,)
user32.DestroyMenu.restype = wintypes.BOOL
user32.LoadImageW.argtypes = (
    wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int, wintypes.UINT,
)
user32.LoadImageW.restype = wintypes.HANDLE
user32.GetSystemMetrics.argtypes = (ctypes.c_int,)
user32.GetSystemMetrics.restype = ctypes.c_int
user32.DestroyIcon.argtypes = (wintypes.HICON,)
user32.DestroyIcon.restype = wintypes.BOOL
user32.SetTimer.argtypes = (wintypes.HWND, ctypes.c_size_t, wintypes.UINT, wintypes.LPVOID)
user32.SetTimer.restype = ctypes.c_size_t
user32.GetMessageW.argtypes = (ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT)
user32.GetMessageW.restype = wintypes.BOOL
user32.TranslateMessage.argtypes = (ctypes.POINTER(wintypes.MSG),)
user32.TranslateMessage.restype = wintypes.BOOL
user32.DispatchMessageW.argtypes = (ctypes.POINTER(wintypes.MSG),)
user32.DispatchMessageW.restype = LRESULT
user32.MessageBoxW.argtypes = (wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT)
user32.MessageBoxW.restype = ctypes.c_int

shell32.Shell_NotifyIconW.argtypes = (wintypes.DWORD, ctypes.POINTER(NotifyIconData))
shell32.Shell_NotifyIconW.restype = wintypes.BOOL


class DataBlob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]


crypt32.CryptProtectData.argtypes = (
    ctypes.POINTER(DataBlob), wintypes.LPCWSTR, ctypes.POINTER(DataBlob), wintypes.LPVOID,
    wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(DataBlob),
)
crypt32.CryptProtectData.restype = wintypes.BOOL
crypt32.CryptUnprotectData.argtypes = (
    ctypes.POINTER(DataBlob), ctypes.POINTER(wintypes.LPWSTR), ctypes.POINTER(DataBlob),
    wintypes.LPVOID, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(DataBlob),
)
crypt32.CryptUnprotectData.restype = wintypes.BOOL


@dataclass
class ProcessMeta:
    pid: int
    created: int
    executable: str


def _blob(raw: bytes):
    storage = ctypes.create_string_buffer(raw)
    return DataBlob(len(raw), ctypes.cast(storage, ctypes.POINTER(ctypes.c_ubyte))), storage


def _resource_id(identifier: int):
    return ctypes.cast(ctypes.c_void_p(identifier), wintypes.LPCWSTR)


def protect_token(token: str) -> str:
    source, storage = _blob(token.encode("utf-8"))
    target = DataBlob()
    ok = crypt32.CryptProtectData(
        ctypes.byref(source), "K.A.R.N.A. tray token", None, None, None,
        CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(target),
    )
    if not ok:
        raise ctypes.WinError()
    try:
        return base64.b64encode(ctypes.string_at(target.pbData, target.cbData)).decode("ascii")
    finally:
        kernel32.LocalFree(target.pbData)


def unprotect_token(encrypted: str) -> str:
    source, storage = _blob(base64.b64decode(encrypted))
    target = DataBlob()
    ok = crypt32.CryptUnprotectData(
        ctypes.byref(source), None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(target),
    )
    if not ok:
        raise ctypes.WinError()
    try:
        return ctypes.string_at(target.pbData, target.cbData).decode("utf-8")
    finally:
        kernel32.LocalFree(target.pbData)


def query_process(pid: int):
    handle = kernel32.OpenProcess(PROCESS_RIGHTS, False, int(pid))
    if not handle:
        return None
    created = wintypes.FILETIME()
    exited = wintypes.FILETIME()
    kernel = wintypes.FILETIME()
    user = wintypes.FILETIME()
    image_size = wintypes.DWORD(32768)
    image = ctypes.create_unicode_buffer(image_size.value)
    try:
        if not kernel32.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)):
            return None
        if not kernel32.QueryFullProcessImageNameW(handle, 0, image, ctypes.byref(image_size)):
            return None
        ticks = (created.dwHighDateTime << 32) | created.dwLowDateTime
        return handle, ProcessMeta(pid, ticks, image.value)
    except Exception:
        return None


class ManagedProcess:
    def __init__(self, pid: int, created: int, executable: str, *, popen=None, handle=None):
        self.pid = int(pid)
        self.created = int(created)
        self.executable = executable
        self.popen = popen
        self.handle = handle

    def poll(self):
        if self.popen is not None:
            return self.popen.poll()
        if not self.handle:
            return 1
        state = kernel32.WaitForSingleObject(self.handle, 0)
        if state == WAIT_TIMEOUT:
            return None
        code = wintypes.DWORD()
        if kernel32.GetExitCodeProcess(self.handle, ctypes.byref(code)):
            return int(code.value)
        return 1

    def wait(self, seconds: float) -> bool:
        if self.popen is not None:
            try:
                self.popen.wait(timeout=seconds)
                return True
            except subprocess.TimeoutExpired:
                return False
        if not self.handle:
            return True
        return kernel32.WaitForSingleObject(self.handle, max(0, int(seconds * 1000))) == WAIT_OBJECT_0

    def terminate(self):
        if self.poll() is None:
            if self.popen is not None:
                self.popen.terminate()
            elif self.handle:
                kernel32.TerminateProcess(self.handle, 1)

    def close(self):
        if self.handle:
            kernel32.CloseHandle(self.handle)
            self.handle = None

    def state_record(self, token: str):
        return {
            "pid": self.pid,
            "created": self.created,
            "executable": self.executable,
            "token_dpapi": protect_token(token),
        }


class KarnaTray:
    def __init__(self):
        self.runtime = json.loads(RUNTIME_FILE.read_text(encoding="utf-8"))
        self.api_host = str(self.runtime["api"]["host"])
        self.api_port = int(self.runtime["api"]["port"])
        self.front_host = str(self.runtime["frontend"]["host"])
        self.front_port = int(self.runtime["frontend"]["port"])
        self.api_url = f"http://{self.api_host}:{self.api_port}"
        self.front_url = f"http://{self.front_host}:{self.front_port}"
        self.node = shutil.which("node.exe") or shutil.which("node")
        self.backend: ManagedProcess | None = None
        self.frontend: ManagedProcess | None = None
        self.backend_token: str | None = None
        self.frontend_token: str | None = None
        self.backend_external = False
        self.frontend_external = False
        self.action_lock = threading.Lock()
        self.action_busy = False
        self.failed = False
        self.hwnd = None
        self.icon_added = False
        self.tray_icon = None
        self.icon_lock = threading.Lock()
        self.notification_lock = threading.Lock()
        self.notification_seen: dict[int, bool] = {}
        self.notification_warned = False
        self.last_toast_at = 0.0
        self.toast_lock = threading.Lock()
        self.mutex = None
        self.class_name = f"KarnaTrayWindow_{os.getpid()}"
        self.notify = NotifyIconData()
        self.window_proc = WNDPROC(self._window_proc)

    def log(self, message: str):
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        path = LOG_DIR / "controller.log"
        if path.exists() and path.stat().st_size > 5 * 1024 * 1024:
            for index in range(4, 0, -1):
                source = Path(f"{path}.{index}")
                dest = Path(f"{path}.{index + 1}")
                if dest.exists():
                    dest.unlink()
                if source.exists():
                    source.replace(dest)
            path.replace(Path(f"{path}.1"))
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with path.open("a", encoding="utf-8") as stream:
            stream.write(f"{stamp} | {message}\n")

    def _log_process(self, name: str, args: list[str], cwd: Path, timeout: int = 600):
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        stdout_path = LOG_DIR / f"{name}.stdout.log"
        stderr_path = LOG_DIR / f"{name}.stderr.log"
        try:
            result = subprocess.run(
                args, cwd=str(cwd), capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=timeout, creationflags=CREATE_NO_WINDOW,
            )
            stdout_path.write_text(result.stdout or "", encoding="utf-8")
            stderr_path.write_text(result.stderr or "", encoding="utf-8")
        except subprocess.TimeoutExpired as exc:
            stdout_path.write_text(_as_text(exc.stdout), encoding="utf-8")
            stderr_path.write_text(_as_text(exc.stderr), encoding="utf-8")
            raise RuntimeError(f"{name} timed out. See {stdout_path} and {stderr_path}.") from exc
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "No process output.").strip()[-1200:]
            raise RuntimeError(f"{name} exited with code {result.returncode}: {detail}")
        return result

    def _restore_owned(self):
        if not STATE_FILE.exists():
            return
        try:
            saved = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            for service, expected in (("backend", self.node), ("frontend", self.node)):
                item = saved.get(service)
                if not item or not expected or not item.get("token_dpapi"):
                    continue
                opened = query_process(int(item.get("pid", 0)))
                if not opened:
                    continue
                handle, meta = opened
                if meta.created != int(item.get("created", -1)) or Path(meta.executable).resolve() != Path(expected).resolve():
                    kernel32.CloseHandle(handle)
                    self.log(f"Ignored stale {service} PID; image or creation time did not match.")
                    continue
                try:
                    token = unprotect_token(item["token_dpapi"])
                except Exception:
                    kernel32.CloseHandle(handle)
                    self.log(f"Could not decrypt prior {service} shutdown token; PID was not adopted.")
                    continue
                proc = ManagedProcess(meta.pid, meta.created, meta.executable, handle=handle)
                if service == "backend":
                    self.backend, self.backend_token = proc, token
                else:
                    self.frontend, self.frontend_token = proc, token
                self.log(f"Adopted verified {service} PID {meta.pid}.")
        except Exception as exc:
            self.log(f"Prior process state ignored ({type(exc).__name__}).")

    def _save_state(self):
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        data = {
            "backend": self.backend.state_record(self.backend_token) if self.backend and self.backend_token else None,
            "frontend": self.frontend.state_record(self.frontend_token) if self.frontend and self.frontend_token else None,
        }
        temporary = STATE_FILE.with_suffix(".tmp")
        temporary.write_text(json.dumps(data, indent=2), encoding="utf-8")
        temporary.replace(STATE_FILE)

    def tcp_open(self, host: str, port: int) -> bool:
        try:
            with socket.create_connection((host, port), timeout=0.6):
                return True
        except OSError:
            return False

    def http_ok(self, url: str, timeout: float = 0.6) -> bool:
        try:
            with LOCAL_HTTP.open(url, timeout=timeout) as response:
                return response.status == 200
        except urllib.error.HTTPError as exc:
            return exc.code == 200
        except Exception:
            return False

    def _wait_ready(self, service: str, process: ManagedProcess, url: str, seconds: int):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError(f"{service} exited early; inspect its tray stdout/stderr logs.")
            if self.http_ok(url):
                return
            time.sleep(0.35)
        raise RuntimeError(f"{service} did not become ready within {seconds} seconds.")

    def _database_target(self) -> dict:
        """Read the active application URL without logging its credentials."""
        script = (
            "import 'dotenv/config'; "
            "const u = new URL(process.env.KARNA_DATABASE_URL); "
            "console.log(JSON.stringify({host: u.hostname || 'localhost', port: Number(u.port || 5432), database: u.pathname.slice(1)}));"
        )
        if not self.node:
            raise RuntimeError("Node.js is required to read the configured database URL.")
        result = self._log_process("database-config", [str(self.node), "--input-type=module", "-e", script], BACKEND, 12)
        try:
            target = json.loads(result.stdout.strip())
            target["port"] = int(target["port"])
            if not target.get("host") or not target.get("database") or not (1 <= target["port"] <= 65535):
                raise ValueError("incomplete database URL")
            return target
        except Exception as exc:
            raise RuntimeError("Could not read the configured PostgreSQL host, port and database.") from exc

    def _pg_isready(self, host: str, port: int) -> bool:
        if not PG_ISREADY.is_file():
            raise RuntimeError(f"PostgreSQL readiness utility is missing: {PG_ISREADY}")
        try:
            result = subprocess.run(
                [str(PG_ISREADY), "-h", host, "-p", str(port), "-t", "2"],
                cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=4, creationflags=CREATE_NO_WINDOW,
            )
            return result.returncode == 0
        except subprocess.TimeoutExpired:
            return False

    @staticmethod
    def _tree_manifest(root: Path) -> dict[str, str]:
        manifest = {}
        for path in root.rglob("*"):
            if not path.is_file() or path.is_symlink():
                continue
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
            manifest[path.relative_to(root).as_posix()] = digest.hexdigest()
        return manifest

    @staticmethod
    def _pid_is_definitely_stopped(pid: int) -> bool:
        """Return true only when Windows proves this PID has exited or never existed."""
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, int(pid))
        if not handle:
            error = int(kernel32.GetLastError())
            if error == ERROR_INVALID_PARAMETER:
                return True
            raise RuntimeError(
                f"Windows could not verify whether PostgreSQL PID {pid} is alive "
                f"(error {error}); the PID file was left untouched."
            )
        try:
            state = kernel32.WaitForSingleObject(handle, 0)
            if state == WAIT_OBJECT_0:
                return True
            if state == WAIT_TIMEOUT:
                return False
            raise RuntimeError(
                f"Windows could not verify PostgreSQL PID {pid} state "
                "(wait failed); the PID file was left untouched."
            )
        finally:
            kernel32.CloseHandle(handle)

    def _prune_old_recovery_backups(self, port: int, keep: Path):
        """Keep only the newest stopped-recovery backup for this port."""
        for item in PG_BACKUPS.glob(f"karna-{port}-stopped-recovery-*"):
            if item == keep or not item.is_dir():
                continue
            try:
                shutil.rmtree(item)
                self.log(f"Removed old PostgreSQL recovery copy: {item}")
            except Exception as exc:
                self.log(f"Could not remove old recovery copy {item} ({type(exc).__name__}).")

    def _discard_incomplete_backup(self, backup: Path, port: int):
        """Remove only an unfinished copy created by this recovery attempt."""
        if backup.parent != PG_BACKUPS or not backup.name.startswith(f"karna-{port}-stopped-recovery-"):
            return
        try:
            if backup.exists():
                shutil.rmtree(backup)
                self.log(f"Removed incomplete PostgreSQL recovery copy: {backup}")
        except Exception as exc:
            self.log(f"Could not remove incomplete recovery copy {backup} ({type(exc).__name__}); remove it manually.")

    def _archive_stale_postmaster_pid(self, host: str, port: int):
        """Back up and archive a PID file only after the matching server is proved stopped."""
        pid_file = PG_DATA / "postmaster.pid"
        if not pid_file.exists():
            return
        try:
            text = pid_file.read_text(encoding="ascii", errors="strict")
            recorded_pid = int(text.splitlines()[0].strip())
            if recorded_pid <= 0:
                raise ValueError("PID is not positive")
        except Exception as exc:
            raise RuntimeError("PostgreSQL has an unreadable postmaster.pid; no file was changed.") from exc

        if not self._pid_is_definitely_stopped(recorded_pid):
            raise RuntimeError(
                f"postmaster.pid names PID {recorded_pid}, which Windows confirms is still alive; "
                "no PID file or database file was changed."
            )
        if self.tcp_open(host, port) or self._pg_isready(host, port):
            raise RuntimeError(
                f"The configured database port {port} responds while pg_ctl reports this cluster stopped; "
                "refusing stale-PID cleanup."
            )
        status = subprocess.run(
            [str(PG_CTL), "status", "-D", str(PG_DATA)], cwd=str(ROOT),
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=8, creationflags=CREATE_NO_WINDOW,
        )
        if status.returncode == 0:
            raise RuntimeError("pg_ctl reports the configured cluster is running; stale-PID cleanup was refused.")

        tablespaces = PG_DATA / "pg_tblspc"
        if tablespaces.exists() and any(tablespaces.iterdir()):
            raise RuntimeError(
                "The stopped cluster uses external PostgreSQL tablespaces; automatic recovery copy was refused."
            )
        PG_BACKUPS.mkdir(parents=True, exist_ok=True)
        backup = PG_BACKUPS / f"karna-{port}-stopped-recovery-{time.strftime('%Y%m%d-%H%M%S')}"
        if backup.exists():
            raise RuntimeError(f"Recovery backup already exists; no data was overwritten: {backup}")
        robocopy = shutil.which("robocopy.exe") or shutil.which("robocopy")
        if not robocopy:
            raise RuntimeError("Robocopy is unavailable; stale PID file was left untouched.")
        total_bytes = 0
        for path in PG_DATA.rglob("*"):
            if path.is_file() and not path.is_symlink():
                try:
                    total_bytes += path.stat().st_size
                except OSError:
                    pass
        timeout = min(
            PG_RECOVERY_COPY_MAX_TIMEOUT_SECONDS,
            max(
                PG_RECOVERY_COPY_MIN_TIMEOUT_SECONDS,
                60 + total_bytes // PG_RECOVERY_COPY_MIN_BYTES_PER_SECOND,
            ),
        )
        self.log(
            f"Copying cold PostgreSQL recovery backup ({total_bytes / (1024 * 1024):.0f} MB); "
            f"robocopy timeout {timeout} s: {backup}"
        )
        try:
            result = subprocess.run(
                [
                    robocopy, str(PG_DATA), str(backup), "/E", "/COPY:DAT", "/DCOPY:DAT",
                    "/R:1", "/W:1", "/XJ", "/MT:8", "/NP", "/NFL", "/NDL", "/NJH", "/NJS",
                ],
                cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=timeout, creationflags=CREATE_NO_WINDOW,
            )
        except subprocess.TimeoutExpired as exc:
            self._discard_incomplete_backup(backup, port)
            raise RuntimeError(
                f"Cold PostgreSQL backup did not finish within {timeout} seconds; the incomplete copy was "
                "removed and the stale PID file was left untouched."
            ) from exc
        except OSError as exc:
            self._discard_incomplete_backup(backup, port)
            raise RuntimeError(
                f"Cold PostgreSQL backup could not start ({type(exc).__name__}); stale PID file was left untouched."
            ) from exc
        if result.returncode >= 8:
            self._discard_incomplete_backup(backup, port)
            raise RuntimeError(
                f"Cold PostgreSQL backup failed (robocopy {result.returncode}); stale PID file was left untouched."
            )
        try:
            source_manifest = self._tree_manifest(PG_DATA)
            backup_manifest = self._tree_manifest(backup)
        except Exception as exc:
            self._discard_incomplete_backup(backup, port)
            raise RuntimeError("Could not verify the recovery copy; stale PID file was left untouched.") from exc
        if source_manifest != backup_manifest:
            self._discard_incomplete_backup(backup, port)
            raise RuntimeError("PostgreSQL recovery copy failed SHA-256 verification; stale PID file was left untouched.")

        controls = []
        for directory in (PG_DATA, backup):
            control = subprocess.run(
                [str(PG_CONTROLDATA), str(directory)], cwd=str(ROOT), capture_output=True,
                text=True, encoding="utf-8", errors="replace", timeout=10,
                creationflags=CREATE_NO_WINDOW,
            )
            match = next(
                (line.split(":", 1)[1].strip() for line in control.stdout.splitlines()
                 if line.startswith("Database system identifier:")),
                None,
            )
            if control.returncode != 0 or not match:
                self._discard_incomplete_backup(backup, port)
                raise RuntimeError("Could not verify PostgreSQL cluster identity in the recovery copy; PID file unchanged.")
            controls.append(match)
        if controls[0] != controls[1]:
            self._discard_incomplete_backup(backup, port)
            raise RuntimeError("Recovery copy system identifier differs; stale PID file was left untouched.")

        self._prune_old_recovery_backups(port, backup)
        archived_pid = backup / "postmaster.pid.stale-original"
        if archived_pid.exists():
            raise RuntimeError("The recovery copy already contains a stale PID archive; no file was changed.")
        pid_file.replace(archived_pid)
        self.log(
            f"Archived stale PostgreSQL PID {recorded_pid} after a verified cold recovery copy "
            f"({len(source_manifest)} files, cluster {controls[0]}): {backup}"
        )

    def _start_postgres(self, host: str, port: int):
        local_hosts = {"localhost", "127.0.0.1", "::1"}
        if host.lower() not in local_hosts:
            raise RuntimeError(
                f"Configured PostgreSQL host {host!r} is not local; the project .pgdata cluster was not started."
            )
        if not PG_CTL.is_file() or not PG_DATA.is_dir():
            raise RuntimeError(f"Configured PostgreSQL installation or project data directory is missing: {PG_DATA}")
        if self.tcp_open(host, port):
            raise RuntimeError(
                f"Port {port} is open but PostgreSQL did not pass pg_isready; refusing to start a duplicate cluster."
            )
        status = subprocess.run(
            [str(PG_CTL), "status", "-D", str(PG_DATA)], cwd=str(ROOT), capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=8,
            creationflags=CREATE_NO_WINDOW,
        )
        if status.returncode == 0:
            raise RuntimeError(
                f"PostgreSQL reports the configured data directory is running but port {port} is not ready; "
                "no second server was started."
            )
        self._archive_stale_postmaster_pid(host, port)

        pg_log = BACKEND / "logs" / f"postgres-{port}.{time.strftime('%Y%m%d-%H%M%S')}.log"
        start_stdout = LOG_DIR / "postgres-start.stdout.log"
        start_stderr = LOG_DIR / "postgres-start.stderr.log"
        start_command = [
            str(PG_CTL), "start", "-D", str(PG_DATA), "-l", str(pg_log),
            "-o", f"-p {port} -c listen_addresses={host}", "-w", "-t", str(PG_START_TIMEOUT_SECONDS),
        ]
        # Do not capture pg_ctl output through pipes: on Windows the postgres
        # child can inherit those handles, making subprocess.run wait forever
        # after pg_ctl has returned. File redirection keeps startup bounded.
        try:
            with start_stdout.open("w", encoding="utf-8") as stdout, start_stderr.open("w", encoding="utf-8") as stderr:
                result = subprocess.run(
                    start_command, cwd=str(ROOT), stdin=subprocess.DEVNULL,
                    stdout=stdout, stderr=stderr, timeout=PG_START_TIMEOUT_SECONDS + 20,
                    creationflags=CREATE_NO_WINDOW,
                )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(
                f"pg_ctl did not finish within {PG_START_TIMEOUT_SECONDS + 20} seconds. "
                f"Inspect {start_stderr} and {pg_log}."
            ) from exc
        if result.returncode != 0:
            detail = start_stderr.read_text(encoding="utf-8", errors="replace").strip()
            raise RuntimeError(
                f"pg_ctl start exited with code {result.returncode}. "
                f"{detail or f'Inspect {start_stderr} and {pg_log}.'}"
            )
        self.log(f"pg_ctl start returned successfully; startup log: {pg_log}")
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self._pg_isready(host, port):
                return
            time.sleep(0.5)
        raise RuntimeError(
            f"PostgreSQL did not pass pg_isready on {host}:{port} within 30 seconds. See {pg_log}."
        )

    def prepare_backend(self):
        if not self.node:
            raise RuntimeError("Node.js is missing; the clean-room backend requires Node.js.")
        if self.tcp_open(self.api_host, self.api_port):
            if self.http_ok(f"{self.api_url}/api/ready"):
                return
            raise RuntimeError(f"API port {self.api_port} is occupied by a service that is not ready; it was left untouched.")
        target = self._database_target()
        db_host, db_port = target["host"], target["port"]
        if not self._pg_isready(db_host, db_port):
            if self.tcp_open(db_host, db_port):
                raise RuntimeError(
                    f"PostgreSQL port {db_port} accepts TCP but pg_isready fails; refusing to start another server."
                )
            self._start_postgres(db_host, db_port)

        self._log_process("database-probe", [str(self.node), "src/scripts/check-db.js"], BACKEND, 20)
        self._log_process("database-migrate", [str(self.node), "src/scripts/migrate.js"], BACKEND, 300)
        self._log_process("database-seed", [str(self.node), "src/scripts/seed.js"], BACKEND, 120)
        self.log("Database connection, migrations, and idempotent seed completed.")

    def _new_process(self, args: list[str], cwd: Path, stdout_path: Path, stderr_path: Path, env: dict):
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with stdout_path.open("w", encoding="utf-8") as stdout, stderr_path.open("w", encoding="utf-8") as stderr:
            proc = subprocess.Popen(
                args, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
                stdout=stdout, stderr=stderr, creationflags=CREATE_NO_WINDOW,
            )
        opened = query_process(proc.pid)
        if not opened:
            proc.terminate()
            raise RuntimeError("Could not verify the newly started child process.")
        handle, meta = opened
        kernel32.CloseHandle(handle)
        return ManagedProcess(proc.pid, meta.created, meta.executable, popen=proc)

    def start_backend(self):
        if self.backend and self.backend.poll() is not None:
            self.backend.close()
            self.backend = None
            self.backend_token = None
        ready_url = f"{self.api_url}/api/ready"
        if self.backend and self.http_ok(ready_url):
            return
        if not self.backend and self.http_ok(ready_url):
            self.backend_external = True
            self.log("Using an already-ready API owned by another launcher; it will not be stopped by this tray.")
            return
        if self.tcp_open(self.api_host, self.api_port):
            raise RuntimeError(f"API port {self.api_port} is occupied by a service that is not ready; it was left untouched.")

        self.prepare_backend()
        token = secrets.token_urlsafe(32)
        env = os.environ.copy()
        env.pop("KARNA_TEST_DATABASE_URL", None)
        env["KARNA_LOCAL_CONTROL_TOKEN"] = token
        proc = self._new_process(
            [str(self.node), "src/server.js"], BACKEND,
            LOG_DIR / "backend.stdout.log", LOG_DIR / "backend.stderr.log", env,
        )
        self.backend, self.backend_token = proc, token
        self._save_state()
        self.log(f"Backend started as verified PID {proc.pid}.")
        try:
            self._wait_ready("Backend", proc, ready_url, 60)
        except Exception:
            self._stop_process("backend")
            raise

    def start_frontend(self):
        if not self.node or not VITE_CLI.is_file():
            raise RuntimeError("Node.js or the existing Vite installation is missing.")
        ready_url = self.front_url
        if self.frontend and self.frontend.poll() is not None:
            self.frontend.close()
            self.frontend = None
            self.frontend_token = None
        if self.frontend and self.http_ok(ready_url):
            return
        if not self.frontend and self.http_ok(ready_url):
            self.frontend_external = True
            self.log("Using an already-responsive frontend owned by another launcher; it will not be stopped by this tray.")
            return
        if self.tcp_open(self.front_host, self.front_port):
            raise RuntimeError(f"Frontend port {self.front_port} is occupied by a service that did not return the app; it was left untouched.")

        self._log_process("frontend-build", [self.node, str(VITE_CLI), "build"], FRONTEND, 120)
        token = secrets.token_urlsafe(32)
        env = os.environ.copy()
        env["KARNA_LOCAL_CONTROL_TOKEN"] = token
        proc = self._new_process(
            [self.node, str(VITE_CLI), "preview", "--host", self.front_host, "--port", str(self.front_port), "--strictPort"],
            FRONTEND, LOG_DIR / "frontend.stdout.log", LOG_DIR / "frontend.stderr.log", env,
        )
        self.frontend, self.frontend_token = proc, token
        self._save_state()
        self.log(f"Production frontend started as verified PID {proc.pid}.")
        try:
            self._wait_ready("Frontend", proc, ready_url, 45)
            if not self.http_ok(f"{self.front_url}/api/public/config", timeout=3):
                raise RuntimeError("Frontend is serving, but its /api proxy did not reach the backend.")
        except Exception:
            self._stop_process("frontend")
            raise

    def _read_trade_state(self):
        if not self.node:
            raise RuntimeError("Node.js is missing; no service was stopped.")
        try:
            result = self._log_process(
                "trade-state", [str(self.node), "src/scripts/tray-state.js"], BACKEND, 15
            )
        except Exception as exc:
            raise RuntimeError(
                "Could not verify open Paper/Live positions because PostgreSQL or the trade-state check "
                "did not respond. No service was stopped; check the PostgreSQL and trade-state logs."
            ) from exc
        try:
            return json.loads(result.stdout)
        except Exception as exc:
            raise RuntimeError("Could not parse trade state; no service was stopped.") from exc

    def _check_live_clear(self):
        state = self._read_trade_state()
        count = int(state.get("live_open_positions", 0))
        if count:
            raise RuntimeError(f"Action blocked: {count} Live position(s) are open. The tray will not interrupt Live monitoring.")
        return state

    def _confirm_paper_pause(self, state, operation: str) -> bool:
        count = int(state.get("paper_open_positions", 0))
        if not count:
            return True
        message = f"{count} Paper position(s) are open. {operation} pauses backend monitoring until services restart. Continue?"
        result = user32.MessageBoxW(self.hwnd, message, "K.A.R.N.A. · Paper position warning", 0x4 | 0x30 | 0x1000)
        return result == 6

    def _stop_process(self, service: str):
        proc = self.backend if service == "backend" else self.frontend
        token = self.backend_token if service == "backend" else self.frontend_token
        if not proc:
            return
        if proc.poll() is not None:
            proc.close()
        else:
            base_url = self.api_url if service == "backend" else self.front_url
            endpoint = f"{base_url}/api/local/shutdown" if service == "backend" else f"{base_url}/__karna/shutdown"
            header_name = "X-Karna-Local-Token"
            try:
                request = urllib.request.Request(endpoint, method="POST", headers={header_name: token or ""})
                with LOCAL_HTTP.open(request, timeout=4):
                    pass
            except Exception as exc:
                self.log(f"Graceful {service} shutdown endpoint did not respond ({type(exc).__name__}).")
            if not proc.wait(25 if service == "backend" else 12):
                self.log(f"Graceful {service} shutdown timed out; terminating only verified owned PID {proc.pid}.")
                proc.terminate()
                proc.wait(5)
            if proc.poll() is None:
                raise RuntimeError(f"Owned {service} PID {proc.pid} could not be stopped.")
            proc.close()
        if service == "backend":
            self.backend, self.backend_token = None, None
        else:
            self.frontend, self.frontend_token = None, None
        self._save_state()
        self.log(f"Owned {service} PID {proc.pid} stopped.")

    def stop_all(self, confirm_paper=True):
        state = self._check_live_clear()
        if confirm_paper and not self._confirm_paper_pause(state, "Stopping services"):
            return False
        self._stop_process("frontend")
        self._stop_process("backend")
        external = []
        if self.frontend_external and self.http_ok(self.front_url):
            external.append("frontend")
        if self.backend_external and self.http_ok(f"{self.api_url}/api/ready"):
            external.append("backend")
        self.frontend_external = self.backend_external = False
        self.failed = False
        self.log("Stop complete; external services were left running." if external else "Owned services stopped.")
        return True

    def start_all(self):
        self.start_backend()
        self.start_frontend()
        self.failed = False
        self._show_icon()
        self.log("Backend and frontend are ready; notification-area icon shown.")
        self._toast("K.A.R.N.A.", "Application started. Backend and frontend are ready.")

    def restart_backend(self):
        state = self._check_live_clear()
        if not self._confirm_paper_pause(state, "Restarting the backend"):
            return
        if self.backend_external:
            raise RuntimeError("Backend is owned by another launcher and was left running. Stop it from that launcher before restarting here.")
        self._stop_process("backend")
        self.start_backend()

    def restart_frontend(self):
        if self.frontend_external:
            raise RuntimeError("Frontend is owned by another launcher and was left running. Stop it from that launcher before restarting here.")
        self._stop_process("frontend")
        self.start_frontend()

    def restart_all(self):
        state = self._check_live_clear()
        if not self._confirm_paper_pause(state, "Restarting all services"):
            return
        if self.backend_external or self.frontend_external:
            raise RuntimeError("One or more services belong to another launcher; they were left running.")
        self._stop_process("frontend")
        self._stop_process("backend")
        self.start_all()

    def open_app(self):
        if not self.http_ok(f"{self.api_url}/api/ready") or not self.http_ok(self.front_url):
            self.notify_user("K.A.R.N.A.", "Services are not ready. Choose Start Services first.", NIIF_WARNING)
            return
        webbrowser.open(self.front_url)

    def startup_command(self):
        return f'"{sys.executable}" "{Path(__file__).resolve()}"'

    def _get_startup(self):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_QUERY_VALUE) as key:
                return winreg.QueryValueEx(key, RUN_VALUE)[0]
        except FileNotFoundError:
            return None
        except PermissionError as exc:
            # Sign-in registration is optional. A locked-down Run key must not
            # prevent the tray controller and its managed services from starting.
            self.log(
                "Windows sign-in startup key is not readable; leaving its value unchanged "
                f"({type(exc).__name__})."
            )
            return None

    def _set_startup(self, command: str | None):
        try:
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
                if command is None:
                    try:
                        winreg.DeleteValue(key, RUN_VALUE)
                    except FileNotFoundError:
                        pass
                else:
                    winreg.SetValueEx(key, RUN_VALUE, 0, winreg.REG_SZ, command)
        except PermissionError as exc:
            raise RuntimeError(
                "Windows sign-in startup settings are not writable; K.A.R.N.A. services can still run."
            ) from exc

    def migrate_startup(self):
        current = self._get_startup()
        if current and "start-tray.ps1" in current.lower():
            self._set_startup(self.startup_command())
            self.log("Migrated sign-in startup from the PowerShell wrapper to pythonw.")

    def toggle_startup(self):
        current = self._get_startup()
        if current:
            self._set_startup(None)
            self.notify_user("K.A.R.N.A.", "Automatic startup is disabled.")
            self.log("Windows sign-in auto-start disabled.")
        else:
            self._set_startup(self.startup_command())
            self.notify_user("K.A.R.N.A.", "Automatic startup is enabled for this Windows user.")
            self.log("Windows sign-in auto-start enabled for the current user.")

    def uninstall(self):
        result = user32.MessageBoxW(
            self.hwnd,
            "Remove K.A.R.N.A. from Windows sign-in startup and stop its managed services? Database, configuration, logs, and project files will be kept.",
            "K.A.R.N.A. tray uninstall", 0x4 | 0x30 | 0x1000,
        )
        if result != 6:
            return
        if self.stop_all(True):
            self._set_startup(None)
            self.log("Tray startup registration removed; project data and configuration preserved.")

    def exit_controller(self):
        if self.stop_all(True):
            self.log("Controller exiting after managed services stopped.")
            user32.PostMessageW(self.hwnd, WM_CLOSE, 0, 0)

    def _with_action(self, name: str, function):
        if not self.action_lock.acquire(blocking=False):
            return
        self.action_busy = True
        self.update_icon()

        def work():
            try:
                self.log(f"Action started: {name}.")
                function()
                self.log(f"Action completed: {name}.")
            except Exception as exc:
                self.failed = True
                self.log(f"Action failed ({name}): {type(exc).__name__}: {exc}")
                if name == "Startup" and not self.icon_added:
                    for service in ("frontend", "backend"):
                        try:
                            self._stop_process(service)
                        except Exception as stop_exc:
                            self.log(f"Startup cleanup could not stop {service} ({type(stop_exc).__name__}).")
                    try:
                        self._startup_failure_alert(
                            f"K.A.R.N.A. could not start.\n\n{exc}\n\n"
                            f"See {LOG_DIR / 'controller.log'} for details."
                        )
                    except Exception as alert_exc:
                        self.log(f"Startup error alert failed ({type(alert_exc).__name__}).")
                    user32.PostMessageW(self.hwnd, WM_CLOSE, 0, 0)
                else:
                    self.notify_user("K.A.R.N.A. action failed", str(exc), NIIF_ERROR)
            finally:
                self.action_busy = False
                self.action_lock.release()
                self.update_icon()
                self._save_state()

        threading.Thread(target=work, name=f"karna-tray-{name}", daemon=True).start()

    def dispatch(self, command: int):
        actions = {
            CMD_OPEN: ("Open K.A.R.N.A.", self.open_app),
            CMD_START: ("Start Services", self.start_all),
            CMD_RESTART_FRONTEND: ("Restart Frontend", self.restart_frontend),
            CMD_RESTART_BACKEND: ("Restart Backend", self.restart_backend),
            CMD_RESTART_ALL: ("Restart All Services", self.restart_all),
            CMD_STOP: ("Stop Services", lambda: self.stop_all(True)),
            CMD_STARTUP: ("Toggle Startup", self.toggle_startup),
            CMD_UNINSTALL: ("Uninstall Startup", self.uninstall),
            CMD_EXIT: ("Exit Controller", self.exit_controller),
        }
        if command in actions:
            name, action = actions[command]
            self._with_action(name, action)

    def _window_proc(self, hwnd, message, wparam, lparam):
        try:
            if message == WM_TRAY:
                event = int(lparam) & 0xFFFF
                if event in (WM_RBUTTONUP, WM_CONTEXTMENU):
                    self.show_menu()
                elif event == WM_LBUTTONDBLCLK:
                    self.dispatch(CMD_OPEN)
                return 0
            if message == WM_COMMAND:
                self.dispatch(int(wparam) & 0xFFFF)
                return 0
            if message == WM_TIMER:
                if int(wparam) == 2:
                    threading.Thread(
                        target=self._poll_notifications,
                        name="karna-tray-notifications",
                        daemon=True,
                    ).start()
                else:
                    self.update_icon()
                return 0
            if message == WM_CLOSE:
                with self.icon_lock:
                    if self.icon_added:
                        shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(self.notify))
                        self.icon_added = False
                        self.log("Notification-area icon removed.")
                if self.tray_icon:
                    user32.DestroyIcon(self.tray_icon)
                    self.tray_icon = None

                user32.DestroyWindow(hwnd)
                return 0
            if message == WM_DESTROY:
                user32.PostQuitMessage(0)
                return 0
        except Exception as exc:
            self.log(f"Tray window event failed ({type(exc).__name__}).")
        return user32.DefWindowProcW(hwnd, message, wparam, lparam)

    def _append_menu(self, menu, command, label, disabled=False):
        flags = MF_STRING | (MF_GRAYED if disabled else 0)
        user32.AppendMenuW(menu, flags, command, label)

    def show_menu(self):
        menu = user32.CreatePopupMenu()
        busy = self.action_busy
        self._append_menu(menu, CMD_OPEN, "Open K.A.R.N.A.", busy)
        self._append_menu(menu, CMD_START, "Start Services", busy)
        self._append_menu(menu, CMD_RESTART_FRONTEND, "Restart Frontend", busy)
        self._append_menu(menu, CMD_RESTART_BACKEND, "Restart Backend", busy)
        self._append_menu(menu, CMD_RESTART_ALL, "Restart All Services", busy)
        self._append_menu(menu, CMD_STOP, "Stop Services", busy)
        user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
        startup_label = "Disable Start with Windows" if self._get_startup() else "Enable Start with Windows"
        self._append_menu(menu, CMD_STARTUP, startup_label, busy)
        self._append_menu(menu, CMD_UNINSTALL, "Uninstall K.A.R.N.A. tray startup", busy)
        user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
        self._append_menu(menu, CMD_EXIT, "Exit", busy)
        point = Point()
        user32.GetCursorPos(ctypes.byref(point))
        user32.SetForegroundWindow(self.hwnd)
        choice = user32.TrackPopupMenuEx(menu, TPM_RIGHTBUTTON | TPM_RETURNCMD, point.x, point.y, self.hwnd, None)
        user32.PostMessageW(self.hwnd, WM_NULL, 0, 0)
        user32.DestroyMenu(menu)
        if choice:
            self.dispatch(int(choice))

    def notify_user(self, title: str, message: str, flags: int = NIIF_INFO) -> bool:
        if not self.icon_added:
            self.log(f"Notification ({title}): {message}")
            return False
        with self.icon_lock:
            self.notify.hIcon = self.tray_icon
            self.notify.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_INFO
            self.notify.szTip = TRAY_TIP
            self.notify.szInfoTitle = title[:63]
            self.notify.szInfo = message[:255]
            self.notify.dwInfoFlags = flags
            shown = bool(shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(self.notify)))
        return shown

    def _load_tray_icon(self, size: int | None = None):
        if not ICON_FILE.is_file():
            raise RuntimeError(f"K.A.R.N.A. icon is missing: {ICON_FILE}")
        size = size or user32.GetSystemMetrics(SM_CXSMICON) or 16
        icon = user32.LoadImageW(
            None, str(ICON_FILE), IMAGE_ICON, size, size, LR_LOADFROMFILE
        )
        if not icon:
            raise RuntimeError(f"Windows could not load the K.A.R.N.A. icon: {ICON_FILE}")
        return icon

    def _register_toast_identity(self):
        """Make the logo and name the identity of Windows 10/11 toasts."""
        try:
            with winreg.CreateKey(
                winreg.HKEY_CURRENT_USER,
                rf"Software\Classes\AppUserModelId\{TOAST_AUMID}",
            ) as key:
                winreg.SetValueEx(key, "DisplayName", 0, winreg.REG_SZ, "K.A.R.N.A.")
                winreg.SetValueEx(key, "IconUri", 0, winreg.REG_SZ, str(ICON_FILE))
                winreg.SetValueEx(key, "IconBackgroundColor", 0, winreg.REG_SZ, "FF041118")
        except OSError as exc:
            self.log(f"Toast app identity is not registered ({type(exc).__name__}).")

    def _toast(self, title: str, message: str) -> bool:
        """Show a Windows toast under the registered K.A.R.N.A. identity."""
        if not POWERSHELL or not TOAST_SCRIPT.is_file():
            return False
        with self.toast_lock:
            try:
                result = subprocess.run(
                    [
                        str(POWERSHELL), "-NoProfile", "-NonInteractive",
                        "-ExecutionPolicy", "Bypass", "-File", str(TOAST_SCRIPT),
                        "-Title", title[:120], "-Body", message[:400],
                    ],
                    cwd=str(ROOT), stdin=subprocess.DEVNULL,
                    capture_output=True, text=True, encoding="utf-8",
                    errors="replace", timeout=20, creationflags=CREATE_NO_WINDOW,
                )
            except Exception as exc:  # noqa: BLE001 - notifications must not crash the tray
                self.log(f"Windows toast failed ({type(exc).__name__}).")
                return False
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "").strip()[-300:]
            self.log(f"Windows toast failed with code {result.returncode}: {detail}")
            return False
        self.last_toast_at = time.monotonic()
        return True

    def _show_icon(self):
        """Add the brand icon only after the services are ready."""
        if self.icon_added:
            return
        if not self.tray_icon:
            self.tray_icon = self._load_tray_icon()
        with self.icon_lock:
            self.notify.hIcon = self.tray_icon
            self.notify.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
            self.notify.szTip = TRAY_TIP
            if not shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(self.notify)):
                raise RuntimeError("Windows did not accept the K.A.R.N.A. notification-area icon.")
            self.icon_added = True
            self.notify.timeout_version.uVersion = NOTIFYICON_VERSION_4
            shell32.Shell_NotifyIconW(NIM_SETVERSION, ctypes.byref(self.notify))
        user32.SetTimer(self.hwnd, 1, 2500, None)
        user32.SetTimer(self.hwnd, 2, 5000, None)
        self.log(f"Notification-area icon added from {ICON_FILE}.")
        threading.Thread(
            target=self._poll_notifications, name="karna-tray-notifications", daemon=True
        ).start()

    def update_icon(self):
        if not self.icon_added:
            return
        if self.http_ok(f"{self.api_url}/api/ready") and self.http_ok(self.front_url):
            self.failed = False
        with self.icon_lock:
            self.notify.hIcon = self.tray_icon
            self.notify.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
            self.notify.szTip = TRAY_TIP
            shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(self.notify))

    def _startup_failure_alert(self, message: str):
        """Raise a branded error toast and a dialog. No tray icon is added."""
        self._toast(
            "K.A.R.N.A. startup failed",
            "K.A.R.N.A. did not start. See the tray controller log for details.",
        )
        user32.MessageBoxW(None, message, "K.A.R.N.A. startup failed", 0x10)

    def _notification_is_stale(self, value, now: datetime) -> bool:
        if not value:
            return False
        try:
            stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            return False
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
        return (now - stamp).total_seconds() > 600

    def _ack_notifications(self, ids: list[int]) -> None:
        if not ids or not self.backend_token:
            return
        body = json.dumps({"ids": ids[:100]}).encode("utf-8")
        request = urllib.request.Request(
            f"{self.api_url}/api/local/notifications/ack",
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-Karna-Local-Token": self.backend_token,
            },
        )
        try:
            with LOCAL_HTTP.open(request, timeout=2):
                pass
        except Exception as exc:  # noqa: BLE001 - keep the id so a retry cannot duplicate
            self.log(f"Notification acknowledgement deferred ({type(exc).__name__}).")

    def _poll_notifications(self):
        """Show queued backend events as Windows toasts. Never blocks the UI thread."""
        token = self.backend_token
        if not token or not self.icon_added:
            return
        # One balloon at a time: a second NIM_MODIFY would replace the first.
        if time.monotonic() - self.last_toast_at < 8:
            return
        if not self.notification_lock.acquire(blocking=False):
            return
        try:
            request = urllib.request.Request(
                f"{self.api_url}/api/local/notifications?limit=20",
                headers={"X-Karna-Local-Token": token},
            )
            try:
                with LOCAL_HTTP.open(request, timeout=2) as response:
                    data = json.loads(response.read().decode("utf-8"))
            except Exception as exc:  # noqa: BLE001 - keep the queue intact
                if not self.notification_warned:
                    self.notification_warned = True
                    self.log(
                        "Local notification channel is unavailable; events stay queued "
                        f"({type(exc).__name__})."
                    )
                return
            self.notification_warned = False
            items = data.get("notifications") or []
            now = datetime.now(timezone.utc)
            fresh: list[dict] = []
            ack_ids: list[int] = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                try:
                    notification_id = int(item.get("id"))
                except (TypeError, ValueError):
                    continue
                if notification_id in self.notification_seen:
                    ack_ids.append(notification_id)
                    continue
                if self._notification_is_stale(item.get("ts"), now):
                    self.notification_seen[notification_id] = True
                    ack_ids.append(notification_id)
                    continue
                fresh.append(item)
            # Never flood the operator after a long outage: show the newest
            # events, one per cycle, and acknowledge the rest silently.
            if len(fresh) > 3:
                for item in fresh[:-3]:
                    notification_id = int(item["id"])
                    self.notification_seen[notification_id] = True
                    ack_ids.append(notification_id)
                fresh = fresh[-3:]
            if len(fresh) > 1:
                fresh = fresh[:1]
            for item in fresh:
                notification_id = int(item["id"])
                level = str(item.get("level") or "info")
                flags = NIIF_ERROR if level == "error" else NIIF_WARNING if level == "warning" else NIIF_INFO
                title = item.get("title") or "K.A.R.N.A."
                body = item.get("body") or ""
                if not self._toast(title, body):
                    self.notify_user(title, body, flags)
                self.notification_seen[notification_id] = True
                ack_ids.append(notification_id)
            while len(self.notification_seen) > 500:
                self.notification_seen.pop(next(iter(self.notification_seen)))
            if ack_ids:
                self._ack_notifications(sorted(set(ack_ids)))
        except Exception as exc:  # noqa: BLE001 - the tray must not die
            self.log(f"Notification poll failed ({type(exc).__name__}).")
        finally:
            self.notification_lock.release()

    def _restore_processes(self):
        self._restore_owned()
        if self.backend and not self.http_ok(f"{self.api_url}/api/ready"):
            self.log("Prior backend PID is verified but API is not ready; it will not be replaced automatically.")
        if self.frontend and not self.http_ok(self.front_url):
            self.log("Prior frontend PID is verified but UI is not ready; it will not be replaced automatically.")

    def _register_window(self):
        instance = kernel32.GetModuleHandleW(None)
        window_class = WndClass()
        window_class.lpfnWndProc = self.window_proc
        window_class.hInstance = instance
        window_class.lpszClassName = self.class_name
        if not user32.RegisterClassW(ctypes.byref(window_class)):
            raise ctypes.WinError()
        user32.CreateWindowExW.restype = wintypes.HWND
        self.hwnd = user32.CreateWindowExW(
            0, self.class_name, "K.A.R.N.A. Tray Controller", 0,
            0, 0, 0, 0, None, None, instance, None,
        )
        if not self.hwnd:
            raise ctypes.WinError()
        self.notify.cbSize = ctypes.sizeof(NotifyIconData)
        self.notify.hWnd = self.hwnd
        self.notify.uID = 1
        self.notify.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
        self.notify.uCallbackMessage = WM_TRAY
        self.notify.hIcon = None
        self.notify.szTip = TRAY_TIP

    def _acquire_mutex(self) -> bool:
        self.mutex = kernel32.CreateMutexW(None, True, "Local\\KARNA.SystemTray.Controller")
        if not self.mutex:
            raise ctypes.WinError()
        if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
            kernel32.CloseHandle(self.mutex)
            self.mutex = None
            return False
        return True

    def _save_owned(self, service: str, process: ManagedProcess | None, token: str | None):
        if service == "backend":
            self.backend, self.backend_token = process, token
        else:
            self.frontend, self.frontend_token = process, token

    def run(self):
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        if not self._acquire_mutex():
            return
        self.log("Pythonw tray controller started.")
        self.migrate_startup()
        self._restore_processes()
        self._register_window()
        self.tray_icon = self._load_tray_icon()
        self._register_toast_identity()
        threading.Thread(target=self._startup_work, name="karna-tray-startup", daemon=True).start()
        message = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(message))
            user32.DispatchMessageW(ctypes.byref(message))
        if self.mutex:
            kernel32.ReleaseMutex(self.mutex)
            kernel32.CloseHandle(self.mutex)
            self.mutex = None

    def _startup_work(self):
        self._with_action("Startup", self.start_all)


def _as_text(value) -> str:
    if value is None:
        return ""
    return value.decode("utf-8", errors="replace") if isinstance(value, bytes) else str(value)


_single_instance_handle = None


def _claim_single_instance() -> bool:
    """Refuse to start a second tray controller.

    Two controllers would each start their own services or adopt the first
    controller's services and then fight over restarts. The named mutex is
    released automatically when the owning process exits.
    """
    global _single_instance_handle
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.CreateMutexW(None, False, "Local\\KARNA.Tray.Controller")
    if not handle:
        return False
    _single_instance_handle = handle
    return kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS


def main():
    if os.name != "nt":
        return
    if not _claim_single_instance():
        return
    controller = None
    try:
        controller = KarnaTray()
        controller.run()
    except Exception as exc:
        if controller is not None:
            controller.log(f"Fatal controller error ({type(exc).__name__}): {exc}")
        user32.MessageBoxW(None, str(exc), "K.A.R.N.A. tray controller", 0x10)


if __name__ == "__main__":
    main()
