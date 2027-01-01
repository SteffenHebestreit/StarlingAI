"""
Updates of the system on Ubuntu and Debian, for the StarlingAI app. No command, package or option comes from outside:
there are the tasks below, and all that one of them is told is which plan was approved.

`look` runs as the person signed in. The others run as root, through polkit, which knows each by the path of a small
program beside this file (starlingai.desktop.updates.policy says who may). `run` is the installation. It is a service
of its own, so it goes on when the app, the desktop or the gateway ends, and it writes down how far it is and how it went.
"""
import fcntl
import glob
import hashlib
import json
import os
import pwd
import re
import select
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone

FOLDER = "/var/lib/starlingai-desktop"
STATE = f"{FOLDER}/updates.json"
LOG = f"{FOLDER}/updates.log"
ALLOWED = f"{FOLDER}/updates-allowed"
UNIT = "starlingai-updates"

#: apt, the software centre and the system's own updates hold it while they install.
INSTALLING = "/var/lib/dpkg/lock-frontend"
LISTS = "/var/lib/apt/lists"
#: Written whenever they were all fetched. The folder of the lists changes with a fetch that failed, too.
FETCHED = f"{FOLDER}/lists-fetched"
#: What Ubuntu writes itself, already when it could fetch some of them.
FETCHED_BY_SYSTEM = "/var/lib/apt/periodic/update-success-stamp"
#: Lists that were fetched so lately are not fetched again.
FRESH_SECONDS = 5 * 60
#: The system fetches them every day. Older ones do not say what there is.
OLD_SECONDS = 3 * 24 * 60 * 60
ENVIRONMENT = {
    "PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root", "LC_ALL": "C.UTF-8",
    "DEBIAN_FRONTEND": "noninteractive", "APT_LISTCHANGES_FRONTEND": "none", "UCF_FORCE_CONFFOLD": "1",
    # Ubuntu starts services anew by itself since 24.04, the desktop's among them.
    "NEEDRESTART_SUSPEND": "1",
}
#: A file of settings that somebody has changed here stays as it is.
KEEP_SETTINGS = ["--force-confdef", "--force-confold"]
#: Never takes a package away: what would need that is kept back. What an installation that was cut off left without what it
#: needs gets that first.
UPGRADE = ["--fix-broken", "--no-remove", "--with-new-pkgs", "upgrade"]
INSTALLS = re.compile(r"^Inst (\S+)(?: \[([^\]]*)\])? \((\S+) ([^)\[]*)")
WAITING = ("The following packages have been kept back:", "The following upgrades have been deferred due to phasing:")
#: What makes a snapshot before every installation where it is set up, and what it needs for that.
SNAPSHOTS = {
    "apt-btrfs-snapshot": "/usr/bin/apt-btrfs-snapshot", "snapper": "/etc/snapper/configs/root",
    "timeshift-autosnap-apt": "/usr/bin/timeshift-autosnap-apt", "zsys-system-autosnapshot": "/usr/libexec/zsys-system-autosnapshot",
}


class Refused(Exception):
    """Why it is not done: a word for the app, and what else it needs to say it."""

    def __init__(self, why, **more):
        super().__init__(why)
        self.answer = {"error": why, **more}


