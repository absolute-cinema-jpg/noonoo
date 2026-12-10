# NooNoo

A video/audio downloader and clip editor. One engine, two apps:

- **Engine** (`noonoo/`): stdlib-only Python. Runs downloads (yt-dlp, FFmpeg, Deno), the Edit tab's exports,
  updates, and serves the web page in `noonoo/web/` on `127.0.0.1` with a per-run token.
- **Mac app** (`app/NooNoo.swift`): a WKWebView window. Built with `./build_app.sh`, released with `./release.sh`.
- **Windows app** (`windows/NooNoo/Program.cs`): C# WinForms on .NET Framework 4.8 with WebView2, x64.
  It bundles python.org's embeddable Python 3.14.10 (pinned with its SHA-256 in `windows/build.ps1`).

The engine is shared, so a change there affects both apps: keep the Mac working.

## How an app talks to the engine

The app starts `python -m noonoo --serve` as a hidden child process (on Windows: `python\python.exe` with
`engine\` as its working folder and `PYTHONUTF8=1`) and reads its stdout:

- `NOONOO_READY <url>`: the page's address, with `&shell=app&frame=xp|native`. Show the window then.
- `NOONOO_QUIT`: the page asked to quit.
- `NOONOO_NOTIFY <json>`: `{"title", "text", "file"?}`. `file` is the finished download or export.
  On the Mac, clicking the notification shows that file in Finder (falls back to the Monitor tab).

Closing the engine's stdin stops it. The page talks to the app with
`postMessage({id, action, ...})` (`window.chrome.webview` on Windows) and gets answers through
`window.__nativeReply(id, value)`. Actions: `minimize`, `maximize`, `close`, `clipboard`, `chooseFolder`,
`chooseFile`, and on Windows `dragWindow` and `dragGrip` (the XP-style title bar and size grip, which
hand the move or resize to Windows).

## Windows specifics in the engine

- `tools.WINDOWS`, `server.WINDOWS`: data lives in `%LOCALAPPDATA%\NooNoo` (log: `NooNoo.log`, window
  position: `window.txt`, WebView2 profile: `WebView2\`).
- Tools download on first run and are checked before use: yt-dlp (`yt-dlp_win.zip`, checked against
  yt-dlp's PGP-signed SHA2-256SUMS; a `yt-dlp.dir` pointer names the unpacked folder), Deno (its
  `.sha256sum`), FFmpeg + ffprobe (BtbN's `latest` release, `checksums.sha256`).
- Processes stop with `taskkill /T /F`. Child processes get `CREATE_NO_WINDOW` and an empty stdin (handed the
  engine's own, which the app's pipe keeps a thread reading, yt-dlp froze as it started). yt-dlp runs with
  `--encoding utf-8` (otherwise it writes cp1252). Encoding uses x264/x265 (VideoToolbox is Mac only).
- Browser logins: Chrome, Edge and Brave lock theirs on Windows (app-bound encryption, `v20` cookies) and
  yt-dlp can't read them, open or closed. Firefox works. `engine.LOCKED_ON_WINDOWS` makes the messages say so.
- Opening things: media files and web links with `os.startfile`; anything else is shown with
  `explorer /select` (never run).

## Building and testing on Windows

Needs Git, the .NET 8 SDK and Python 3.14 (python.org or `winget install Python.Python.3.14`).

```powershell
cd tests; python -m unittest discover -s . -p "test_*.py" -v; cd ..
.\windows\build.ps1                                  # -> build\windows\NooNoo and build\NooNoo-<ver>-Windows.zip
python windows\smoke_test.py build\windows\NooNoo    # engine starts with the bundled Python
build\windows\NooNoo\NooNoo.exe                      # the real app
```

GitHub Actions (`.github/workflows/windows.yml`) runs the same on every push to `main` and `windows/**`,
uploads the zip as the `NooNoo-Windows` artifact, and adds it to each published release.

## Where things stand (December 2026)

- `windows/app` has 1.0.8 from `main` merged in, and builds and passes CI. The first tester's zip (from
  dbc53f3) froze in Search; that's fixed (tools' stdin).
- Tried on a real Windows PC (10 December): the window opens, maximize and the size grip work, the
  first-run tool downloads finish, and Search runs. Still untried: dragging and snapping by the title bar,
  remembering the window position, the folder and file pickers, the clipboard, notifications and clicking
  them, single instance, links opening in the browser, Ctrl+W / Ctrl+Q, and the Edit tab saving over the
  original on Windows paths.
- Closing stops everything the engine started: `Engine.shutdown` pauses downloads, then
  `tools.stop_children` ends the rest (tool updates, searches, update checks) and lets nothing new start.
- Clicking a Windows notification (a tray balloon) shows the finished file with `explorer /select`, or opens
  the Monitor tab when there's no file or it has gone, as on the Mac.
- When the Windows app works, merge `windows/app` into `main`. The next release then gets a Windows zip
  automatically.

## Conventions

- Commit as `git -c user.name="Alex Stuart" -c user.email="242441760+absolute-cinema-jpg@users.noreply.github.com" commit ...`
  (the noreply address, never a personal one).
- Releases are made on the Mac with `./release.sh X.Y.Z notes.md`. The private update signing key lives
  only there. Never run `./make_update_key.sh` again: a new key stops installed copies from updating
  themselves. The Windows app doesn't use the key (it can't self-update; new versions are installed by hand).
- Write user-facing text plainly: what happened and what to do, no jargon.
