NooNoo for Windows
==================

Starting it
  Keep this whole NooNoo folder together (NooNoo.exe needs the python and engine folders next to it).
  A good place is your Documents folder, or C:\Users\<you>\NooNoo. Double-click NooNoo.exe.
  To start it from the Start menu, right-click NooNoo.exe > Show more options > Pin to Start.

"Windows protected your PC"
  The first time, Windows SmartScreen may show this, because NooNoo isn't signed with a paid
  Microsoft certificate. Click "More info", then "Run anyway". It only asks once.

The first launch
  NooNoo downloads the tools it uses (yt-dlp, ffmpeg and deno, about 300 MB) from their publishers
  on GitHub and checks each one before using it. That takes a minute or two, once.

Where things are
  Downloads:            Downloads\NooNoo (change it in the Save to box)
  Settings and tools:   %LOCALAPPDATA%\NooNoo
  If something goes wrong, the details are in %LOCALAPPDATA%\NooNoo\NooNoo.log

Updating
  NooNoo tells you when there's a new version. Download it, quit NooNoo, and unzip the new one over
  this folder. Your downloads and settings stay.

Logins
  To download from sites that need you to be logged in, NooNoo can borrow your login from Firefox
  (Options > Accounts). Chrome, Edge and Brave lock their logins away from other programs, so
  borrowing from them often doesn't work on Windows.

Removing it
  Delete this folder, and %LOCALAPPDATA%\NooNoo if you want its settings and tools gone too.