def call(*command):
    """What it answers and what it complains of apart: dpkg warns of packages nobody asked about."""
    return subprocess.run(command, env=ENVIRONMENT, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace")


def complaints(output, most=16):
    """What a program said went wrong, with the lines around it, where the reason stands; its last lines when it marks nothing."""
    lines = [line.rstrip() for line in output.splitlines() if line.strip()]
    marked = [at for at, line in enumerate(lines) if re.match(r"(E:|W:|Err:|dpkg: (error|warning))", line)]
    told = sorted({near for at in marked for near in range(at - 2, at + 2) if 0 <= near < len(lines)})
    return "\n".join(list(dict.fromkeys(lines[at] for at in told))[:most] if marked else lines[-most:])[:2000]


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# What there is to install.

def plan():
    simulated = call("apt-get", "-s", *UPGRADE)
    if simulated.returncode != 0:
        raise Refused("broken", detail=complaints(simulated.stdout + simulated.stderr))
    packages, waiting, listed = [], [], False
    for line in simulated.stdout.splitlines():
        found = INSTALLS.match(line)
        if found:
            name, old, new, origin = found.groups()
            packages.append({"name": name, **({"from": old} if old else {}), "to": new, "security": "-security" in origin})
        listed = line in WAITING or (listed and line.startswith("  "))
        if listed and line not in WAITING:
            waiting += line.split()
    unfinished = cut_off()
    exact = sorted(f"{each['name']} {each.get('from', '')} {each['to']}" for each in packages) + ["unfinished"] * unfinished
    return {"plan": hashlib.sha256("\n".join(exact).encode()).hexdigest(), "packages": packages, "keptBack": waiting, "unfinished": unfinished}


def cut_off():
    """Whether an installation was, by a power failure for example. It is finished first, also when there is nothing else to do."""
    states = call("dpkg-query", "-W", "-f", "${db:Status-Abbrev}\n").stdout
    return bool(os.listdir("/var/lib/dpkg/updates")) or re.search(r"^.[HUFWt]", states, re.M) is not None


def download_bytes():
    listed = call("apt-get", "--print-uris", "-y", "-qq", *UPGRADE).stdout
    return sum(int(size) for size in re.findall(r"^'[^']+' \S+ (\d+)", listed, re.M))


def boot_bytes(packages):
    """What a new kernel takes on /boot, by the largest one there; 0 where /boot has no disk of its own."""
    if not os.path.ismount("/boot") or not any(each["name"].startswith("linux-image-") and "from" not in each for each in packages):
        return 0
    return sum(max([os.path.getsize(path) for path in glob.glob(f"/boot/{kind}-*")] or [0]) for kind in ("vmlinuz", "initrd.img"))


def space(packages, download):
    """The first disk that is too small for it, if one is. An unpacked package takes about three times what is downloaded."""
    for path, needed in ((("/var/cache/apt/archives" if os.path.isdir("/var/cache/apt/archives") else "/"), download), ("/usr", 3 * download + 200_000_000), ("/boot", boot_bytes(packages))):
        free = shutil.disk_usage(path).free
        if needed > free:
            return {"path": path, "neededBytes": needed, "freeBytes": free}
    return None


def restart():
    """Whether the system waits for one, and because of what: said by the packages themselves."""
    try:
        with open("/run/reboot-required.pkgs", encoding="utf-8") as file:
            because = sorted(set(file.read().split()))
    except OSError:
        because = []
    return {"needed": os.path.exists("/run/reboot-required"), "for": because}


def snapshot():
    hooks = call("apt-config", "dump", "DPkg::Pre-Invoke").stdout
    return next((name for name, needs in SNAPSHOTS.items() if name in hooks and os.path.exists(needs)), None)


def installs_now():
    """Whether another program installs something, asked without root: what there is to install changes with every moment then, and
    what it is at looks like something that was cut off. Only root may open the lock, but everybody sees who holds which."""
    number = os.stat(INSTALLING).st_ino if os.path.exists(INSTALLING) else None
    with open("/proc/locks", encoding="utf-8") as file:
        # "3: POSIX  ADVISORY  WRITE 4711 08:30:1051 0 EOF", and with "->" before it whoever waits for that one.
        return any(line.split()[-3].endswith(f":{number}") for line in file)


def fetched_at(*stamps):
    """When the lists were last fetched; 0 when nobody knows."""
    return max([os.stat(each).st_mtime for each in stamps if os.path.exists(each)], default=0)


def look():
    if installs_now():
        raise Refused("busy")
    found = plan()
    download = download_bytes() if found["packages"] else 0
    lists_at = fetched_at(FETCHED, FETCHED_BY_SYSTEM)
    told = datetime.fromtimestamp(lists_at, timezone.utc).isoformat(timespec="seconds")
    return {
        **found, "downloadBytes": download, "tooSmall": space(found["packages"], download), "restart": restart(), "snapshot": snapshot(),
        **({"listsAt": told} if lists_at else {}),
        **({"problem": f"The system there last fetched its lists of packages {told}." if lists_at else "Nobody knows when the system there last fetched its lists of packages."}
           if time.time() - lists_at > OLD_SECONDS else {}),
    }


def refresh():
    if 0 <= time.time() - fetched_at(FETCHED) < FRESH_SECONDS:
        return {}
    fetched = call("apt-get", "-q", "-o", "DPkg::Lock::Timeout=60", "update")
    said = fetched.stdout + fetched.stderr
    # What it says when a list is missing. It warns of other things too: of an old key, for years on many systems.
    if fetched.returncode != 0 or "Some index files failed to download" in said:
        return {"problem": complaints(said)}
    os.makedirs(FOLDER, exist_ok=True)
    with open(FETCHED, "w", encoding="utf-8") as file:
        file.write(f"{now()}\n")
    return {}


# Who may install without the password.

def person():
    """Whoever started it through polkit: where it stands that they may, and what is written there. The number of an account that
    is removed goes to the next one that is made, so their name stands in it."""
    number = int(os.environ["PKEXEC_UID"])
    return f"{ALLOWED}/{number}", f"{pwd.getpwuid(number).pw_name}\n"


def allow():
    path, name = person()
    os.makedirs(ALLOWED, exist_ok=True)
    with open(path, "w", encoding="utf-8") as file:
        file.write(name)
    return {}


def disallow():
    path, _ = person()
    if os.path.exists(path):
        os.remove(path)
    return {}


def install_allowed(wanted):
    path, name = person()
    with open(path if os.path.exists(path) else os.devnull, encoding="utf-8") as file:
        if file.read() != name:
            raise Refused("not_allowed")
    return install(wanted)


# The installation.

def last():
    """The installation that goes on, or the one before."""
    try:
        with open(STATE, encoding="utf-8") as file:
            return json.load(file)
    except (OSError, ValueError):
        return {}


def runs():
    """Asked of the process itself: while the updates renew systemd, that one says for a moment that nothing runs."""
    state = last()
    try:
        with open(f"/proc/{state['pid']}/cmdline", encoding="utf-8") as file:
            return state["state"] == "running" and os.path.basename(__file__) in file.read()
    except (KeyError, OSError):
        return False


def another_installs():
    with open(INSTALLING, "a", encoding="utf-8") as file:
        try:
            fcntl.lockf(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return True
    return False


def for_root(path, flags):
    """Not for everybody: what a package prints, and a lock, which whoever may read it can hold as well."""
    return os.open(path, flags, 0o600)


def hold_lists():
    """For as long as this is open nobody fetches others. apt reads them once more when it installs, and until then it can wait
    for another program: with other lists it would install something else than what was approved."""
    file = open(f"{LISTS}/lock", "a", encoding="utf-8", opener=for_root)
    for _ in range(120):
        try:
            fcntl.lockf(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return file
        except OSError:
            time.sleep(1)
    raise Refused("busy", detail="Another program was fetching the lists of packages all the time.")


def somebody_waits():
    """Whether the app does, for the answer. Once the password is typed it cannot end this any more: when somebody says stop, or
    when it ends itself, it only goes away."""
    output = select.poll()
    output.register(sys.stdout, 0)
    return not output.poll(0)


def install(wanted):
    """Starts it, if it is still what was approved. It takes minutes, and nobody waits for it here."""
    os.makedirs(FOLDER, exist_ok=True)
    with open(f"{FOLDER}/lock", "w", encoding="utf-8", opener=for_root) as lock:
        fcntl.lockf(lock, fcntl.LOCK_EX)  # one after the other, for two at once
        if runs():
            raise Refused("running")
        if another_installs():
            raise Refused("busy")
        found = plan()
        if found["plan"] != wanted:
            raise Refused("changed")
        too_small = space(found["packages"], download_bytes())
        if too_small:
            raise Refused("space", **too_small)
        state = {"state": "running", "plan": wanted, "startedAt": now(), "total": len(found["packages"]), "percent": 0}
        if not somebody_waits():
            raise Refused("stopped")
        write(state)
        started = call(
            # A name of its own each time: whatever a package leaves running keeps the one before.
            "systemd-run", "--quiet", "--collect", f"--unit={UNIT}-{int(time.time())}", "--description=Updates of the system, started with StarlingAI",
            # Asked to end, by a shutdown for example, it goes on to its end, and the system waits for that.
            "-p", "KillMode=process", "-p", "TimeoutStopSec=30min",
            sys.executable, "-IB", os.path.realpath(__file__), "run", wanted)
        for _ in range(100):
            if started.returncode != 0 or last() != state:
                break
            time.sleep(0.1)
        if last() == state:
            detail = complaints(started.stdout + started.stderr)
            write({**state, "state": "failed", "failed": [], "endedAt": now(), "detail": detail, "restart": restart()})
            raise Refused("not_started", detail=detail)
        return {"started": True, "total": state["total"], "startedAt": state["startedAt"]}


def write(state):
    with open(f"{STATE}.new", "w", encoding="utf-8") as file:
        json.dump(state, file)
    os.replace(f"{STATE}.new", STATE)


def versions(names):
    """What is installed of them, and ready for use."""
    native = call("dpkg", "--print-architecture").stdout.strip()
    listed = call("dpkg-query", "-W", "-f", "${db:Status-Abbrev}\t${binary:Package}\t${Version}\n", *names).stdout if names else ""
    known = [line.split("\t") for line in listed.splitlines()]
    return {name.removesuffix(f":{native}"): version for state, name, version in known if state[1] == "i"}


def follow(status, state, lists):
    """Writes down how far apt is, once a second at most. When it says its first word it has read the lists, and whoever wants to
    fetch others may: some packages do while they are set up."""
    written = 0.0
    for line in status:
        lists.close()
        kind, _, rest = line.partition(":")
        what, _, rest = rest.partition(":")
        percent = re.match(r"[\d.]+", rest)
        if kind not in ("dlstatus", "pmstatus") or not percent or time.monotonic() - written < 1:
            continue
        written = time.monotonic()
        write({**state, "step": "download" if kind == "dlstatus" else "install", "percent": round(float(percent.group())), **({"package": what} if kind == "pmstatus" else {})})


def upgrade(state, unfinished, lists):
    """Exit code and output. Its own words on how far it is come through a pipe beside the output."""
    reads, writes = os.pipe()
    options = [f"-oDpkg::Options::={option}" for option in KEEP_SETTINGS]
    # The output goes into a file: a pipe would be held open by whatever a package leaves running. That one goes on writing into
    # the file it has, so each time it is a new one.
    if os.path.exists(LOG):
        os.remove(LOG)
    with open(LOG, "w+", encoding="utf-8", errors="replace", opener=for_root) as log:
        if unfinished:
            subprocess.run(["dpkg", *KEEP_SETTINGS, "--configure", "-a"], env=ENVIRONMENT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        with subprocess.Popen(
                ["apt-get", "-y", "-q", *options, f"-oAPT::Status-Fd={writes}", "-oDPkg::Lock::Timeout=120", "-oDpkg::Use-Pty=0", *UPGRADE],
                env=ENVIRONMENT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, pass_fds=[writes]) as child:
            os.close(writes)
            with os.fdopen(reads, encoding="utf-8", errors="replace") as status:
                follow(status, state, lists)
        log.seek(0)
        return child.returncode, log.read()


def run(wanted):
    signal.signal(signal.SIGTERM, lambda *_: None)
    state = {**last(), "pid": os.getpid()}
    write(state)
    end = {"state": "failed", "failed": []}
    awake = None
    try:
        # For as long as it holds the pipe the computer neither sleeps nor, unless somebody insists, shuts down.
        awake = subprocess.Popen(["systemd-inhibit", "--what=shutdown:sleep", "--mode=block", "--who=StarlingAI", "--why=Updates are being installed", "cat"], stdin=subprocess.PIPE)
        with hold_lists() as lists:
            found = plan()
            if found["plan"] != wanted:
                end["error"] = "changed"
                return
            code, output = upgrade(state, found["unfinished"], lists)
        have = versions([each["name"] for each in found["packages"]])
        failed = [each["name"] for each in found["packages"] if have.get(each["name"]) != each["to"]]
        end = {
            "state": "failed" if code != 0 or failed else "done", "packages": found["packages"], "failed": failed,
            **({"detail": complaints(output)} if code != 0 or failed else {}),
        }
    except Exception as error:  # said to the person, who would otherwise wait for good
        end["detail"] = f"{type(error).__name__}: {error}" if not isinstance(error, Refused) else error.answer.get("detail", str(error))
    finally:
        write({**{key: state[key] for key in ("plan", "startedAt", "total")}, **end, "endedAt": now(), "restart": restart()})
        if awake:
            awake.communicate()


TASKS = {"look": look, "refresh": refresh, "install": install, "install-allowed": install_allowed, "allow": allow, "disallow": disallow, "run": run}


def main(task, *given):
    os.umask(0o022)
    try:
        answer = TASKS[task](*given)
    except Refused as refusal:
        answer = refusal.answer
    if answer is not None:
        print(json.dumps(answer))


if __name__ == "__main__":
    main(*sys.argv[1:])
