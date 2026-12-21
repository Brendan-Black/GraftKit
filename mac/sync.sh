#!/bin/bash
# GraftKit sync for macOS:  curl -fsSL http://<pc>:8765/sync | bash
# Makes this Mac's Minecraft match the server's Graft mods: installs or updates Graft and every published mod, removes
# mods it installed earlier that the server no longer has, sets any other mod aside, sets up and selects the launcher
# installation (closing the launcher for that if it's open), then opens the launcher ready to play. If Codex is installed it
# also sets up the storyteller bridge for the server's AiStoryTeller mod, as a LaunchAgent that starts at login. Safe to rerun.
# Leaves "Update Minecraft Mods" on the desktop: double-clicking it runs this again.
# The share fills in its own address below; an address given as the first argument takes its place.
set -u
SHARE_URL='@SHARE_URL@'
BASE="${1:-$SHARE_URL}"
LOG=""
say() { echo "$*"; LOG="$LOG$*"$'\n'; }
# A report that can't be sent mustn't fail the sync; the person running it already sees everything on screen.
report() { printf '%s\n%s' "$1" "$LOG" | curl -fsS --max-time 10 --data-binary @- "$BASE/report?kind=sync" >/dev/null 2>&1 || true; }
fail() { say "Problem: $*"; report "sync FAILED: $*"; exit 1; }
[[ "$BASE" =~ ^http://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo "usage: curl -fsSL http://<pc>:8765/sync | bash"; exit 2; }
HOST="${BASE#http://}"; HOST="${HOST%%:*}"

MCDIR="$HOME/Library/Application Support/minecraft"
GRAFT_DIR="$HOME/graft"
MODS="$MCDIR/mods"
STATE="$GRAFT_DIR/graftkit-managed.txt"

sum() { shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1; }
have() { [ -f "$1" ] && [ "$(sum "$1")" = "$2" ]; }
fetch() { # url destination sha256: download beside the destination, check, then move into place
  local tmp="$2.part"
  curl -fsS --max-time 600 -o "$tmp" "$1" || { rm -f "$tmp"; return 1; }
  [ "$(sum "$tmp")" = "$3" ] || { rm -f "$tmp"; say "  checksum mismatch for $(basename "$2")"; return 1; }
  mv -f "$tmp" "$2"
}

echo "GraftKit: syncing with $HOST"
mkdir -p "$GRAFT_DIR" "$MODS" || fail "could not create $GRAFT_DIR or $MODS"
MANIFEST="$(curl -fsS --max-time 20 "$BASE/manifest.txt")" || fail "could not reach $BASE. Is sharing switched on, and is this Mac on the same network?"

MCVER="" PROFILE_NAME="" PC_NAME="" WANT="" added=0 updated=0 same=0 removed=0
while IFS=$'\t' read -r kind a b c d e; do
  case "$kind" in
    minecraft) MCVER="$a" ;;
    profile) PROFILE_NAME="$a" ;;
    host) [[ "$a" =~ ^[A-Za-z0-9-]+$ ]] && PC_NAME="$a" ;;
    graft)
      if have "$GRAFT_DIR/graft.jar" "$a"; then say "Graft: up to date"
      else fetch "$BASE/files/graft.jar" "$GRAFT_DIR/graft.jar" "$a" || fail "could not download graft.jar"; say "Graft: installed"; fi ;;
    mod)
      file="$c"
      [[ "$file" =~ ^[A-Za-z0-9._+-]+\.jar$ ]] || fail "the server listed an odd file name: $file"
      WANT="$WANT$file"$'\n'
      if have "$MODS/$file" "$a"; then same=$((same+1)); say "  = $file"
      else
        existed=0; [ -f "$MODS/$file" ] && existed=1
        fetch "$BASE/files/mods/$file" "$MODS/$file" "$a" || fail "could not download $file"
        if [ "$existed" = 1 ]; then updated=$((updated+1)); say "  ~ $file (updated)"; else added=$((added+1)); say "  + $file"; fi
      fi ;;
  esac
