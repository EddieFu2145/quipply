import { spawn } from 'node:child_process';

/**
 * Put one of the app's Chrome windows above every other window, with focus (Windows only).
 *
 * Windows won't let a background program take the foreground, so a form window opened while you're in your browser
 * lands behind it. This runs a short PowerShell script (built in, no dependency) that finds the Chrome window by its
 * process and title, pins it on top for a moment (so it's drawn above everything even if focus is refused), unpins
 * it, then attaches to the foreground thread to hand it focus. It changes only window order and focus: no keys or
 * clicks are sent to any window.
 *
 * Inputs reach the script as environment variables, never pasted into the script text.
 */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class QuipplyRaise {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  public static IntPtr Find(uint pid, string title) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, p) => {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (wp != pid || !IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      var t = sb.ToString();
      if (t.Length == 0) return true;
      if (title.Length == 0 || t.StartsWith(title)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool Raise(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    IntPtr TOP = new IntPtr(-1), NOTOP = new IntPtr(-2);
    uint flags = 0x0001 | 0x0002 | 0x0040; // no move, no size, show
    SetWindowPos(h, TOP, 0, 0, 0, 0, flags);
    SetWindowPos(h, NOTOP, 0, 0, 0, 0, flags);
    uint ignored;
    uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out ignored);
    uint me = GetCurrentThreadId();
    bool attached = fg != me && AttachThreadInput(me, fg, true);
    BringWindowToTop(h);
    bool ok = SetForegroundWindow(h);
    if (attached) AttachThreadInput(me, fg, false);
    return ok;
  }
}
"@
$h = [QuipplyRaise]::Find([uint32]$env:QUIPPLY_RAISE_PID, [string]$env:QUIPPLY_RAISE_TITLE)
if ($h -eq [IntPtr]::Zero) { Write-Output 'notfound'; exit 0 }
if ([QuipplyRaise]::Raise($h)) { Write-Output 'focused' } else { Write-Output 'ontop' }
`;

export type RaiseResult = 'focused' | 'ontop' | 'notfound' | 'unsupported' | 'error';

/** Raise the window of Chrome process `pid` whose title starts with `title` (the active tab's title). */
export function raiseWindow(pid: number | undefined, title: string, timeoutMs = 8000): Promise<RaiseResult> {
  if (process.platform !== 'win32' || !pid) return Promise.resolve('unsupported');
  return new Promise((resolve) => {
    // -EncodedCommand (UTF-16LE base64): '-Command -' reads stdin line by line, which breaks the multi-line C# block.
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      env: { ...process.env, QUIPPLY_RAISE_PID: String(pid), QUIPPLY_RAISE_TITLE: title },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    const timer = setTimeout(() => {
      ps.kill();
      resolve('error');
    }, timeoutMs);
    ps.stdout.on('data', (d: Buffer) => (out += d.toString()));
    ps.on('error', () => {
      clearTimeout(timer);
      resolve('error');
    });
    ps.on('close', () => {
      clearTimeout(timer);
      const r = out.trim().split(/\r?\n/).pop() ?? '';
      resolve(r === 'focused' || r === 'ontop' || r === 'notfound' ? r : 'error');
    });
  });
}
