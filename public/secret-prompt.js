// Ported from herdr-web-ui (MIT), shared/secret-prompt.ts.
// Browser-safe and dependency-free: the server (src/secret-prompt.mjs re-exports
// it) and the page share this one detector.

// Deliberately narrow: prose that mentions passwords must not become a prompt.
// passwd asks for the current and the new password ("Current password:", "New
// password:", "Retype new password:"); ssh-keygen and ssh-add for a passphrase
// ("Enter passphrase (empty for no passphrase):", "Enter same passphrase again:",
// "Enter passphrase for /home/a/.ssh/id_ed25519:").
export function secretPrompt(screen, columns = Infinity) {
  const lines = String(screen).split(/\r?\n/u);
  while (lines.length && !lines.at(-1)?.trim()) lines.pop();
  let line = lines.pop()?.trimEnd() ?? "";
  for (;;) {
    const candidate = line.trimStart();
    if (!candidate || candidate.length > 120 || /\?|y\s*\/\s*n/iu.test(candidate)) return null;
    if (/^(?:\[sudo\] password for [^:]+|[^\s@]+@[^\s:]+['’]s password|(?:enter )?password(?: for (?:['’][^'’\r\n]+['’]|[^:]+))?|(?:enter )?(?:old |new |same )?passphrase(?: \(empty for no passphrase\)| again| for key ['’][^\r\n]+['’]| for [~/][^:]+)?|enter pin(?: for [^:]+)?|(?:repeat|verify|confirm) password|(?:current|new|old|retype new|re-?enter new) password|\(current\) unix password):$/iu.test(candidate)) return candidate;
    // herdr's screen text loses xterm's soft-wrap flags: only a row that
    // reached the right edge continues onto the next.
    const previous = lines.pop()?.trimEnd();
    if (!previous || previous.length < columns - 1 || previous.length > columns) return null;
    line = (previous.padEnd(columns) + line).trimStart();
  }
}