done <<< "$MANIFEST"
[ -n "$MCVER" ] && [ -n "$PROFILE_NAME" ] || fail "the server's mod list was empty or unreadable"

# Remove mods GraftKit installed earlier that the server no longer publishes. Mods it didn't install are left alone.
if [ -f "$STATE" ]; then
  while IFS= read -r old; do
    [ -z "$old" ] && continue
    if ! printf '%s' "$WANT" | grep -Fxq -- "$old" && [ -f "$MODS/$old" ]; then
      rm -f "$MODS/$old" && removed=$((removed+1)) && say "  - $old (no longer on the server)"
    fi
  done < "$STATE"
fi
printf '%s' "$WANT" > "$STATE.tmp" && mv -f "$STATE.tmp" "$STATE" || fail "could not record which mods GraftKit installed"

# Graft servers refuse players whose mods differ, so anything extra moves to mods-set-aside, where it's kept.
ASIDE="$MCDIR/mods-set-aside"
aside=0
for f in "$MODS"/*.jar; do
  [ -e "$f" ] || continue
  name="$(basename "$f")"
  printf '%s' "$WANT" | grep -Fxq -- "$name" && continue
  mkdir -p "$ASIDE" || fail "could not create $ASIDE"
  mv -f "$f" "$ASIDE/$name" || fail "could not move $name to $ASIDE"
  aside=$((aside+1)); say "  > $name (not on the server; moved to mods-set-aside)"
done

# The desktop shortcut: a .command file, which macOS opens in Terminal on a double-click. It fetches this script from the
# PC afresh each time, so it only has to know where the PC is: the address used now and, if that stops answering, the
# PC's name. It's a convenience, so nothing in this section fails the sync.
SHORTCUT_NAME="Update Minecraft Mods"
SHORTCUT_MARK="# GraftKit desktop shortcut. Every sync rewrites this file." # its second line, which is how it's recognised
SHORTCUT_NOTE="" SHORTCUT_FILE="" SHORTCUT_WRITTEN=0
shortcut_text() { # both values are checked against patterns without quotes in them, so they're safe in single quotes
  local by_name="" port="${BASE#http://$HOST}" # ":8765", or nothing
  [ -n "$PC_NAME" ] && by_name="http://$PC_NAME.local$port"
  printf '%s\n' '#!/bin/bash' "$SHORTCUT_MARK" "PC='$BASE'" "PC_BY_NAME='$by_name'"
  cat <<'SHORTCUT'
SCRIPT=""
trap '[ -n "$SCRIPT" ] && rm -f "$SCRIPT"' EXIT
update() {
  local from answered=0
  echo; echo "Updating Minecraft mods. Looking for the Minecraft PC..."; echo
  SCRIPT="$(mktemp "${TMPDIR:-/tmp}/graftkit-update.XXXXXX")" || { echo "This Mac couldn't make a temporary file. Is its disk full?"; return 1; }
  for from in "$PC" "$PC_BY_NAME"; do
    [ -n "$from" ] || continue
    : > "$SCRIPT"
    # Downloaded whole before any of it runs. curl fails if the download is cut short.
    curl -4 -fsS --connect-timeout 5 --max-time 30 -o "$SCRIPT" "$from/sync" 2>/dev/null
    case "$?" in
      0) if grep -q '^# GraftKit sync' "$SCRIPT"; then
           if bash "$SCRIPT" < /dev/null; then
             echo; echo "ALL DONE. Your Minecraft mods are up to date."; return 0
           fi
           echo; echo "THE UPDATE DIDN'T FINISH. The reason is above. Once that's sorted out, double-click the shortcut again."; return 1
         fi ;;
      22) answered=1 ;;
    esac
  done
  if [ "$answered" = 1 ]; then
    echo "THE MINECRAFT PC HAS A PROBLEM: it answered, but couldn't send the update."
    echo "Ask whoever looks after it to check its mod sharing, then double-click the shortcut again."
  else
    echo "COULDN'T REACH THE MINECRAFT PC, so nothing was changed. Please check that:"
    echo "  - the PC is on and awake"
    echo "  - mod sharing is switched on there"
    echo "  - this Mac is on the same Wi-Fi or network as the PC"
    echo "Then double-click the shortcut again. (It looked at $PC${PC_BY_NAME:+ and $PC_BY_NAME})"
  fi
  return 1
}
# One line, so bash has read all it needs before the sync replaces this file. Keys pressed during the update are dropped.
update; code="$?"; echo; while read -r -s -t 1 -n 1 _; do :; done; echo "Press any key to finish."; read -r -s -n 1 _; exit "$code"
SHORTCUT
}
shortcut_ours() { [ -f "$1" ] && sed -n 2p "$1" 2>/dev/null | grep -Fqx -- "$SHORTCUT_MARK"; }
make_shortcut() { # prints nothing; leaves what to tell the person in SHORTCUT_NOTE
  local desk="$HOME/Desktop" part="$GRAFT_DIR/shortcut.part" target="" new=0 f out
  # Listing comes first: when macOS keeps Terminal out of the Desktop, this is what fails.
  if ! out="$(ls "$desk/" 2>&1 >/dev/null)"; then SHORTCUT_NOTE="$out"; return 1; fi
  for f in "$desk"/*.command; do # an earlier one, even if it was renamed
    if shortcut_ours "$f"; then target="$f"; break; fi
  done
  if [ -z "$target" ]; then
    new=1
    for f in "$desk/$SHORTCUT_NAME.command" "$desk/$SHORTCUT_NAME (GraftKit).command"; do
      if [ ! -e "$f" ] && [ ! -L "$f" ]; then target="$f"; break; fi # never over somebody else's file
    done
    [ -n "$target" ] || { SHORTCUT_NOTE="other files there already have its name"; return 1; }
  fi
  if ! out="$( { shortcut_text > "$part" && chmod 755 "$part"; } 2>&1)"; then rm -f "$part"; SHORTCUT_NOTE="$out"; return 1; fi
  if [ -x "$target" ] && cmp -s "$part" "$target"; then rm -f "$part"; SHORTCUT_FILE="$target"; return 0; fi
  if ! out="$(mv -f "$part" "$target" 2>&1)"; then rm -f "$part"; SHORTCUT_NOTE="$out"; return 1; fi
  SHORTCUT_FILE="$target" SHORTCUT_WRITTEN=1
  [ "$new" = 0 ] || SHORTCUT_NOTE="Next time, just double-click \"$(basename "$target" .command)\" on the desktop to update."
}
# The shortcut's picture, which macOS keeps with the file, and hiding ".command" from its name. A file that was just
# written has neither, so they're set then, and when the picture itself has changed. The copy in ~/graft is the picture
# that was last set, so one that couldn't be set is tried again by the next sync.
dress_shortcut() { # prints what went wrong
  local icon="$GRAFT_DIR/shortcut-icon.png" part="$GRAFT_DIR/shortcut-icon.part"
  curl -fsS --max-time 20 -o "$part" "$BASE/icon.png" 2>&1 || { rm -f "$part"; return 1; }
  if [ "$SHORTCUT_WRITTEN" = 0 ] && cmp -s "$part" "$icon"; then rm -f "$part"; return 0; fi
  rm -f "$icon"
  osascript -l JavaScript -e 'ObjC.import("AppKit");
    function run(argv) {
      const image = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
      if (image.isNil()) throw new Error("the picture could not be read");
      if (!$.NSWorkspace.sharedWorkspace.setIconForFileOptions(image, argv[1], 0)) throw new Error("macOS would not set it");
      $.NSFileManager.defaultManager.setAttributesOfItemAtPathError($({ NSFileExtensionHidden: true }), argv[1], null);
    }' "$part" "$1" 2>&1 >/dev/null < /dev/null || { rm -f "$part"; return 1; } # /dev/null: it mustn't read this script
  mv -f "$part" "$icon" 2>&1
}
[ -e "$HOME/Desktop/$SHORTCUT_NAME.command" ] || echo "Adding a desktop shortcut. If macOS asks whether Terminal may use the Desktop folder, choose Allow (or OK)."
if ! make_shortcut; then
  SHORTCUT_NOTE="Desktop shortcut: not added ($SHORTCUT_NOTE). Everything else carried on. If macOS is blocking it, turn on Desktop Folder for Terminal in System Settings > Privacy & Security > Files and Folders, then run this again."
elif ! out="$(dress_shortcut "$SHORTCUT_FILE")"; then
  say "Desktop shortcut: it works, but its picture could not be set ($out)"
fi

# The storyteller bridge: a small server (storyteller.cjs) that runs this Mac's own Codex for the server's
# AiStoryTeller mod. It's optional, so nothing in this section fails the sync. A LaunchAgent runs it: launchd starts it
# whenever this Mac logs in and again if it stops, and rerunning the sync rewrites and reloads it. Its token stays in its
# own file and is never printed.
STORY_STATE="skipped"
STORY_PORT="${STORYTELLER_PORT:-8766}"
STORY_JS="$GRAFT_DIR/storyteller.cjs"
STORY_PID="$GRAFT_DIR/storyteller.pid" # left by syncs before the LaunchAgent, which started the bridge with nohup
STORY_TOKEN="$GRAFT_DIR/storyteller-token"
STORY_LOG="$GRAFT_DIR/storyteller.log"
STORY_LABEL="net.graftkit.storyteller"
STORY_PLIST="$HOME/Library/LaunchAgents/$STORY_LABEL.plist"
STORY_DOMAIN="gui/$(id -u)"
# Only ever stop our own bridge: a pid file outlives a restart, and the number may since belong to something else.
story_ours() { local cmd; cmd="$(ps -p "$1" -o command= 2>/dev/null)" && [[ "$cmd" == *node*"$STORY_JS"* ]]; }
story_health() { [ -s "$STORY_TOKEN" ] && curl -fsS --max-time 2 -H "Authorization: Bearer $(cat "$STORY_TOKEN")" "http://127.0.0.1:$STORY_PORT/health" 2>/dev/null; }
# Codex and Node are often installed where this script's PATH doesn't reach: nvm, a custom npm prefix or a PATH set only
# in ~/.zshrc, or the Codex app's own copy. So ask the login shell, then look in the usual places. A program that's
# found has its folder put first on PATH, for the bridge and for `codex login status`.
story_find() {
  local p d
  p="$(command -v "$1" 2>/dev/null)" && [ -x "$p" ] && { echo "$p"; return 0; }
  p="$("${SHELL:-/bin/zsh}" -lic "command -v $1" 2>/dev/null < /dev/null | grep '^/' | tail -n 1)"
  [ -n "$p" ] && [ -x "$p" ] && { echo "$p"; return 0; }
  for d in /opt/homebrew/bin /usr/local/bin "$HOME/.npm-global/bin" "$HOME/.local/bin" "$HOME/.volta/bin" "$HOME/.bun/bin" \
      "$HOME"/.nvm/versions/node/*/bin "$HOME/Library/pnpm" /Applications/Codex.app/Contents/Resources \
      /Applications/Codex.app/Contents/MacOS; do
    [ -x "$d/$1" ] && [ ! -d "$d/$1" ] && { echo "$d/$1"; return 0; }
  done
  # An app may carry its own copy deeper inside its bundle.
  p="$(find /Applications "$HOME/Applications" -maxdepth 6 -type f -name "$1" -perm -u+x 2>/dev/null | head -n 1)"
  [ -n "$p" ] && { echo "$p"; return 0; }
  return 1
}
# What the search saw, for the report when Codex isn't found; names only, nothing private.
story_clues() {
  say "  looked for codex: PATH=$PATH"
  say "  login shell (${SHELL:-none}) says: $("${SHELL:-/bin/zsh}" -lic 'type codex' 2>&1 < /dev/null | tail -n 1)"
  say "  apps: $(ls /Applications "$HOME/Applications" 2>/dev/null | grep -i -E 'codex|chatgpt|openai' | tr '\n' ' ')"
  say "  npm prefix: $(npm config get prefix 2>/dev/null || echo 'no npm')"
}
story_xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
# The LaunchAgent, given node and the PATH to run it with: node runs the bridge from ~/graft, registering with this
# share, and launchd keeps it running from login and logs to ~/graft/storyteller.log.
story_plist() {
  printf '<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>%s</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>%s</string>
\t\t<string>%s</string>
\t\t<string>%s</string>
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>PATH</key>
\t\t<string>%s</string>
\t\t<key>STORYTELLER_PORT</key>
\t\t<string>%s</string>
\t</dict>
\t<key>WorkingDirectory</key>
\t<string>%s</string>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ThrottleInterval</key>
\t<integer>30</integer>
\t<key>ProcessType</key>
\t<string>Background</string>
\t<key>StandardOutPath</key>
\t<string>%s</string>
\t<key>StandardErrorPath</key>
\t<string>%s</string>
</dict>
</plist>
' "$(story_xml "$STORY_LABEL")" "$(story_xml "$1")" "$(story_xml "$STORY_JS")" "$(story_xml "$BASE")" "$(story_xml "$2")" \
    "$(story_xml "$STORY_PORT")" "$(story_xml "$GRAFT_DIR")" "$(story_xml "$STORY_LOG")" "$(story_xml "$STORY_LOG")"
}
# launchctl's newer verbs first, then the older ones that every macOS still has. bootstrap can fail for a moment while
# a service that was just booted out winds down, so it gets a few tries.
story_unload() { launchctl bootout "$STORY_DOMAIN/$STORY_LABEL" >/dev/null 2>&1 || launchctl unload "$STORY_PLIST" >/dev/null 2>&1 || true; }
story_load() {
  local i out=""
  for ((i = 0; i < 5; i++)); do
    out="$(launchctl bootstrap "$STORY_DOMAIN" "$STORY_PLIST" 2>&1 < /dev/null)" && return 0
    sleep 0.4
  done
  launchctl load -w "$STORY_PLIST" < /dev/null && return 0
  echo "$out"
  return 1
}
for prog in codex node; do
  if found="$(story_find "$prog")"; then
    case ":$PATH:" in *":$(dirname "$found"):"*) ;; *) PATH="$(dirname "$found"):$PATH"; export PATH; say "  found $prog at $found" ;; esac
  fi
