# GraftKit

A mod manager for [Graft](https://github.com/Brendan-Black/Graft) mods and a toolkit for the Minecraft server they run on.

- **Share mods with friends' Macs** over the local network. A friend runs one command; their Mac then matches the
  server exactly: Graft, every published mod, and a launcher installation that starts the game with Graft.
- **Run the server** from a web dashboard with a live console you can type commands into.
- **Drive the server with short actions**: build a varied house or a whole village, raise an army of pets, gear a player
  up, start a raid. One action replaces hundreds of hand-written commands.

![The GraftKit dashboard: the server console, the toolkit, sharing with Macs, and the mod list](docs/dashboard.jpg)

*The dashboard, with sample data.*

Only Graft mods (jars with `graft.mod.properties`) are published or shared, and only over the local network.

## Setting up

You need Windows with Node 24.2 or later, PowerShell 7 (`pwsh`), and a Minecraft server folder with Graft
(`graft.jar` next to the vanilla `server.jar`) and RCON switched on in `server.properties`.

1. Copy `graftkit.example.json` to `graftkit.json` and fill in the server folder, where your Graft mod projects live
   (`modRoots`), the ports, and the name of the launcher installation friends get.
2. Run `graftkit help` (or `node src\cli.ts help`).

GraftKit runs with **Windows** Node even when its code sits in WSL, because the server, its RCON console, the firewall
and the network a friend's Mac reaches are all on the Windows side; WSL's NAT network reaches none of them. Run it by
its Windows path, for example `node \\wsl.localhost\<distro>\home\<you>\GraftKit\src\cli.ts help`. Mod projects that
live in WSL are built in WSL (`wsl.exe -d <distro> --cd <project> -- ./gradlew build`).

To let Claude Code drive the server with these actions, copy `skill/SKILL.md` to `~/.claude/skills/graftkit/SKILL.md`
and change its paths and player names to yours.

## Commands

```
graftkit dashboard                 web dashboard on http://127.0.0.1:8770: server, console, mods, sharing, toolkit
graftkit server start|stop|status
graftkit share                     share with Macs until Ctrl+C
graftkit mods [list|build <project>|publish <project|jar>|unpublish <jar>]
graftkit <action> ...              see `graftkit help`: status, cmd, house, village, army, pets, immortal, gear, raid, title
```

`server start` opens the server in a console window of its own, running as you. Its port is open in the firewall to
local networks only while it runs (one admin prompt to open, one to close). Sharing does the same for its port, 8765.

## A friend's Mac

With sharing on, the friend runs, in Terminal (the dashboard shows the exact line to copy):

```console
$ curl -fsSL http://<pc>:8765/sync | bash
```

It installs Graft in `~/graft`, syncs `~/Library/Application Support/minecraft/mods` to the server's mods (removing
mods it installed itself, and moving any other mod to `mods-set-aside`, since the server refuses players whose mods
differ), adds a "Graft (26.3)" installation to the launcher and selects it, then opens the Minecraft Launcher so Play
starts the game with Graft. The launcher rewrites its settings when it quits, so if it's open the script asks it to quit
(macOS may ask once whether Terminal may control Minecraft), waits up to a minute, and opens it again afterwards; it never
force-quits it. If the game itself is running, the installation is left for the next run. Running it again updates
everything. If the game crashes,
`curl -fsSL http://<pc>:8765/debug | bash` sends a report back; it shows up in the dashboard.

The scripts in `mac/` are fixed files with one slot, `@SHARE_URL@`, which the share fills with its own address: the
address of this machine that the Mac connected to, taken from the operating system's own list of interfaces (never from
the request), checked against a pattern with no shell metacharacters, and inside single quotes. Everything else comes
from the mod list as data. An address given as the script's first argument takes the slot's place.

### The desktop shortcut

The sync leaves **Update Minecraft Mods** on the Mac's desktop, so from then on updating is a double-click, with sharing
on. A Mac that synced before the shortcut existed gets it by running the line above once more.

- It's a `.command` file, which macOS opens in Terminal. It holds no copy of the sync: it downloads the current
  `/sync` whole, then runs it, and waits for a key at the end. If the PC doesn't answer, it says what to check and
  changes nothing.
- It uses the address the last sync used. If that doesn't answer, it tries `<pc name>.local`, which Windows answers for
  itself on a private network; the name is the `host` line in `/manifest.txt`. A sync that gets through that way writes
  the new address into the shortcut. If neither works, run the line above with the new address.
