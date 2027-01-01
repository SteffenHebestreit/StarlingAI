# Desktop app

The StarlingAI app for Windows and Ubuntu does two things:

- It brings the assistant to your desktop: no window, but its figure or orb, which comes when you call it or when there is something new, with single cards beside it. For more room it has [the stage](architecture.md) in a window.
- It links the computer it runs on with your StarlingAI. Your assistant can then see its screen, use mouse and keyboard, run commands on it and install its updates, also when you talk to it from somewhere else, in a browser for example.

The computer needs neither a gateway of its own nor an open port, nor remote desktop. The app opens the connection to your StarlingAI and keeps it open.

## Get it

There is no download yet. Build the installer on a computer of the kind it is for, with [Node.js](https://nodejs.org) 26 and pnpm 12:

```bash
cd packages/desktop
pnpm install
pnpm run dist:win      # on Windows: dist/StarlingAI-Setup-<version>.exe
pnpm run dist:linux    # on Linux:   dist/StarlingAI-<version>-amd64.deb and StarlingAI-<version>-x86_64.AppImage
```

On Linux the `.deb` needs `binutils` and `xz-utils` to be built. `pnpm start` runs the app without an installer. On Ubuntu 24.04 and newer the browser's sandbox has to be allowed for that once: `sudo chown root:root node_modules/electron/dist/chrome-sandbox && sudo chmod 4755 node_modules/electron/dist/chrome-sandbox`.

**Windows** (10 or 11). The installer is not signed, so Windows says "Windows protected your PC" when you start it: choose *More info*, then *Run anyway*. It installs for you alone and needs no administrator rights.

**Ubuntu** (22.04 or newer). Install the `.deb`:

```bash
sudo apt install ./StarlingAI-<version>-amd64.deb
```

It brings along what the app needs for mouse, keyboard and windows (`xdotool`, `x11-utils`) and for [updates](#updates) (`pkexec`, `python3`, and what tells the system who may start them), and the permission that Ubuntu 24.04 wants for the browser's sandbox.

The AppImage needs no installation: make it executable (`chmod +x`) and start it. But it brings none of that. Install `xdotool` and `x11-utils` yourself, and know that on Ubuntu 24.04 the app then shows its pages without the browser's sandbox, and that it can look for updates but not install them. The `.deb` is the better choice.

## Day to day: the figure on the desktop

Once you have signed in, close the window. The app stays as an icon next to the clock, and the figure comes by itself when there is something:

- **News**, such as a finished job, a question from another conversation, or a browser of the assistant that needs your hand for a captcha or a sign-in. It does not take the keyboard from you. After a while it goes again; if you were away from the computer, or had locked it, it waits until you are back. While you have the app's window before you, the window tells the news, and the figure brings only what you do not notice there.
- **An answer** you asked it for, also when you have sent it away meanwhile. A table, a draft, an approval or a question comes as a card of its own.

Everything beside the figure and its cards stays visible, and a click there goes to the program behind. The icon next to the clock says when there is something you have not seen yet: on Windows it tells how much when the mouse rests on it, on Ubuntu it has a dot. That is kept when the app or the computer starts anew. An answer that comes while the app is not running stands in the conversation, and the figure does not bring it.

You call it with **Ctrl+Shift+F11**, with the icon next to the clock (on Windows a click, on Ubuntu a double click or the first entry of its menu), by starting the app once more, or [by voice](#call-it-by-voice). Then you type, or talk to it if your StarlingAI has a speech service. Esc or the cross sends it away. You can drag the figure to where it is not in the way, on another display as well; it stays there. The arrows open the conversation in the window, where tables and long answers have more room. A page you open there in a window of its own, a preview for example, stays when you close that one. If a message does not get through, the figure comes back and says why, and your words are in the field again.

It answers in the way you asked: silently when you typed, aloud when you spoke. The stage in the window does the same.

In a talk it listens and speaks only while you see it, or while it has made room for the assistant's work on the screen: then the bar at the top says that the microphone is on. A talk with the figure ends, and the microphone closes, when you send it away or say nothing for 40 seconds; while you wait for an answer, after three minutes. In the window a talk goes on until you end it or lock the screen.

After half an hour in which you neither wrote anything nor had the conversation before you, the next call begins a new one.

A sign-in lasts for a day. When it has ended, nothing new reaches the figure, and it does not come. The app tells you so once, and the icon next to the clock leads you to the sign-in.

In the app's settings you can

- switch on **Do not disturb**: then it comes only when you call it, and a dot on the icon says that there is something new, or an answer you asked for,
- switch the figure off. Then the app consists of the window. For as long as that is open, news you would not see in it come as notifications of the system, and a click on one brings the window,
- let the app **start with this computer**, in the background, so that news and the work on this computer go on after a restart.

While the assistant looks at the screen the figure stands on, or uses it, the figure is gone from there. It comes back with a question or when the work is done.

**On Wayland**, the usual desktop of Ubuntu, a program may not say where its window stands. With the figure on, the app therefore runs as a program for X11, which such a desktop runs as well. On a display with a scale such as 125 % it can look a little blurred; without the figure it does not. No program may take a key for itself there either: call it with the icon next to the clock, or start the app once more. Nor does such a desktop say whether you are at the computer. Unless the screen is locked or blank, news goes again after its time there, and the dot on the icon stays.

## Call it by voice

Switch on **Call it by voice** in the app's settings, or **Listen for "Hey Starling"** at the icon next to the clock. At first it is off. Then say "Hey Starling", and the figure comes and listens. You need not wait for it: "Hey Starling, what's the weather tomorrow?" works in one breath. If nobody says anything for 15 seconds, the microphone closes and the figure goes; if it reads something to you first, the time begins when it has finished. If the speech service fails on what you say, the figure tells you so, and you have the time once more; then it closes the microphone and stays a little longer with the reason.

**Until then no sound leaves the computer.** The app recognises the word itself, without a server and without the network. It keeps the last twelve seconds in memory, never on the disk. What you say after the word goes to the speech service of your StarlingAI, as in every spoken conversation, and with it the second and a half before the word was recognised.

**It can be mistaken**, when a television says something that sounds like it, for example. When the word was not to be heard beyond doubt, your StarlingAI therefore looks at what was said after it. What is clearly meant for somebody else starts nothing.

**It does not know your voice.** As long as the screen is not locked, anybody in the room can call it, and so can a loudspeaker. It then answers aloud what you could have asked. Lock the screen when you go, and leave this off where others listen.

**How readily it answers** is up to you. This is how "Hey Starling" did with artificial voices it had not been trained with, and with 163 hours of people who talk or read:

| How readily it answers | Heard in a quiet room | Heard with a kitchen, music or other voices around | Called by mistake, while people talk |
|---|---|---|---|
| Rarely by mistake | 96 of 100 | 69 of 100 | once in 27 hours |
| In between | 99 of 100 | 81 of 100 | once in 4 hours |
| Also from further away | nearly all | 88 of 100 | more than once an hour |

Your own voice, your microphone and your room may do better or worse.

**Another word** is typed in and works at once, in German or English. It can have up to six words, and numbers are written as words: "Computer five". Nobody has practised it, so it is missed more often. At *In between*, German words were heard 86 times out of 100 and English ones 76 times, and they called the figure by mistake about once in two hours of talk. Some do much better and some much worse, so try yours. Three to five syllables work best.

**It pauses** until you have signed in, while you talk with the assistant, and while the screen is locked; on Ubuntu's usual desktop a blank screen counts as locked. Locking the screen also ends a talk, in the figure and in the app's window, and the recording of a voice in the settings: whoever sits there next need not be you, so the assistant neither listens nor speaks until it is unlocked. *Do not disturb* does not switch it off: whoever calls it wants it to come.

**The microphone stays open** for this, and the system shows that. A Bluetooth headset then stays in its telephone sound, in which music sounds poor, and Windows may no longer go to sleep by itself until the screen is locked. It takes less than a tenth of one processor core.

## Link a computer

1. Start the app and enter the address you open StarlingAI with in the browser, such as `https://starling.example.org` or `192.168.1.20:3001`. `localhost` works only on the machine StarlingAI runs on.
2. Sign in there.
3. Open **Computers** in the app and choose **Link this computer**. The app asks whether you want that.

**From another computer** nothing answers at that address at first: StarlingAI listens only on its own machine. Either put a [reverse proxy](../README.md) in front of it. Or, in a network you trust, set `SAI_BIND_HOST=0.0.0.0` in `.env` and start StarlingAI again. Do that only with accounts switched on (`auth.enabled`), because without them whoever reaches the port may do everything. The sandbox desktop then starts only with a password of your own, in `VNC_PASSWORD` and in `computerUse.nodes.desktop.credentials`. The machine's firewall has to let port 3001 in.

Or with a code: open **Computers** in any browser, get a code there and enter it in the app's settings. It works once and for ten minutes. The computer then belongs to the account the code comes from, and the app's settings say whose that is.

From then on the computer is on the page **Computers**. Ask for something on it by its name: "Open the calculator on the laptop", "How full is the disk of the laptop?" The assistant knows the names of your computers and does not look for a server called so. What it makes there stays there. A report or a table for you comes as a file in the chat, unless you want it on that computer.

A linked computer is yours alone. No other account's assistant sees or uses it, an administrator's included, and an administrator who writes in one of your chats does not reach it either.

### An address without encryption

The app warns when the address starts with `http://` and is not on the same machine. Whoever controls the network in between can read along there, and could control the computer in StarlingAI's name. Use such an address only in a network you trust, and put a reverse proxy with a certificate in front of StarlingAI for everything else.

A certificate of your own authority works when the system trusts it. On Ubuntu the part of the app that shows the pages has a list of its own beside the system's, so the authority has to be in both. Start the app once, add it, and start the app again:

```bash
sudo cp ca.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates
sudo apt install libnss3-tools
certutil -d sql:$HOME/.local/share/pki/nssdb -A -t "C,," -n starling -i ca.crt
```

Where the folder `~/.pki/nssdb` exists, it is that one. For a server certificate that signed itself, write `P,,` in place of `C,,`.

## What the assistant may do

You decide that in the app's settings, on the computer itself. StarlingAI cannot change it. When you link the computer anew, everything is as at first again.

| Switch | At first | What it allows |
|--------|----------|----------------|
| See the screen | on | Pictures of one display, and the titles and programs of all open windows, while it works there |
| Use mouse and keyboard | on | Clicks, typing, keys, bringing a window to the front, the clipboard |
| Run commands | off | Commands with your own rights on that computer |
| Install updates | on | Looking for them, installing what you confirm at that computer as well, and restarting it: see [below](#updates) |
| Without asking | off | Only on Ubuntu: installing them without your password, and without the list you otherwise approve |

You are asked in the chat as well:

- **Screen, mouse and keyboard**: once, before it connects. That holds until it is done, for 30 minutes at the latest (`computerUse.sessionTimeoutMs`). After 15 minutes without a click or a key, or when somebody else writes into the running chat, it asks before every further click.
- **Reading or setting the clipboard, and typing a stored password**: each time. Copying and pasting by keys belongs to the keyboard, though, and what was pasted can stand in the next picture.
- **A command**: each time, and you see the whole command. One that keeps bringing the same answer is not asked for a fourth time in a row.
- **Updates**: each time, with the whole list, unless you have allowed them without asking. **A restart**: each time.

Only your own answer counts, on the card in the chat you wrote in. No job, no schedule, no approval channel and no administrator gives it in your place.

**Where it goes.** Each picture goes to the model you have set up for pictures, and the last one is shown to you in the dashboard. Nobody else gets to see a picture, and none is recorded, also where computer sessions are recorded otherwise. The words go further: what that model reads on the screen, the titles of the windows, the clipboard and what a command prints go to the models your assistant works with. They stay in the chat and in the audit log, where an administrator of your StarlingAI can read them.

While it works, a bar at the top of the screen says so. **Ctrl+Shift+F12** or the bar's button stops everything at once, a running command as well. After that the assistant does nothing there until you allow it again, in the settings or with the icon next to the clock. The settings also show what was done last, and the log file holds the rest.

Where another program holds that key, and on Wayland, use the button or the icon next to the clock; the bar says which it is. On Wayland other windows can cover the bar. On Ubuntu an open menu keeps keyboard and mouse to itself: close it first, with Esc for example, and then stop. While the assistant presses keys there, and for two seconds after that, F12 alone stops everything too, also when you meant it for another program.

Stopping ends a command and whatever it is waiting for, and so does its time limit. What a command has left running after its own end goes on: a program it opened, something started in the background with `&` or `Start-Process`, a service. On Windows that also holds for a program that was given administrator rights, and nothing says so. On Ubuntu it holds for what ran as somebody else or on its own from the beginning: with `sudo`, `pkexec`, `setsid` or `systemd-run`, or in a container. An installation with `sudo` therefore goes on to its end. The settings show that under what was done last, and the assistant is told. Only after Stop in the chat it is not, because that ends its work at once: see for yourself whether the installation has finished before you ask for it again. Leave the app running until then: what still has something to print ends with it. What never ends by itself, `sudo journalctl -f` for example, goes on for up to six hours.

If the app cannot save its settings, a full disk for example, it says so, and at its next start everything is switched off until you switch it on again.

### What it stays away from

Whatever you approved, the app does not click or type in

- StarlingAI's own windows, where you give your approval, in the app or in one of the usual browsers,
- windows that ask for a password, and the usual password managers,
- windows with administrator rights on Windows,

and it does not type into the usual terminals: commands go the way on which you see them first. It knows such programs by their names. One it does not know is operated like any other.

On Ubuntu the desktop draws its own password questions itself, not as windows, so the app does not recognise them.

This keeps the assistant on that way. It is not a wall. Somebody who may use mouse and keyboard can start programs by other means, and the app knows a password field on a web page no better than any other field. Allow a computer only what you would let a colleague do while you watch, and remember that what stands on the screen can hold instructions that are not yours.

### Updates

You can have them done from the chat: "Are there updates for the laptop?", "Install the updates on the laptop." The assistant has the computer look, and tells you what there is. Only newer versions of what is there already are installed, never a new program.

1. When you want them installed, a card in the chat shows the list: every package or program with the version it has and the one it gets. Exactly that is installed. When there is something else to install by then, you are asked once more.
2. You approve it, and then confirm it at that computer as well: on Ubuntu with your password, on Windows in the question Windows asks. So somebody has to be there for it.
3. The installation goes on by itself, also when you quit the app or lose the connection, and on Ubuntu when you sign out as well. The bar at the top of the screen says how far it is. When it is through, how it went is written into the chat you asked in, as soon as the app is connected. When something cannot be installed, the chat says what, and what the system said. While one installation goes on there, no other one begins. While Ubuntu installs something by itself, or another program does, updates cannot even be looked for: the assistant says so, and a few minutes later it can.
4. Nothing restarts by itself. The chat says whether the updates need a restart, and the assistant can do that as well. You approve it each time. It begins a minute later, the bar counts down to it, and stop calls it off. While updates are being installed there is none, and while it counts down no updates are installed. When somebody else is signed in at that computer as well, Windows is not restarted, because that would close what they have open, and Ubuntu asks for an administrator's password first. No message says when the computer is back.

**On Ubuntu** all packages of the system are installed together. The app has to be installed from the `.deb` for that. The system asks for your password in a window of its own, for ten minutes at the most, and neither the app nor StarlingAI gets to see it. The packages come from the sources the system is set up with, and none is taken away for them. What would need that is left out, and so is what Ubuntu hands out in steps and not to this computer yet. A file of settings you have changed stays as it is.

When the system there could not fetch its lists of packages, or last did so more than three days ago, the assistant says that there may be more.

The card also says which packages are for security, how much there is to download, and whether there is a way back. The app makes no snapshot of the system itself. Where a tool is set up that makes one before every installation, it does so here as well: `timeshift-autosnap-apt`, `snapper` or `apt-btrfs-snapshot`.

Not among them are a new release of Ubuntu, programs installed as snaps, which renew themselves, and this app. What the system printed during the last installation stands in `/var/lib/starlingai-desktop/updates.log`, which only `sudo` can read.

**On Windows** the programs that `winget` knows are renewed, all of them or only those you name: "Update Firefox on the laptop", "Install everything but Docker." For programs that are installed for all users, Windows asks there once whether "Windows PowerShell" may make changes. It takes its question back after two minutes. If your account is no administrator's, somebody who has one types its name and password into that question. For programs that only you have it asks nothing. A program that is open can be closed for its update, and with it what you have not saved there. Others cannot be updated until you close them, and the message in the chat then says which ones that may be.

On a new Windows 11 the `winget` that comes with it is too old to say which programs for all users have updates. The Microsoft Store renews it by itself, under the name *App Installer*. Until then only your own programs are found, and the assistant says that there may be more. It says so as well when it could not read everything `winget` lists, when `winget` could not fetch its list of new versions, and when Windows has not looked for updates of its own for three days.

What Windows itself has to install, its monthly updates and drivers for example, the assistant only tells you. It opens their page in the settings of Windows, and you start them there. Programs from the Microsoft Store are not looked for, nor is this app. A program can only be set back by hand.

**Without asking** is for a computer nobody sits at, and only on Ubuntu. Switched on, what you want installed is installed at once, without the list and without the password. The system asks for the password once, to allow that. It holds for your account on that computer, until you switch it off, or updates as a whole, choose another StarlingAI, remove the computer or link it anew. Should the system not take it back then, the app tells you, and tries it again at its next start. The assistant still installs updates only when you ask for it yourself: no job and no schedule does, nor anybody else who writes in your chat. When it is not clear from your words that you want them now, the card comes after all.

**Stop** calls off an installation until it begins, also when you have typed the password already, and a restart that is about to begin. It does not end an installation that runs: cut off half-way, that would leave the system or a program damaged. If the computer goes off in the middle of one, the next installation finishes it first.

### Other things that need administrator rights

A command runs with your rights, and there is no place to type a password. `sudo apt install` therefore works only where `sudo` asks for none. For anything of that kind the assistant is to give you the command, for you to run it there. On Windows an installer can ask for administrator rights itself, also one that `winget install` starts. Then Windows puts its question to whoever sits at the computer, and the command waits for the answer. While you work in another window, that question can stay in the taskbar, as a blinking shield. The bar at the top of the screen says so, and a click on the shield opens it. What does not ask fails there. A command that hands `sudo` a password is refused before you are asked about it.

## What does not work yet

- **Wayland.** On Ubuntu the app sees and operates only an X11 session. Choose "Ubuntu on Xorg" on the sign-in screen, where the system still has it. Commands work on Wayland too.
- **A locked screen.** The assistant sees and operates nothing there, and locking it ends what it is doing on the screen. Commands work for as long as you are signed in, and on the sign-in screen nothing does. On Ubuntu the app knows the lock screens of the usual desktops. One that has no name, such as `slock`, it takes for any other window.
- **A network that lets you out only through a proxy.** The app does not use the system's proxy, so it does not reach a StarlingAI on the other side of one.
- **More than one display at a time.** Choose in the settings which one the assistant sees. When that one is not connected, it sees none.
- **macOS.** There is no installer for it.
- **Updates of Windows itself.** The app shows them and opens their page. You start them there.
- **Updates of the app.** It does not update itself. When it is too old for your StarlingAI, it says so.

## Remove it

**Remove** on the page **Computers**, or **Remove this computer** in the app's settings, ends the connection and its key at once. Uninstalling the app alone leaves the computer on the list, where it stands as not connected. On Ubuntu both also take back that updates may be installed without the password. When the app there is not connected while you remove the computer on the page, it does that as soon as it tries to connect again.

Before you give a computer away, sign out in the app's window as well (**Sign out** in the account menu): removing the computer does not do that. Then uninstall the app and delete its folder, which stays with the log of what was done there: `%APPDATA%\StarlingAI` on Windows, `~/.config/StarlingAI` on Ubuntu.

## For developers

The app is `packages/desktop`: Electron, plain JavaScript with types in comments, a workspace and lockfile of its own, so that Electron stays out of the images. The figure on the desktop is the gateway's page `/companion` ([architecture.md](architecture.md#the-stage-an-interface-that-is-no-chat)); a gateway without that page has the window only. `pnpm test` and `pnpm run check` test it. The rules on both sides are in [security.md](security.md) under "Linked computers", the messages in `packages/core/src/agent/linked-computers/protocol.ts`. What needs root for updates on Ubuntu is in `packages/desktop/helpers/updates`: a small program for each thing the system may be asked to allow. On Windows it is all in `helpers/updates-windows.ps1`. The wake word is recognised by [wake-word-detection](https://github.com/SteffenHebestreit/wake-word-detection), which also says how "Hey Starling" was practised and measured.

The first start asks for an address; `SAI_DESKTOP_DATA` names another folder for the app's data, for trying things out beside an installed one.