done
if ! command -v codex >/dev/null 2>&1; then
  story_clues
  say "Storyteller: skipped, Codex isn't installed. To add it: npm install -g @openai/codex (or brew install --cask codex), then codex login, then run this again."
elif ! command -v node >/dev/null 2>&1; then
  say "Storyteller: skipped, it needs Node. To add it: brew install node, then run this again."
elif ! command -v launchctl >/dev/null 2>&1; then
  STORY_STATE="failed"; say "Storyteller: skipped, this Mac has no launchctl to keep it running."
elif ! out="$(curl -fsS --max-time 20 -o "$STORY_JS.part" "$BASE/storyteller.cjs" 2>&1)" || ! out="$(mv -f "$STORY_JS.part" "$STORY_JS" 2>&1)"; then
  STORY_STATE="failed"; rm -f "$STORY_JS.part"; say "Storyteller: could not download the bridge: $out"
else
  # A bridge that an older sync started with nohup is stopped: the LaunchAgent's bridge needs its port.
  if [ -f "$STORY_PID" ]; then
    old="$(cat "$STORY_PID" 2>/dev/null)"
    if [[ "$old" =~ ^[0-9]+$ ]] && story_ours "$old"; then
      kill "$old" 2>/dev/null
      for ((i = 0; i < 10; i++)); do story_ours "$old" || break; sleep 0.3; done
      story_ours "$old" && kill -9 "$old" 2>/dev/null
    fi
    rm -f "$STORY_PID"
  fi
  # The LaunchAgent from the last sync, if any, is stopped before it's rewritten, and its bridge waited for, so the
  # health check below can only hear the new one.
  fresh=1; [ -f "$STORY_PLIST" ] && fresh=0
  story_unload
  for ((i = 0; i < 10; i++)); do story_health >/dev/null || break; sleep 0.3; done
  # Codex's and Node's folders first on the agent's PATH: launchd's own PATH has neither.
  agent_path="$(dirname "$(command -v codex)")"
  node_dir="$(dirname "$(command -v node)")"
  [ "$node_dir" = "$agent_path" ] || agent_path="$agent_path:$node_dir"
  agent_path="$agent_path:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  health=""
  if ! out="$(mkdir -p "$(dirname "$STORY_PLIST")" 2>&1)" || ! out="$(story_plist "$(command -v node)" "$agent_path" 2>&1 > "$STORY_PLIST.part")" \
      || ! out="$(mv -f "$STORY_PLIST.part" "$STORY_PLIST" 2>&1)"; then
    rm -f "$STORY_PLIST.part"; say "Storyteller: could not write its LaunchAgent: $out"
  elif ! out="$(story_load 2>&1)"; then
    say "Storyteller: launchctl could not start it: $out"
  else
    for ((i = 0; i < 24; i++)); do health="$(story_health)" && break; health=""; sleep 0.5; done
  fi
  if [ -n "$health" ]; then
    STORY_STATE="running"
    ver="$(printf '%s' "$health" | sed -n 's/.*"codex":"\([^"]*\)".*/\1/p')"
    say "Storyteller: running (Codex ${ver:-version unknown}). It starts by itself whenever this Mac logs in."
    if [ "$fresh" = 1 ]; then
      say "  macOS may say a background item was added (node): that's the storyteller. Leave it on in System Settings > General > Login Items."
    fi
    login="$(codex login status 2>&1 < /dev/null)"; login_code="$?" # /dev/null again: it mustn't read this script
    if [ "$login_code" != 0 ] || [[ "$login" == *"Not logged in"* ]] || [[ "$login" == *"not logged in"* ]]; then
      STORY_STATE="not-logged-in"
      say "Storyteller: Codex isn't logged in, so stories will fail. Run: codex login"
    fi
  else
    STORY_STATE="failed"
    say "Storyteller: the bridge didn't start: $(tail -n 1 "$STORY_LOG" 2>/dev/null) (see ~/graft/storyteller.log)"
  fi
fi

# The launcher installation. The launcher rewrites its settings when it quits, so if it's open it's asked to quit (never
# killed) and waited for, the installation is written, and the launcher is opened again at the end.
LAUNCHER_ID="com.mojang.minecraftlauncher"
QUIT_WAIT=60
launcher_open() { pgrep -f "Minecraft.app/Contents/MacOS" >/dev/null 2>&1 || pgrep -xi "minecraft launcher" >/dev/null 2>&1; }
game_open() { pgrep -f "minecraft.launcher.brand" >/dev/null 2>&1; } # the launcher passes this to every game it starts
wait_closed() { local i; for ((i = 0; i < QUIT_WAIT; i++)); do launcher_open || return 0; sleep 1; done; ! launcher_open; }

PROFILE_STATE="ok" CLOSED_IT=0
if game_open; then
  PROFILE_STATE="skipped"
  say "Minecraft is running: quit the game and run this again to set up the \"$PROFILE_NAME\" installation."
elif launcher_open; then
  say "Launcher: closing it to set up the \"$PROFILE_NAME\" installation; it opens again afterwards."
  if ! q="$(osascript -e "tell application id \"$LAUNCHER_ID\" to quit" 2>&1)"; then
    say "  could not ask it to quit ($q). Quit it with Cmd+Q; waiting up to $QUIT_WAIT seconds."
  fi
  if wait_closed; then
    CLOSED_IT=1
  else
    PROFILE_STATE="skipped"
    say "Launcher: still open after $QUIT_WAIT seconds. Quit it (Cmd+Q) and run this again to set up the \"$PROFILE_NAME\" installation."
  fi
fi
# A problem here doesn't stop the script: the launcher still gets opened again if this closed it.
if [ "$PROFILE_STATE" = "ok" ]; then
  PROFILES="$MCDIR/launcher_profiles.json"
  PJS=""
  if ! PJS="$(mktemp "${TMPDIR:-/tmp}/graftkit-profile.XXXXXX")"; then
    PROFILE_STATE="failed"; PJS=""; say "Launcher: could not create a temp file for the installation setup"
  elif ! out="$(curl -fsS --max-time 20 -o "$PJS" "$BASE/profile.js" 2>&1)"; then
    PROFILE_STATE="failed"; say "Launcher: could not download the installation setup: $out"
  elif [ -f "$PROFILES" ] && ! out="$(cp -f "$PROFILES" "$PROFILES.bak-graftkit" 2>&1)"; then
    PROFILE_STATE="failed"; say "Launcher: could not back up launcher_profiles.json, so it was left alone: $out"
  elif out="$(osascript -l JavaScript "$PJS" "$PROFILES" "$GRAFT_DIR/graft.jar" "$MCVER" "$PROFILE_NAME" 2>&1)"; then
    say "Launcher: \"$PROFILE_NAME\" installation ready and selected (Minecraft $MCVER, with Graft)"
  else
    PROFILE_STATE="failed"; say "Launcher: could not set up the installation: $out"
  fi
  [ -n "$PJS" ] && rm -f "$PJS"
fi

# Open the launcher, ready to play: after the installation is set up, or to put it back if this closed it.
LAUNCH_STATE="not opened"
if { [ "$PROFILE_STATE" = "ok" ] || [ "$CLOSED_IT" = 1 ]; } && ! launcher_open; then
  if lo="$(open -b "$LAUNCHER_ID" 2>&1)" || lo="$lo; $(open -a "Minecraft" 2>&1)"; then
    LAUNCH_STATE="opened"
  else
    LAUNCH_STATE="failed"
    case "$lo" in
      *"nable to find application"*) say "Launcher: the Minecraft Launcher isn't installed. Get it from https://www.minecraft.net/download, open it once, then run this again." ;;
      *) say "Launcher: could not open the Minecraft Launcher: $lo" ;;
    esac
  fi
fi

say ""
say "Mods: $added added, $updated updated, $same already current, $removed removed, $aside set aside."
if [ "$PROFILE_STATE" = "ok" ] && [ "$LAUNCH_STATE" = "opened" ]; then
  say "Done. The Minecraft Launcher is opening with \"$PROFILE_NAME\" selected: press Play, then join $HOST."
elif [ "$PROFILE_STATE" = "ok" ] && [ "$LAUNCH_STATE" = "not opened" ]; then
  say "Done. In the Minecraft Launcher, pick \"$PROFILE_NAME\" next to Play, then join $HOST."
fi
[ -n "$SHORTCUT_NOTE" ] && say "$SHORTCUT_NOTE"
STATE="$PROFILE_STATE"; [ "$LAUNCH_STATE" = "failed" ] && STATE="failed"
report "sync $STATE: +$added ~$updated =$same -$removed >$aside, installation $PROFILE_STATE, launcher $LAUNCH_STATE, storyteller $STORY_STATE"
[ "$STATE" != "failed" ]
