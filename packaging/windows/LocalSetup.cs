using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

// A small, signable wrapper around the exact release ZIP. It never owns user
// data: the existing DI installer performs installation and migration.
internal static class LocalSetup
{
    private const string PackageRoot = "Development-Intelligence-Local";
    private const long MaxExpanded = 16L * 1024 * 1024 * 1024;
    private const int MaxEntries = 200000;
    private static readonly Dictionary<string, string> CreatedFiles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    private static readonly HashSet<string> CreatedDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetConsoleProcessList(uint[] processList, uint processCount);

    private static void PauseIfLaunchedFromDesktop(string[] args)
    {
        foreach (string argument in args) if (String.Equals(argument, "-NonInteractive", StringComparison.OrdinalIgnoreCase)) return;
        if (!Console.IsInputRedirected && GetConsoleProcessList(new uint[2], 2) == 1)
        {
            Console.WriteLine("Press Enter to close setup.");
            Console.ReadLine();
        }
    }

    private static string Digest(string file)
    {
        using (var hash = SHA256.Create())
        using (var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
            return Convert.ToBase64String(hash.ComputeHash(input));
    }

    private static bool SafeAncestors(string root, string item)
    {
        string path = item;
        while (!String.Equals(path, root, StringComparison.OrdinalIgnoreCase))
        {
            if (!path.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return false;
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return false;
            path = Path.GetDirectoryName(path);
            if (path == null) return false;
        }
        return (File.GetAttributes(root) & FileAttributes.ReparsePoint) == 0;
    }

    private static void EnsureDirectory(string root, string directory)
    {
        if (String.Equals(root, directory, StringComparison.OrdinalIgnoreCase)) return;
        string parent = Path.GetDirectoryName(directory);
        if (parent == null || !directory.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The installation package has an unsafe path.");
        EnsureDirectory(root, parent);
        if (!Directory.Exists(directory)) Directory.CreateDirectory(directory);
        if (!SafeAncestors(root, directory)) throw new InvalidDataException("The installation package has an unsafe path.");
        CreatedDirectories.Add(directory);
    }

    private static void Cleanup(string root)
    {
        // Remove only unchanged extracted files and then empty directories. If
        // the installer or user created anything here, leave it for review.
        bool remains = false;
        foreach (var item in CreatedFiles)
        {
            try
            {
                if (!File.Exists(item.Key)) continue;
                if (!SafeAncestors(root, item.Key) || Digest(item.Key) != item.Value) { remains = true; continue; }
                File.Delete(item.Key);
            }
            catch (Exception) { remains = true; }
        }
        var directories = new List<string>(CreatedDirectories);
        directories.Sort((left, right) => right.Length.CompareTo(left.Length));
        foreach (string directory in directories)
        {
            try { if (Directory.Exists(directory) && SafeAncestors(root, directory)) Directory.Delete(directory, false); }
            catch (Exception) { remains = true; }
        }
        try { if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) == 0) Directory.Delete(root, false); else remains = true; }
        catch (Exception) { remains = true; }
        if (remains) Console.Error.WriteLine("Some temporary setup files remain at: " + root);
    }

    private static string Quote(string argument)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in argument)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append('"'); slashes = 0; continue; }
            result.Append('\\', slashes); slashes = 0; result.Append(c);
        }
        result.Append('\\', slashes * 2); result.Append('"');
        return result.ToString();
    }

    private static bool SelectOperation(string[] args, List<string> selected)
    {
        // Explicit command-line options retain their existing behavior. The
        // menu is for someone opening setup directly from their desktop.
        if (args.Length != 0) { selected.AddRange(args); return true; }
        Console.WriteLine("1. Install DI on this computer (offline; Main is the default connection)");
        Console.WriteLine("2. Inspect an existing installation before migration");
        Console.WriteLine("3. Migrate an existing installation");
        Console.WriteLine("4. Recover an interrupted migration");
        Console.WriteLine("5. Exit");
        while (true)
        {
            Console.Write("Choose an option (Enter installs a fresh copy): ");
            string choice = Console.ReadLine();
            if (choice == null || choice == "5") return false;
            if (choice == "" || choice == "1") return true;
            string operation = choice == "2" ? "-MigrationPreflight" : choice == "3" ? "-Migrate" : choice == "4" ? "-RecoverMigration" : null;
            if (operation == null) { Console.WriteLine("Choose a number from 1 to 5."); continue; }
            Console.Write("Existing install directory (Enter uses the default): ");
            string directory = Console.ReadLine();
            if (directory == null) return false;
            selected.Add(operation);
            if (!String.IsNullOrWhiteSpace(directory)) { selected.Add("-InstallDir"); selected.Add(directory); }
            return true;
        }
    }

    private static string PrivateTemporaryDirectory()
    {
        string parent = Path.GetFullPath(Path.GetTempPath());
        // The packaged dependency tree can exceed MAX_PATH even on a normal
        // user profile. Extended paths do not require a machine-wide setting.
        if (!parent.StartsWith(@"\\?\", StringComparison.Ordinal))
            parent = parent.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + parent.Substring(2) : @"\\?\" + parent;
        string target = Path.Combine(parent, "di-setup-" + Guid.NewGuid().ToString("N"));
        if (Directory.Exists(target) || File.Exists(target)) throw new IOException("Temporary setup location already exists.");
        var user = WindowsIdentity.GetCurrent().User;
        var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var acl = new DirectorySecurity();
        acl.SetOwner(user);
        acl.SetAccessRuleProtection(true, false);
        var inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        acl.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
        acl.AddAccessRule(new FileSystemAccessRule(system, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
        var created = Directory.CreateDirectory(target, acl);
        if ((created.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Temporary setup location is not safe.");
        return target;
    }

    private static void ExtractPackage(string target)
    {
        using (var stream = typeof(LocalSetup).Assembly.GetManifestResourceStream("DI_LOCAL_PACKAGE"))
        {
            if (stream == null) throw new InvalidDataException("The installation package is missing.");
            using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
            {
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                long expanded = 0;
                if (archive.Entries.Count > MaxEntries) throw new InvalidDataException("The installation package is too large.");
                int completed = 0;
                DateTime lastProgress = DateTime.UtcNow;
                foreach (var entry in archive.Entries)
                {
                    completed++;
                    if ((DateTime.UtcNow - lastProgress).TotalSeconds >= 5)
                    {
                        Console.WriteLine("Preparing files: " + completed + " of " + archive.Entries.Count + "...");
                        lastProgress = DateTime.UtcNow;
                    }
                    string name = entry.FullName;
                    if (String.IsNullOrEmpty(name) || name.StartsWith("/", StringComparison.Ordinal) || name.IndexOf('\\') >= 0 || name.IndexOf(':') >= 0 || name.IndexOf('\0') >= 0) throw new InvalidDataException("The installation package has an unsafe path.");
                    string[] parts = name.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length == 0 || parts[0] != PackageRoot) throw new InvalidDataException("The installation package has an unexpected root.");
                    foreach (string part in parts)
                    {
                        if (part == "." || part == ".." || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal) || Regex.IsMatch(part, @"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) throw new InvalidDataException("The installation package has an unsafe path.");
                    }
                    string relative = String.Join("/", parts).Normalize(NormalizationForm.FormC);
                    if (!seen.Add(relative)) throw new InvalidDataException("The installation package contains duplicate paths.");
                    int mode = (entry.ExternalAttributes >> 16) & 0xF000;
                    if (mode != 0 && mode != 0x8000 && mode != 0x4000) throw new InvalidDataException("The installation package contains an unsupported entry.");
                    expanded = checked(expanded + entry.Length);
                    if (expanded > MaxExpanded) throw new InvalidDataException("The installation package is too large.");
                    string destination = Path.GetFullPath(Path.Combine(target, String.Join(Path.DirectorySeparatorChar.ToString(), parts)));
                    if (!destination.StartsWith(target + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The installation package has an unsafe path.");
                    if (name.EndsWith("/", StringComparison.Ordinal)) { EnsureDirectory(target, destination); continue; }
                    EnsureDirectory(target, Path.GetDirectoryName(destination));
                    using (var input = entry.Open())
                    using (var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None)) input.CopyTo(output);
                    CreatedFiles.Add(destination, Digest(destination));
                }
            }
        }
    }

    private static int Main(string[] args)
    {
        string temporary = null;
        bool showCompletion = false;
        try
        {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
            var selected = new List<string>();
            if (!SelectOperation(args, selected)) return 0;
            showCompletion = true;
            temporary = PrivateTemporaryDirectory();
            Console.WriteLine("Preparing Development Intelligence setup...");
            ExtractPackage(temporary);
            string installer = Path.Combine(temporary, PackageRoot, "Install-Local.ps1");
            if (!File.Exists(installer)) throw new InvalidDataException("The installation package is incomplete.");
            // Windows PowerShell's filesystem provider cannot resolve extended-length
            // paths, even though extraction needs them for deeply nested package files.
            if (installer.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) installer = @"\\" + installer.Substring(8);
            else if (installer.StartsWith(@"\\?\", StringComparison.Ordinal)) installer = installer.Substring(4);
            if (installer.Length >= 260) throw new IOException("The temporary directory path is too long for Windows PowerShell. Choose a shorter TEMP directory and try again.");
            string shell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
            var command = new StringBuilder("-NoProfile -ExecutionPolicy Bypass -File ").Append(Quote(installer)).Append(" -Versioned");
            foreach (string argument in selected) command.Append(' ').Append(Quote(argument));
            using (var child = Process.Start(new ProcessStartInfo(shell, command.ToString()) { UseShellExecute = false }))
            {
                if (child == null) throw new IOException("Could not start the installer.");
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception error) { Console.Error.WriteLine("Development Intelligence setup could not complete: " + error.Message); return 1; }
        finally
        {
            if (temporary != null)
            {
                Console.WriteLine("Cleaning up temporary setup files...");
                Cleanup(temporary);
            }
            if (showCompletion) PauseIfLaunchedFromDesktop(args);
        }
    }
}