- Every sync refreshes it in place, even if it was renamed, and puts it back if it was deleted. A file of the same name
  that isn't GraftKit's is left alone, and the shortcut is called `Update Minecraft Mods (GraftKit)` instead.
- Its picture is `mac/icon.png`, served as `/icon.png` and drawn by `node mac/icon.ts`. The sync has macOS attach it to the
  file, and hides `.command` from the name. If that fails, the sync says so and the shortcut works without it.
- macOS may ask once whether Terminal may use the Desktop folder. If that's refused, the sync says so and carries on.
  A file made on the Mac isn't quarantined, so Gatekeeper has nothing to ask about.

### The storyteller bridge

If the Mac has the OpenAI Codex CLI (`npm install -g @openai/codex` or `brew install --cask codex`, then `codex login`)
and Node, the sync also sets up `~/graft/storyteller.cjs`: a small server on port 8766 that runs the friend's own Codex
for the server's AiStoryTeller mod, so stories use her Codex login and the PC needs no API key. Without them the sync
says what to install and carries on; nothing about the storyteller ever fails the sync.

- Every request needs `Authorization: Bearer <token>`; the token is 32 random bytes in `~/graft/storyteller-token`
  (mode 600), made on first run and kept. `GET /health` gives the Codex version and whether a story is running;
  `POST /story` with `{"prompt": "..."}` runs `codex exec` read-only at low reasoning effort
  (`-c model_reasoning_effort="low"`, for quicker answers) in an empty folder, prompt on stdin, and answers
  `{"narration": "...", "commands": ["..."]}` (or a 502 with a short reason; one story at a time, 4-minute limit).
- On start and every minute it registers with the share (`POST /storyteller/register` with its port and token). The
  share takes the address from the connection itself, accepts only private IPv4 addresses, and writes
  `config/aistoryteller/bridge.json` in the server folder for the mod. The dashboard shows a registration only when the
  address changes.
- Registration is trust on first use: once `bridge.json` exists, the share accepts only the bridge whose token is in it
  (the bridge keeps its token, so it carries on registering when the Mac's address changes) and refuses anything else
  on the network with a 403 saying how to reset. To connect a different Mac, or one that lost its token, delete
  `config/aistoryteller/bridge.json` in the server folder; the next bridge to register is trusted.
- launchd runs it, from a LaunchAgent the sync writes, `~/Library/LaunchAgents/net.graftkit.storyteller.plist`: the
  Node and Codex the sync found (their folders on its `PATH`), started at login (`RunAtLoad`) and again if it stops
  (`KeepAlive`), logging to `~/graft/storyteller.log` (never the token or whole prompts). The sync loads it with
  `launchctl bootstrap gui/<uid>` (or `launchctl load` on an older macOS), and rerunning the sync rewrites and reloads
  it, so a new share address or Node is picked up. A bridge started the old way, with `nohup`, is stopped first. macOS
  may announce a new background item named node the first time; it must stay allowed in System Settings > General >
  Login Items. To remove it: `launchctl bootout gui/$(id -u)/net.graftkit.storyteller` and delete the plist.

## Developing

GraftKit is written in TypeScript, and Node runs the `.ts` files as they are (it strips the types), so there is no
build step and running GraftKit needs nothing installed. Only checking the types needs the TypeScript 7 compiler:

```console
$ npm install
$ npm run typecheck
$ npm test
```

The code sticks to TypeScript that Node can strip (`erasableSyntaxOnly`): no enums, namespaces or parameter
properties. `mac/profile.cjs` stays plain JavaScript, since a friend's Mac runs it with `osascript -l JavaScript`; the
share serves it as `/profile.js`. `mac/storyteller.cjs` is plain CommonJS for Node 18 or later with no dependencies,
since it runs on the Mac as downloaded.

The tests bring what they need: a pseudo RCON server that behaves like the vanilla one where it matters (one packet per read,
long replies split into 4096-byte packets), throwaway server folders and jars, and `sync.sh` run in bash against a live
share with the macOS-only tools (`shasum`, `osascript`, `pgrep`, `open`, and a `launchctl` that starts what the
LaunchAgent says) and `codex` replaced on `PATH`. The Windows pieces (firewall rules,
starting the server) are thin PowerShell scripts in `win/` and are checked by hand.
