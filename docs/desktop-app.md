# Desktop app

The StarlingAI app for Windows and Ubuntu does two things:

- It shows [the stage](architecture.md) in a window of its own: the assistant's figure or orb, and beside it what is worth looking at.
- It links the computer it runs on with your StarlingAI. Your assistant can then see its screen, use mouse and keyboard, and run commands on it, also when you talk to it from somewhere else, in a browser for example.

The computer needs neither a gateway of its own nor an open port, nor remote desktop. The app opens the connection to your StarlingAI and keeps it open.

## Get it

There is no download yet. Build the installer on a computer of the kind it is for, with [Node.js](https://nodejs.org) 26 and pnpm 12:

```bash
cd packages/desktop
pnpm install
pnpm run dist:win      # on Windows: dist/StarlingAI-Setup-<version>.exe
pnpm run dist:linux    # on Linux:   dist/StarlingAI-<version>-amd64.deb and StarlingAI-<version>-x86_64.AppImage
```

On Linux the `.deb` needs `binutils` and `xz-utils` to be built. `pnpm start` runs the app without an installer.

**Windows** (10 or 11). The installer is not signed, so Windows says "Windows protected your PC" when you start it: choose *More info*, then *Run anyway*. It installs for you alone and needs no administrator rights.

**Ubuntu** (22.04 or newer). Install the `.deb`:

```bash
sudo apt install ./StarlingAI-<version>-amd64.deb
```

It brings along what the app needs for mouse, keyboard and windows (`xdotool`, `x11-utils`), and the permission that Ubuntu 24.04 wants for the browser's sandbox. The AppImage brings neither.

## Link a computer

1. Start the app and enter the address you open StarlingAI with in the browser, such as `https://starling.example.org` or `192.168.1.20:3001`. `localhost` works only on the machine StarlingAI runs on.
2. Sign in there.
3. Open **Computers** in the app and choose **Link this computer**. The app asks whether you want that.

Or with a code: open **Computers** in any browser, get a code there and enter it in the app's settings. It works once and for ten minutes.

From then on the computer is on the page **Computers**. Ask for something on it by its name: "Open the calculator on the laptop."

A linked computer is yours alone. No other account's assistant sees or uses it, an administrator's included.

### An address without encryption

The app warns when the address starts with `http://` and is not on the same machine. Whoever controls the network in between can read along there, and could control the computer in StarlingAI's name. Use such an address only in a network you trust, and put a reverse proxy with a certificate in front of StarlingAI for everything else. A certificate of your own authority works when the system trusts it.

## What the assistant may do

You decide that in the app's settings, on the computer itself. StarlingAI cannot change it.

| Switch | At first | What it allows |
|--------|----------|----------------|
| See the screen | on | Pictures of one display, while it works there |
| Use mouse and keyboard | on | Clicks, typing, keys, bringing a window to the front, the clipboard |
| Run commands | off | Commands with your own rights on that computer |

You are asked in the chat as well:

- **Screen, mouse and keyboard**: once, before it connects. That holds until it is done, or for 15 minutes without anything happening.
- **Reading the clipboard**: each time.
- **A command**: each time, and you see the whole command. Nothing answers this in your place, no job and no schedule either.

While it works, a bar at the top of the screen says so. **Ctrl+Shift+F12** or the bar's button stops everything at once, a running command as well. After that the assistant does nothing there until you allow it again, in the settings or with the icon next to the clock. The settings also show what was done last, and the log file holds the rest.

### What it stays away from

Whatever you approved, the app does not click or type in

- StarlingAI's own windows, where you give your approval, in the app or in a browser,
- windows that ask for a password, and password managers,
- windows with administrator rights on Windows,

and it does not type into terminals: commands go the way on which you see them first.

This keeps the assistant on that way. It is not a wall. Somebody who may use mouse and keyboard can start programs by other means, and the app knows a password field on a web page no better than any other field. Allow a computer only what you would let a colleague do while you watch, and remember that what stands on the screen can hold instructions that are not yours.

### Updates and other things that need administrator rights

A command runs with your rights, and there is no place to type a password. `sudo apt upgrade` therefore works only where `sudo` asks for none, and on Windows nothing that needs administrator rights does.

## What does not work yet

- **Wayland.** On Ubuntu the app sees and operates only an X11 session. Choose "Ubuntu on Xorg" on the sign-in screen, where the system still has it. Commands work on Wayland too.
- **A locked screen**, and the sign-in screen: there is nobody signed in to work for.
- **More than one display at a time.** Choose in the settings which one the assistant sees.
- **macOS.** There is no installer for it.
- **Updates of the app.** It does not update itself. When it is too old for your StarlingAI, it says so.

## Remove it

**Remove** on the page **Computers**, or **Remove this computer** in the app's settings, ends the connection and its key at once. Do that before you give a computer away. Uninstalling the app alone leaves the computer on the list, where it stands as not connected.

## For developers

The app is `packages/desktop`: Electron, plain JavaScript with types in comments, a workspace and lockfile of its own, so that Electron stays out of the images. `pnpm test` and `pnpm run check` test it. The rules on both sides are in [security.md](security.md) under "Linked computers", the messages in `packages/core/src/agent/linked-computers/protocol.ts`.

The first start asks for an address; `SAI_DESKTOP_DATA` names another folder for the app's data, for trying things out beside an installed one.
