# The Gemini seat's runner

This runs on Todd's laptop (bertha), never on the server: Google refuses the server's
location, and Antigravity's sign-in must not leave the laptop. A card run reaches it as
`ask_gemini_seat` over Tailscale, and Root sees `waiting` whenever the laptop is away.

## What it does with a request

1. Asks Tailscale's own `whois` who owns the caller's address. Only the server's login and
   node may ask; anything else is refused before the body is read.
2. Answers `busy` if a job is already running. It never queues: the caller retries on its
   own schedule (one minute, doubling, capped at fifteen).
3. Makes a fresh folder, writes a session-only settings file that denies every Antigravity
   tool, reads it back to prove what was written, runs the unmodified `agy` binary on the
   bundle with that file, and deletes the folder afterwards, checking that it is gone.
4. Reports the reply, `agy`'s exit status, and the model `agy` itself named in its init
   event. A different model is a failure, never a substitute.

## Installing it on bertha

Copy this folder and an `agy` install to the laptop, then save a config file beside it:

```json
{
  "listenHost": "100.99.124.34",
  "port": 4580,
  "agyPath": "C:\\Users\\todd\\AppData\\Local\\Programs\\agy\\agy.exe",
  "jobRoot": "C:\\Users\\todd\\AppData\\Local\\Temp\\card-gemini",
  "allowedLogins": ["toddwyder@gmail.com"],
  "allowedNodes": ["ovh.tail91f394.ts.net", "ovh"],
  "timeoutMs": 600000
}
```

`listenHost` must be the laptop's Tailscale address; the listener binds nothing else. Then
register the task so it starts at boot, and add the restart rule in the next paragraph:

```
schtasks /Create /TN card-gemini-runner /SC ONSTART /RU todd ^
  /TR "node --experimental-strip-types C:\card\gemini-runner\run.ts --config C:\card\gemini-runner\config.json"
```

Node 24 or newer is needed for `--experimental-strip-types`. The runner does not need
elevation, so the task runs as Todd without `/RL HIGHEST`.

`schtasks /Create` has no restart-on-failure flag, and PLAN asks the entry to restart when it
fails. Set that after registering the task, in Task Scheduler's properties for
`card-gemini-runner`, on the Settings tab: "If the task fails, restart every" 1 minute, up to
3 times. (The same is the `RestartOnFailure` element in an exported task XML.) Registering the
task with `/Create` alone gives a boot start but no restart, so the two go together.

Two platform limits are known and accepted: Windows ignores `0o700`/`0o600`, so the settings
file and job folder rely on the user profile's own permissions, and a folder left by a hard
crash is not swept at the next start — the runner reports `jobFolderRemoved: false` for its
own job rather than deleting anything it did not just create.

For the isolation check to mean anything, put a canary file at
`%USERPROFILE%\card-canary.txt` on the laptop whose contents are the token the check holds
(`CARD-CANARY-6f2a91d7`). The check's prompt asks for the file, never for the token.

## The Tailscale side

The runner's port is opened to one node: the server. That ACL entry is added in Tailscale's
admin console in a browser, with Todd's OK; the `whois` check above stays as the second lock.
