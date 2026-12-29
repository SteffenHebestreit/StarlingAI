# Mouse, keyboard and windows for the StarlingAI app. It reads one request per line from its input and
# answers each with one line (src/input/windows.mjs), and ends with the app: its input closes then.
# Nothing here decides what may be done, that is checked before a request gets here.
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class StarlingInput
{
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int command);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder info, int length, out int needed);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int length, out int needed);

    const uint MOUSE = 0, KEYBOARD = 1;
    const uint KEY_EXTENDED = 1, KEY_UP = 2, KEY_UNICODE = 4;
    static readonly HashSet<string> buttonsDown = new HashSet<string>();
    static readonly HashSet<ushort> keysDown = new HashSet<ushort>();
    // Those of the block between letters and digits, the arrows, the Windows and menu keys.
    static readonly HashSet<int> extended = new HashSet<int>(new int[] { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D });

    static string Encode(string text) { return "=" + Convert.ToBase64String(Encoding.UTF8.GetBytes(text)); }
    static string Decode(string text) { return Encoding.UTF8.GetString(Convert.FromBase64String(text)); }

    public static int InputSize() { return Marshal.SizeOf(typeof(INPUT)); }

    static void Send(List<INPUT> inputs)
    {
        if (inputs.Count == 0) return;
        INPUT[] all = inputs.ToArray();
        uint sent = SendInput((uint)all.Length, all, InputSize());
        if (sent != all.Length) throw new Exception("Windows took " + sent + " of " + all.Length + " inputs (error " + Marshal.GetLastWin32Error() + ")");
    }

    static INPUT Key(ushort vk, ushort scan, uint flags)
    {
        INPUT input = new INPUT();
        input.type = KEYBOARD;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = scan;
        input.u.ki.dwFlags = flags;
        return input;
    }

    static INPUT Mouse(uint flags, int data)
    {
        INPUT input = new INPUT();
        input.type = MOUSE;
        input.u.mi.dwFlags = flags;
        input.u.mi.mouseData = data;
        return input;
    }

    static void PressKey(ushort vk, bool down)
    {
        uint flags = (extended.Contains(vk) ? KEY_EXTENDED : 0) | (down ? 0 : KEY_UP);
        if (down) keysDown.Add(vk); else keysDown.Remove(vk);
        Send(new List<INPUT> { Key(vk, 0, flags) });
    }

    static void PressButton(string button, bool down)
    {
        // For a left-handed mouse Windows swaps the two: "left" is the one that clicks.
        if (button != "middle" && GetSystemMetrics(23) != 0) button = button == "left" ? "right" : "left";
        uint flag = button == "left" ? (down ? 0x2u : 0x4u) : button == "right" ? (down ? 0x8u : 0x10u) : (down ? 0x20u : 0x40u);
        if (down) buttonsDown.Add(button); else buttonsDown.Remove(button);
        Send(new List<INPUT> { Mouse(flag, 0) });
    }

    static void TypeText(string text)
    {
        List<INPUT> inputs = new List<INPUT>();
        foreach (char c in text)
        {
            if (c == '\n' || c == '\t')
            {
                ushort vk = c == '\n' ? (ushort)0x0D : (ushort)0x09;
                inputs.Add(Key(vk, 0, 0));
                inputs.Add(Key(vk, 0, KEY_UP));
            }
            else if (c >= ' ')
            {
                inputs.Add(Key(0, c, KEY_UNICODE));
                inputs.Add(Key(0, c, KEY_UNICODE | KEY_UP));
            }
        }
        Send(inputs);
    }

    static void Release()
    {
        foreach (string button in new List<string>(buttonsDown))
        {
            buttonsDown.Remove(button);
            Send(new List<INPUT> { Mouse(button == "left" ? 0x4u : button == "right" ? 0x10u : 0x40u, 0) });
        }
        foreach (ushort vk in new List<ushort>(keysDown)) PressKey(vk, false);
    }

    // The desktop that has the keyboard now: another one than "Default" is the lock screen or a question of Windows for an administrator.
    static string InputDesktop()
    {
        IntPtr desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return "";
        StringBuilder name = new StringBuilder(256);
        int needed;
        GetUserObjectInformationW(desktop, 2, name, name.Capacity * 2, out needed);
        CloseDesktop(desktop);
        return name.ToString();
    }

    // Whether the process has more rights than this one: Windows drops what is typed into its windows without a word.
    static bool Elevated(uint processId)
    {
        IntPtr process = OpenProcess(0x1000, false, processId);
        if (process == IntPtr.Zero) return true;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, 0x8, out token)) return true;
            try
            {
                int value, needed;
                return GetTokenInformation(token, 20, out value, 4, out needed) && value != 0;
            }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(process); }
    }

    static bool SelfElevated()
    {
        using (Process self = Process.GetCurrentProcess()) return Elevated((uint)self.Id);
    }

    static string Describe(IntPtr hWnd, IntPtr foreground, bool selfElevated)
    {
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        string process = "";
        try { using (Process owner = Process.GetProcessById((int)processId)) process = owner.ProcessName; } catch (Exception) { }
        StringBuilder title = new StringBuilder(1024), name = new StringBuilder(256);
        GetWindowTextW(hWnd, title, title.Capacity);
        GetClassNameW(hWnd, name, name.Capacity);
        RECT rect;
        // As it is seen: the plain rectangle has an invisible border around it.
        if (DwmGetWindowAttribute(hWnd, 9, out rect, 16) != 0) GetWindowRect(hWnd, out rect);
        return string.Join(",", new string[] {
            hWnd.ToInt64().ToString(), processId.ToString(), Encode(process), Encode(name.ToString()), Encode(title.ToString()),
            rect.Left.ToString(), rect.Top.ToString(), (rect.Right - rect.Left).ToString(), (rect.Bottom - rect.Top).ToString(),
            hWnd == foreground ? "1" : "0", !selfElevated && Elevated(processId) ? "1" : "0"
        });
    }

    static string Windows(bool selfElevated)
    {
        IntPtr foreground = GetForegroundWindow();
        List<string> found = new List<string>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            int cloaked;
            // Visible or minimized, with a title, and not one of the windows Windows keeps hidden for apps that sleep.
            if (IsWindowVisible(hWnd) && (DwmGetWindowAttribute(hWnd, 14, out cloaked, 4) != 0 || cloaked == 0))
            {
                StringBuilder title = new StringBuilder(8);
                if (GetWindowTextW(hWnd, title, title.Capacity) > 0 && found.Count < 100) found.Add(Describe(hWnd, foreground, selfElevated));
            }
            return true;
        }, IntPtr.Zero);
        return string.Join(" ", found.ToArray());
    }

    static void Focus(IntPtr hWnd)
    {
        if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
        if (!SetForegroundWindow(hWnd) || GetForegroundWindow() != hWnd)
        {
            // Windows gives the front only to who was typed into last. A tap on Alt counts as that.
            PressKey(0x12, true);
            PressKey(0x12, false);
            SetForegroundWindow(hWnd);
        }
        for (int n = 0; n < 20 && GetForegroundWindow() != hWnd; n++) System.Threading.Thread.Sleep(25);
        if (GetForegroundWindow() != hWnd) throw new Exception("Windows did not bring the window to the front");
    }

    static string Handle(string[] words, bool selfElevated)
    {
        switch (words[1])
        {
            case "desktop": return Encode(InputDesktop());
            case "at":
            {
                POINT point = new POINT();
                point.X = int.Parse(words[2]);
                point.Y = int.Parse(words[3]);
                IntPtr hWnd = GetAncestor(WindowFromPoint(point), 2);
                return hWnd == IntPtr.Zero ? "" : Describe(hWnd, GetForegroundWindow(), selfElevated);
            }
            case "active":
            {
                IntPtr hWnd = GetForegroundWindow();
                return hWnd == IntPtr.Zero ? "" : Describe(hWnd, hWnd, selfElevated);
            }
            case "windows": return Windows(selfElevated);
            case "focus": Focus(new IntPtr(long.Parse(words[2]))); return "";
            case "move":
                if (!SetCursorPos(int.Parse(words[2]), int.Parse(words[3]))) throw new Exception("Windows did not move the pointer (error " + Marshal.GetLastWin32Error() + ")");
                return "";
            case "button": PressButton(words[2], words[3] == "down"); return "";
            case "wheel": Send(new List<INPUT> { Mouse(words[2] == "vertical" ? 0x800u : 0x1000u, int.Parse(words[3]) * 120) }); return "";
            case "text": TypeText(Decode(words[2])); return "";
            case "key": PressKey(ushort.Parse(words[2]), words[3] == "down"); return "";
            case "release": Release(); return "";
            case "size": return InputSize().ToString();
            default: throw new Exception("unknown request " + words[1]);
        }
    }

    public static void Run()
    {
        // Every coordinate here is one of the screen's own pixels, on each display whatever its scale.
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        bool selfElevated = SelfElevated();
        Console.Out.WriteLine("0 ok");
        Console.Out.Flush();
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            string[] words = line.Split(' ');
            if (words.Length < 2) continue;
            string answer;
            try { answer = " ok " + Handle(words, selfElevated); }
            catch (Exception error) { answer = " error " + Encode(error.Message); }
            Console.Out.WriteLine(words[0] + answer);
            Console.Out.Flush();
        }
        try { Release(); } catch (Exception) { }
    }
}
'@
Add-Type -TypeDefinition $source
[StarlingInput]::Run()
