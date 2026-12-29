// @ts-check
/**
 * The windows the assistant does not operate, whatever the person approved in the chat:
 *
 * - StarlingAI's own, in this app or in a browser: approvals are answered there.
 * - Windows that ask for a password. Those are for the person.
 * - Terminals. A command is shown to the person as a whole first (computer_run_command); typed into a
 *   terminal it would run without that. This keeps the assistant on that way. It is no wall: who may use
 *   mouse and keyboard here can start programs by other means, and the docs say so.
 */

/** @typedef {{ pid: number, process: string, title: string, className: string, elevated?: boolean }} Target */

const TERMINALS = new Set([
  "windowsterminal", "openconsole", "conhost", "cmd", "powershell", "powershell_ise", "pwsh", "wsl", "wslhost", "mintty", "bash", "putty",
  "gnome-terminal", "gnome-terminal-server", "ptyxis", "ptyxis-agent", "kgx", "konsole", "yakuake", "xterm", "uxterm", "x-terminal-emulator", "urxvt", "rxvt",
  "terminator", "tilix", "xfce4-terminal", "mate-terminal", "lxterminal", "qterminal", "kitty", "alacritty", "wezterm", "wezterm-gui", "ghostty", "foot", "st", "guake", "tilda", "terminology",
]);
const TERMINAL_CLASSES = new Set(["consolewindowclass", "cascadia_hosting_window_class", "pseudoconsolewindow"]);

const PASSWORD_WINDOWS = new Set([
  "consent", "credentialuibroker", "logonui", "keepass", "keepassxc", "bitwarden", "1password",
  "polkit-gnome-authentication-agent-1", "polkit-kde-authentication-agent-1", "polkit-mate-authentication-agent-1", "lxpolkit", "lxqt-policykit-agent",
  "gcr-prompter", "ssh-askpass", "ssh-askpass-gnome", "ksshaskpass", "pinentry", "pinentry-gnome3", "pinentry-gtk-2", "pinentry-qt", "kdesu", "gksu",
]);

const BROWSERS = new Set([
  "chrome", "google-chrome", "chromium", "chromium-browser", "msedge", "microsoft-edge", "firefox", "firefox-esr", "navigator", "brave", "brave-browser", "opera", "vivaldi", "vivaldi-stable", "arc", "librewolf", "zen",
]);

/** @param {string} text */
const bare = (text) => text.toLowerCase().replace(/\.exe$/, "").split(/[\\/]/).pop() ?? "";

/**
 * Why a window is not operated, or undefined.
 * @param {Target | undefined} target the window under the pointer, or the one that has the keyboard
 * @param {{ ownPids: ReadonlySet<number>, ownTitles: readonly string[], keyboard: boolean, pastes?: boolean }} about
 *   keyboard: typing or keys, not the pointer. pastes: a click that pastes into a terminal (right, middle).
 * @returns {string | undefined}
 */
export function refusal(target, { ownPids, ownTitles, keyboard, pastes = false }) {
  if (!target) return undefined;
  // What a window calls itself: its program, and on X11 the two parts of its class.
  const names = [bare(target.process), ...target.className.split(/[\s,"]+/).filter(Boolean).map(bare)];
  /** @param {ReadonlySet<string>} set */
  const isOneOf = (set) => names.some((name) => set.has(name));

  if (ownPids.has(target.pid)) return "That is the StarlingAI app itself. Only the person operates it: bring another window to the front.";
  const title = target.title.toLowerCase();
  if (isOneOf(BROWSERS) && ownTitles.some((own) => own && title.includes(own.toLowerCase()))) {
    return "That browser window shows StarlingAI, where the person approves what is done. Only the person operates it: bring another window to the front.";
  }
  if (isOneOf(PASSWORD_WINDOWS)) return "That window asks for a password or keeps passwords. Only the person operates it: tell them it is open.";
  if (target.elevated) return "That window runs with administrator rights, and Windows lets no ordinary program operate it. The person has to do this step.";
  const runDialog = names.includes("explorer") && target.className === "#32770";
  if ((keyboard || pastes) && (runDialog || isOneOf(TERMINALS) || TERMINAL_CLASSES.has(target.className.toLowerCase()))) {
    return "Nothing is typed or pasted into a terminal here. Use computer_run_command: it shows the person the command first and returns the output.";
  }
  return undefined;
}
