# Break-glass: Todd's way to root

Lockdown took the blanket `NOPASSWD: ALL` away from `ubuntu`, so nothing running as `ubuntu` can reach root
except through `sudo -n card-machine-host deploy` and its three sibling verbs. That is what keeps agents off
root. It also left a person no way to repair the box from a login when the deploy itself is broken.

Break-glass is that way back, and only a person can use it:

- `/etc/sudoers.d/40-break-glass` (root:root 0440) holds `Defaults:ubuntu timestamp_timeout=0` and
  `ubuntu ALL=(ALL:ALL) ALL`. There is no `NOPASSWD`, and the zero timeout means sudo asks for the password
  every time and never remembers it.
- `ubuntu`'s password is one only Todd holds. `sudo -n true` fails for every process running as `ubuntu`,
  so an agent gets a refusal, not a prompt. `sudo -S true` works only when given Todd's password.
- sshd refuses password and keyboard-interactive logins, so the password opens sudo and nothing on the
  network. The deploy will not set the password unless sshd says so.
- The file is apart from card-machine's own sudoers files. Removing or replacing card-machine leaves it
  standing, and nothing in card-machine ever rewrites or removes it.

## How it gets on the box

The deploy is the only path to root, so it carries the one-time install.
`scripts/server/break-glass.ts` runs after both live units answer, best effort, like the Executors and
iron-proxy, and its result is `breakGlass` in the deploy output.

1. **The sudoers file**, only when nothing is at that path. It writes a temp file, checks it with
   `visudo -cf`, moves it into place, then checks the whole policy with `visudo -c`. If the whole policy
   fails, it removes the file it just added, and nothing else. A policy that was invalid before is left
   alone. `40-` sorts before `card-machine-host`, so that file's `NOPASSWD` rule is read last and the
   deploy verbs stay passwordless.
2. **The password**, only while `passwd -S ubuntu` reports `L` (locked) or `NP` (none). It reads
   `/home/ubuntu/.config/break-glass/ubuntu-password.hash`, which must be a regular file (never a
   symlink), owned by uid 1000, mode 0600, and hold one `$6$` or `$y$` crypt hash on one line. sshd must
   show `passwordauthentication no` and `kbdinteractiveauthentication no` globally, for
   `user=ubuntu,host=localhost,addr=127.0.0.1` and for `user=ubuntu,host=x,addr=203.0.113.1`. The hash goes
   to `chpasswd -e` on stdin, so it never appears in a process's arguments, and it is never printed. If any
   check fails, `password.status` is `waiting` and `password.reason` says which one.
3. **The check.** As root it runs `runuser -u ubuntu -- sudo -n true`, which must fail, and reads
   `sudo -ll -U ubuntu`. Each command there must be a card-machine-host verb on the allowlist or the
   break-glass `(ALL : ALL) ALL` without `NOPASSWD`. Anything else is a line in `breakGlass.findings`.

Once the password is set the deploy reports `password.status: present` and never reads the hash file again.

## The one-time bootstrap

1. The lead asks Todd for the password through T3's private secret box (`request_secret` with
   `delivery: "file"`). The password lives only in the one command that hashes it:

   ```sh
   install -d -m 0700 ~/.config/break-glass
   (umask 077; openssl passwd -6 -stdin < "$file" > ~/.config/break-glass/ubuntu-password.hash)
   ```

2. The next deploy sets it. Its output shows `breakGlass.password.status: set`, or `waiting` with the reason.
3. Todd checks it from a login: `sudo -n true` fails, and `sudo -S true` asks for the password and succeeds.
4. Delete the hash file. The deploy no longer reads it.

`ubuntu` can write that file, so a hostile process running as `ubuntu` could put its own hash there before
the deploy that reads it. That gives it nothing new: anything running as `ubuntu` can already merge to main,
and the next deploy runs that merge as root. The window is one deploy, run right after the file is written.

## Rotating the password

Run `passwd` as `ubuntu`. It asks for the current password first, so only someone who already holds it can
change it. The deploy never resets it.

A lost password cannot be recovered from a login. Someone with root through the provider's rescue console
runs `passwd -l ubuntu`, which locks the account again, and then the bootstrap above runs again.

## Lockdown

`scripts/server/lockdown.ts` refuses only while `ubuntu` holds root for any command without a password.
The break-glass grant asks for the password every time, so lockdown leaves it in place.
