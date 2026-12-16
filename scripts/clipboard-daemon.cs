// Windows clipboard host for pi-clipboard.
//
// Compiled on first use by csc.exe (shipped with .NET Framework 4, present on
// every Windows 10/11 install) and cached next to the user's temp directory.
// It speaks the same line protocol as clipboard-daemon.ps1, which stays as the
// fallback for machines where the compiler is missing or refuses to run.
//
// ## Why this exists at all (measured)
//
// `powershell.exe` has a ~1.0-1.3 s startup floor before a single statement
// runs, and the WSL interop hop to reach it adds another 0.2-0.4 s. A compiled
// .NET Framework executable on the Windows system drive answers its first line
// in 0.33-0.53 s — the same protocol, no interpreter, no script file to read
// over the 9p share. The PowerShell daemon is kept because "compile a binary at
// runtime" can fail, and a paste that does not work at all is worse than a slow
// one.
//
// ## The clone-and-republish watcher
//
// WSLg bridges the Windows clipboard from the Linux side, but it puts the data
// on the Windows clipboard with the `CanIncludeInClipboardHistory` format set
// to 0 — Windows' own "keep this out of Win+V" flag. Measured after a plain
// `xsel --clipboard --input`: formats are
// `UnicodeText|CanIncludeInClipboardHistory|CanUploadToCloudClipboard` with the
// flag reading `00000000`, and the copy never appears in the history. A copy
// made by a Windows process (`Set-Clipboard`, `clip.exe`) has no such format
// and is recorded normally.
//
// So anything copied in WSL — including everything pi copies with ctrl+x — is
// missing from Win+V even though the clipboard itself works. The fix is to let
// a *Windows* process re-publish the same content: same bytes, no exclusion
// flag, one line in the history. This process is already resident, and a
// clipboard-format listener makes it event-driven rather than a poll.
//
// The watcher only ever touches content that (a) is owned by the WSLg relay
// (`msrdc.exe`, measured) and (b) explicitly carries the exclusion flag. That
// deliberately leaves password managers and other applications that set the
// flag on purpose alone: overriding their choice would be a privacy bug, not a
// feature. It also never re-publishes content it already published, so a
// Windows->Linux->Windows echo settles after one extra change notification
// instead of ping-ponging.
//
// ## WinRT through reflection
//
// The clipboard history is WinRT-only. PowerShell 5.1 reaches it with type
// literals; a compiled host would normally need `Windows.winmd` plus the
// `System.Runtime` facade from a Windows SDK, and neither is guaranteed on a
// user machine. Reflection avoids the compile-time dependency completely: the
// same `AsTask` overload the PS script finds is found here, and every WinRT
// call is made through the projected runtime type. That keeps the compile line
// to `csc /r:System.Windows.Forms.dll /r:System.Drawing.dll`, which is the
// smallest possible set of assumptions.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class Program
{
    // ── protocol output ──────────────────────────────────────────────────
    //
    // One request per stdin line, exactly one response line each, payloads
    // UTF-8 base64 so a response can never contain a raw newline. The lock is
    // belt-and-braces: responses are only written from the main thread, but a
    // future command that answers from another thread must not interleave.
    private static readonly object OutputLock = new object();

    private static void Send(string line)
    {
        lock (OutputLock)
        {
            Console.Out.Write(line);
            Console.Out.Write('\n');
            Console.Out.Flush();
        }
    }

    private static string ToB64(string value)
    {
        if (value == null) value = string.Empty;
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(value));
    }

    private static void SendOk(string payload) { Send("OK " + ToB64(payload)); }
    private static void SendErr(string message) { Send("ERR " + ToB64(message)); }
    private static void SendUnavailable(string message) { Send("UNAVAILABLE " + ToB64(message)); }

    // ── entry point ──────────────────────────────────────────────────────

    [STAThread]
    private static void Main()
    {
        // UTF-8 both ways, and no BOM: the first line of the stream is READY,
        // and a byte-order mark would turn it into "\uFEFFREADY".
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.InputEncoding = new UTF8Encoding(false);
        }
        catch
        {
            // A redirected handle can reject an encoding change; the defaults
            // are still ASCII-compatible for our own framing.
        }

        // Fail fast, before announcing READY, if the desktop assemblies are
        // missing (Server Core). The paste path reports this as "bridge
        // unavailable", which is honest.
        try
        {
            Clipboard.ContainsText();
        }
        catch (Exception error)
        {
            SendErr("clipboard host cannot reach WinForms: " + error.Message);
            return;
        }

        if (Mirror.Enabled)
        {
            Mirror.Start();
        }

        Send("READY");

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;

            string command = line;
            string argument = string.Empty;
            int space = line.IndexOf(' ');
            if (space >= 0)
            {
                command = line.Substring(0, space);
                argument = line.Substring(space + 1);
            }

            try
            {
                switch (command)
                {
                    case "PING":
                        Send("PONG");
                        break;

                    // Everything a plain ctrl+v needs, in one round trip and in
                    // the order the user sees on screen: image, then files,
                    // then text.
                    case "PASTE":
                        {
                            string png = ReadClipboardImage();
                            if (png != null) { SendOk("image " + png); break; }

                            string[] files = ReadClipboardFiles();
                            if (files != null) { SendOk("files " + string.Join("\n", files)); break; }

                            if (Clipboard.ContainsText())
                            {
                                SendOk("text " + Clipboard.GetText());
                                break;
                            }
                            Send("NONE");
                            break;
                        }

                    case "IMAGE":
                        {
                            string png = ReadClipboardImage();
                            if (png == null) Send("NONE"); else SendOk(png);
                            break;
                        }

                    case "TEXT":
                        if (!Clipboard.ContainsText()) { Send("NONE"); break; }
                        SendOk(Clipboard.GetText());
                        break;

                    case "FILES":
                        {
                            string[] files = ReadClipboardFiles();
                            if (files == null) { Send("NONE"); break; }
                            SendOk(string.Join("\n", files));
                            break;
                        }

                    case "HISTORY":
                        SendOk(History.Describe());
                        break;

                    case "HISTORYPICK":
                        {
                            int index;
                            if (!int.TryParse(argument, out index))
                            {
                                SendErr("bad index: " + argument);
                                break;
                            }
                            Send(History.Restore(index));
                            break;
                        }

                    // Runtime switch for the watcher, so a setting can turn it
                    // off without restarting the process.
                    case "MIRROR":
                        Mirror.SetEnabled(string.Equals(argument.Trim(), "ON", StringComparison.OrdinalIgnoreCase));
                        SendOk(Mirror.Enabled ? "on" : "off");
                        break;

                    case "SHUTDOWN":
                        Mirror.Stop();
                        return;

                    default:
                        SendErr("unknown command: " + command);
                        break;
                }
            }
            catch (Exception error)
            {
                SendErr(error.GetType().Name + ": " + error.Message);
            }
        }

        Mirror.Stop();
    }

    // ── live clipboard ───────────────────────────────────────────────────

    private static string ReadClipboardImage()
    {
        if (!Clipboard.ContainsImage()) return null;
        using (Image image = Clipboard.GetImage())
        {
            if (image == null) return null;
            using (MemoryStream stream = new MemoryStream())
            {
                image.Save(stream, ImageFormat.Png);
                return Convert.ToBase64String(stream.ToArray());
            }
        }
    }

    private static string[] ReadClipboardFiles()
    {
        StringCollection files = Clipboard.GetFileDropList();
        if (files == null || files.Count == 0) return null;
        string[] paths = new string[files.Count];
        for (int index = 0; index < files.Count; index++) paths[index] = files[index];
        return paths;
    }

    // ── clipboard history (WinRT via reflection) ─────────────────────────

    private static class History
    {
        private static Type clipboardType;
        private static Type historyResultType;
        private static MethodInfo asTaskOpen;
        private static bool initialised;
        private static string failure;

        /// <summary>
        /// Resolve one WinRT projected type.
        ///
        /// The WinRT type name must be followed by its *contract* assembly and
        /// the `ContentType=WindowsRuntime` marker. Without the contract name
        /// the lookup fails with HRESULT 0x80131047 ("assembly name or codebase
        /// was invalid"), which reads like a corrupt install rather than a
        /// malformed name (measured with both forms).
        /// </summary>
        private static Type WinRt(string ns, string name)
        {
            string qualified = ns + "." + name + ", " + ns + ", ContentType=WindowsRuntime";
            Type type = Type.GetType(qualified, false);
            if (type == null) throw new InvalidOperationException("WinRT type not available: " + qualified);
            return type;
        }

        private static bool Ensure()
        {
            if (initialised)
            {
                if (failure != null) throw new InvalidOperationException(failure);
                return true;
            }
            initialised = true;
            try
            {
                // The same `AsTask(IAsyncOperation<T>)` overload PowerShell 5.1
                // has to look up by hand: it is the only bridge from WinRT to a
                // Task that can be waited on, and it has to be closed over T
                // per call.
                // The full assembly identity is required: a simple-name
                // `Assembly.Load("System.Runtime.WindowsRuntime")` fails with
                // FileNotFoundException even though the file sits next to
                // mscorlib, and the token every Windows Runtime example shows
                // (b03f5f7f11d50a3a) is not the one this assembly carries.
                // Measured: b77a5c561934e089 loads, both alternatives do not.
                Assembly windowsRuntime = Assembly.Load(
                    "System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089");
                Type extensions = windowsRuntime.GetType("System.WindowsRuntimeSystemExtensions", true);
                foreach (MethodInfo method in extensions.GetMethods())
                {
                    if (method.Name != "AsTask") continue;
                    ParameterInfo[] parameters = method.GetParameters();
                    if (parameters.Length != 1) continue;
                    if (parameters[0].ParameterType.Name != "IAsyncOperation`1") continue;
                    asTaskOpen = method;
                    break;
                }
                if (asTaskOpen == null) throw new InvalidOperationException("AsTask overload not found");

                clipboardType = WinRt("Windows.ApplicationModel.DataTransfer", "Clipboard");
                historyResultType = WinRt("Windows.ApplicationModel.DataTransfer", "ClipboardHistoryItemsResult");
            }
            catch (Exception error)
            {
                failure = error.GetType().Name + ": " + error.Message;
                throw new InvalidOperationException(failure);
            }
            return true;
        }

        /// <summary>
        /// Wait for one WinRT async operation. The result type has to be named
        /// explicitly because the projected object is a `__ComObject` whose
        /// interfaces are not visible to reflection.
        /// </summary>
        private static object Await(object operation, Type resultType)
        {
            object task = asTaskOpen.MakeGenericMethod(resultType).Invoke(null, new object[] { operation });
            MethodInfo wait = task.GetType().GetMethod("Wait", new Type[] { typeof(int) });
            bool finished;
            try
            {
                finished = (bool)wait.Invoke(task, new object[] { 15000 });
            }
            catch (TargetInvocationException inner)
            {
                throw inner.InnerException ?? inner;
            }
            if (!finished) throw new TimeoutException("WinRT operation timed out");
            return task.GetType().GetProperty("Result").GetValue(task, null);
        }

        private static object Items()
        {
            Ensure();
            MethodInfo getHistory = clipboardType.GetMethod("GetHistoryItemsAsync");
            object operation = getHistory.Invoke(null, null);
            object result = Await(operation, historyResultType);
            return result.GetType().GetProperty("Items").GetValue(result, null);
        }

        private static object Content(object item)
        {
            return item.GetType().GetProperty("Content").GetValue(item, null);
        }

        private static List<string> Formats(object content)
        {
            List<string> formats = new List<string>();
            object available = content.GetType().GetProperty("AvailableFormats").GetValue(content, null);
            IEnumerable sequence = available as IEnumerable;
            if (sequence == null) return formats;
            foreach (object format in sequence)
            {
                if (format != null) formats.Add(format.ToString());
            }
            return formats;
        }

        private static string Kind(List<string> formats)
        {
            if (formats.Contains("Bitmap")) return "image";
            if (formats.Contains("Text")) return "text";
            return "other";
        }

        // `DataPackageView.GetTextAsync` has two overloads (parameterless and
        // one taking a format id), so a bare GetMethod is ambiguous. The
        // parameterless one is the projection of the plain WinRT call.
        private static readonly string GetTextSignature = "GetTextAsync";

        private static MethodInfo GetTextMethod(Type type)
        {
            foreach (MethodInfo method in type.GetMethods())
            {
                if (method.Name != GetTextSignature) continue;
                if (method.GetParameters().Length == 0) return method;
            }
            throw new MissingMethodException(type.FullName, "GetTextAsync()");
        }

        private static string Preview(object content)
        {
            MethodInfo getText = GetTextMethod(content.GetType());
            object operation = getText.Invoke(content, null);
            string text = Await(operation, typeof(string)) as string;
            if (text == null) return string.Empty;
            // One bounded line: a 2 MB log copy must not flood the picker.
            text = text.Replace("\r\n", " ").Replace("\n", " ").Replace("\r", " ");
            if (text.Length > 160) text = text.Substring(0, 160) + "…";
            return text;
        }

        public static string Describe()
        {
            StringBuilder json = new StringBuilder();
            json.Append('[');
            bool first = true;
            foreach (object item in (IEnumerable)Items())
            {
                List<string> formats = Formats(Content(item));
                string kind = Kind(formats);
                string preview = string.Empty;
                if (kind == "text")
                {
                    try { preview = Preview(Content(item)); }
                    catch { preview = string.Empty; }
                }
                if (!first) json.Append(',');
                first = false;
                json.Append("{\"kind\":");
                json.Append(Json(kind));
                json.Append(",\"preview\":");
                json.Append(Json(preview));
                json.Append('}');
            }
            json.Append(']');
            return json.ToString();
        }

        /// <summary>
        /// Restore one entry, then read it back.
        ///
        /// The WinRT route to the bytes (GetBitmapAsync -> OpenReadAsync) is
        /// closed to .NET Framework's projected types just as it is to
        /// PowerShell 5.1. `SetHistoryItemAsContent` is the supported call —
        /// it is what Win+V does — and afterwards the ordinary WinForms read
        /// produces the PNG. Side effect the user wants anyway: the picked
        /// entry becomes the current clipboard.
        /// </summary>
        public static string Restore(int index)
        {
            List<object> items = new List<object>();
            foreach (object item in (IEnumerable)Items()) items.Add(item);
            if (index < 0 || index >= items.Count) return "NONE";

            object chosen = items[index];
            object content = Content(chosen);
            string kind = Kind(Formats(content));

            if (kind == "text")
            {
                MethodInfo getText = GetTextMethod(content.GetType());
                string text = Await(getText.Invoke(content, null), typeof(string)) as string;
                return "OK " + ToB64("text " + (text ?? string.Empty));
            }
            if (kind != "image") return "NONE";

            MethodInfo setContent = clipboardType.GetMethod("SetHistoryItemAsContent");
            setContent.Invoke(null, new object[] { chosen });
            string png = ReadClipboardImage();
            if (png == null) return "NONE";
            return "OK " + ToB64("image " + png);
        }

        private static string Json(string value)
        {
            StringBuilder builder = new StringBuilder(value.Length + 2);
            builder.Append('"');
            foreach (char c in value)
            {
                switch (c)
                {
                    case '"': builder.Append("\\\""); break;
                    case '\\': builder.Append("\\\\"); break;
                    case '\n': builder.Append("\\n"); break;
                    case '\r': builder.Append("\\r"); break;
                    case '\t': builder.Append("\\t"); break;
                    default:
                        if (c < 0x20) builder.Append("\\u").Append(((int)c).ToString("x4"));
                        else builder.Append(c);
                        break;
                }
            }
            builder.Append('"');
            return builder.ToString();
        }
    }

    // ── clipboard-history watcher ────────────────────────────────────────
    //
    // See the header for why. Everything here is guarded: the watcher is a
    // convenience, and a failure to attach must never cost a paste.

    private static class Mirror
    {
        public static volatile bool Enabled = true;

        private const int WmClipboardUpdate = 0x031D;
        private const string HistoryFlagFormat = "CanIncludeInClipboardHistory";

        private static Thread thread;
        private static WatcherWindow window;

        [DllImport("user32.dll")]
        private static extern uint GetClipboardSequenceNumber();

        [DllImport("user32.dll")]
        private static extern IntPtr GetClipboardOwner();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        public static void Start()
        {
            try
            {
                thread = new Thread(Run);
                thread.IsBackground = true;
                thread.SetApartmentState(ApartmentState.STA);
                thread.Name = "pi-clipboard-mirror";
                thread.Start();
            }
            catch
            {
                // No watcher; the live clipboard still works.
            }
        }

        public static void Stop()
        {
            try
            {
                WatcherWindow current = window;
                if (current != null) current.RequestStop();
            }
            catch
            {
                // Already gone.
            }
        }

        public static void SetEnabled(bool enabled)
        {
            Enabled = enabled;
            if (enabled) Start(); else Stop();
        }

        private static void Run()
        {
            try
            {
                window = new WatcherWindow();
                // The handle has to exist before the listener can be attached,
                // and `CreateControl()` alone does not create one on a Form that
                // was never parented (measured: the window message never
                // arrived). Touching `Handle` does, and hiding the form keeps it
                // out of the taskbar and out of the user's face while the
                // listener stays live.
                IntPtr handle = window.Handle;
                if (handle == IntPtr.Zero) return;
                // Run a private message loop: `Application.Run` needs a visible
                // window to stay alive, and this one must be invisible.
                Application.Run(new ApplicationContext(window));
            }
            catch
            {
                // The watcher is optional.
            }
        }

        /// <summary>
        /// The exclusion flag Windows reads to decide whether a copy belongs in
        /// the history: 0 means "keep it out", 1 means "record it". A missing
        /// format means the writer never expressed an opinion, in which case
        /// Windows records it — and there is nothing to repair.
        /// </summary>
        public static int ReadHistoryFlag()
        {
            try
            {
                object value = Clipboard.GetData(HistoryFlagFormat);
                if (value == null) return -1;
                MemoryStream stream = value as MemoryStream;
                byte[] bytes = stream != null ? stream.ToArray() : value as byte[];
                if (bytes == null || bytes.Length < 4) return -1;
                return BitConverter.ToInt32(bytes, 0);
            }
            catch
            {
                return -1;
            }
        }

        public static string OwnerName()
        {
            try
            {
                IntPtr owner = GetClipboardOwner();
                if (owner == IntPtr.Zero) return string.Empty;
                uint processId;
                GetWindowThreadProcessId(owner, out processId);
                if (processId == 0) return string.Empty;
                return System.Diagnostics.Process.GetProcessById((int)processId).ProcessName;
            }
            catch
            {
                return string.Empty;
            }
        }

        public static uint Sequence() { return GetClipboardSequenceNumber(); }

        /// <summary>
        /// Re-publish one relay-owned entry so Windows records it.
        ///
        /// The caller has already checked ownership and the exclusion flag.
        /// Returns the signature of what was published, or null.
        /// </summary>
        public static string Publish(string previousSignature)
        {
            if (Clipboard.ContainsText())
            {
                string text = Clipboard.GetText();
                if (string.IsNullOrEmpty(text)) return null;
                string signature = "t:" + text.Length + ":" + Fnv(text);
                if (signature == previousSignature) return null;
                Clipboard.SetText(text);
                return signature;
            }
            if (Clipboard.ContainsImage())
            {
                using (Image image = Clipboard.GetImage())
                {
                    if (image == null) return null;
                    string signature = "i:" + image.Width + "x" + image.Height;
                    if (signature == previousSignature) return null;
                    // A new Bitmap, so disposing `image` after SetImage cannot
                    // take the clipboard's copy with it.
                    using (Bitmap copy = new Bitmap(image))
                    {
                        Clipboard.SetImage(copy);
                    }
                    return signature;
                }
            }
            return null;
        }

        private static uint Fnv(string text)
        {
            uint hash = 2166136261;
            foreach (char c in text)
            {
                hash ^= c;
                hash *= 16777619;
            }
            return hash;
        }

        private sealed class WatcherWindow : Form
        {
            private readonly System.Windows.Forms.Timer debounce = new System.Windows.Forms.Timer();
            private uint lastSequence;
            private string published;

            public WatcherWindow()
            {
                ShowInTaskbar = false;
                WindowState = FormWindowState.Minimized;
                Opacity = 0;
                debounce.Interval = 140;
                debounce.Tick += OnDebounce;
            }

            protected override void OnHandleCreated(EventArgs e)
            {
                base.OnHandleCreated(e);
                AddClipboardFormatListener(Handle);
                lastSequence = GetClipboardSequenceNumber();
            }

            protected override void OnHandleDestroyed(EventArgs e)
            {
                RemoveClipboardFormatListener(Handle);
                base.OnHandleDestroyed(e);
            }

            protected override void WndProc(ref Message message)
            {
                if (message.Msg == WmClipboardUpdate)
                {
                    // Debounced: the relay writes the clipboard in several
                    // steps, and republishing the first intermediate state
                    // would copy the wrong thing.
                    debounce.Stop();
                    debounce.Start();
                }
                base.WndProc(ref message);
            }

            /// <summary>
            /// How many times one change may be re-checked while the relay is
            /// still writing.
            ///
            /// The sequence number advances as soon as the relay touches the
            /// clipboard, which can be before the exclusion flag is in place or
            /// before the content is final. Treating that first look as "handled
            /// and not ours" lost copies outright (measured: one round in four
            /// missing from the history), so an unfinished relay write is retried
            /// instead of written off.
            /// </summary>
            private const int MaxAttempts = 6;

            private int attempts;

            private void OnDebounce(object sender, EventArgs e)
            {
                debounce.Stop();
                if (!Enabled) return;
                try
                {
                    Inspect();
                }
                catch
                {
                    // Never let the watcher end the process.
                }
            }

            private void Inspect()
            {
                uint sequence = GetClipboardSequenceNumber();
                if (sequence == lastSequence) return;

                string owner = OwnerName();
                int flag = ReadHistoryFlag();
                bool fromRelay = owner.IndexOf("msrdc", StringComparison.OrdinalIgnoreCase) >= 0;
                Trace("change seq=" + sequence + " owner=" + owner + " flag=" + flag + " attempt=" + attempts);

                // Not the WSLg relay: a Windows application's copy, which Windows
                // records on its own. Nothing to do, and nothing to retry.
                if (!fromRelay)
                {
                    lastSequence = sequence;
                    attempts = 0;
                    return;
                }

                // Relay-owned but not flagged yet: it is probably mid-write.
                // A password manager would not be named msrdc, so waiting for
                // the flag cannot override a deliberate exclusion.
                if (flag != 0)
                {
                    if (attempts < MaxAttempts)
                    {
                        attempts++;
                        debounce.Start();
                        return;
                    }
                    Trace("giving up on seq=" + sequence + " flag=" + flag);
                    lastSequence = sequence;
                    attempts = 0;
                    return;
                }

                attempts = 0;
                string signature = Publish(published);
                Trace("publish -> " + (signature ?? "null"));
                if (signature != null) published = signature;
                // Our own write just bumped the sequence; recording it stops the
                // listener from waking up for an echo of our own publish.
                lastSequence = GetClipboardSequenceNumber();
            }

            /// <summary>
            /// Diagnostic line for the watcher, off unless `PI_CLIPBOARD_DEBUG`
            /// is set in the environment the host was started from.
            ///
            /// The watcher is the one part of the host whose behaviour is
            /// otherwise invisible: it publishes to the clipboard, and a
            /// missing entry in Win+V is not distinguishable from "the copy
            /// never happened". stderr is kept in the daemon's error buffer, so
            /// a startup failure can quote it too.
            ///
            /// WSL does not forward arbitrary variables to Windows processes:
            /// the variable also has to be named in `WSLENV`, with `/w` so it is
            /// passed with its value intact (measured — without it the flag
            /// arrives unset and the trace stays silent):
            ///
            ///     WSLENV="$WSLENV:PI_CLIPBOARD_DEBUG/w" PI_CLIPBOARD_DEBUG=1 pi
            /// </summary>
            public static void Trace(string message)
            {
                if (Environment.GetEnvironmentVariable("PI_CLIPBOARD_DEBUG") == null) return;
                try { Console.Error.WriteLine("[mirror] " + message); Console.Error.Flush(); } catch { }
            }

            public void RequestStop()
            {
                try { RemoveClipboardFormatListener(Handle); } catch { }
                try { Close(); } catch { }
                try { Application.ExitThread(); } catch { }
            }

            [DllImport("user32.dll")]
            private static extern bool AddClipboardFormatListener(IntPtr hwnd);

            [DllImport("user32.dll")]
            private static extern bool RemoveClipboardFormatListener(IntPtr hwnd);
        }
    }
}
