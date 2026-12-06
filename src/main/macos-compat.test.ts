import assert from "node:assert/strict";
import test from "node:test";
import { augmentedPath } from "./paths.ts";
import { darwinProcessGroup, parseDarwinProcessIdentity, parseProcessTree } from "./supervisor/process-identity.ts";
import { terminalShell, terminalShellArgs, terminalShellLabel } from "./terminal-session.ts";

test("darwin process identity combines boot time, group, start time and command", () => {
	const created = parseDarwinProcessIdentity(
		"  S  4242 Sun Dec  7 00:20:07 2026 /Applications/Rally.app/Contents/MacOS/Rally\n",
		"{ sec = 1765000000, usec = 123456 } Sun Dec  7 00:00:00 2026\n",
	);
	assert.equal(created, "darwin:1765000000.123456:4242:Sun Dec 7 00:20:07 2026:/Applications/Rally.app/Contents/MacOS/Rally");
	assert.equal(darwinProcessGroup(created!), 4242);
});

test("darwin process identity reports zombies and rejects malformed output", () => {
	assert.equal(parseDarwinProcessIdentity("Z  1 Sun Dec  7 00:20:07 2026 Rally", "{ sec = 1, usec = 2 }"), "zombie");
	assert.equal(parseDarwinProcessIdentity("not ps output", "{ sec = 1, usec = 2 }"), undefined);
	assert.equal(parseDarwinProcessIdentity("S 1 Sun Dec  7 00:20:07 2026 Rally", "no boot time"), undefined);
	assert.equal(darwinProcessGroup("linux:boot:123"), undefined);
});

test("process tree lists descendants breadth-first and ignores other roots", () => {
	const tree = parseProcessTree(["  1  0", " 10  1", " 11 10", " 12 10", " 13 11", " 20  1", "garbage"].join("\n"), 10);
	assert.deepEqual(tree, [11, 12, 13]);
	assert.deepEqual(parseProcessTree(" 10 1\n", 99), []);
});

test("macOS terminal uses the login shell with login arguments", () => {
	assert.equal(terminalShell({ SHELL: "/bin/zsh" }, "darwin"), "/bin/zsh");
	assert.deepEqual(terminalShellArgs("darwin"), ["-l"]);
	assert.deepEqual(terminalShellArgs("win32"), ["-NoLogo"]);
	assert.equal(terminalShellLabel("/bin/zsh"), "zsh");
	assert.equal(terminalShellLabel("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), "PowerShell 7");
});

test("macOS PATH gains Homebrew and user-local locations once", () => {
	const path = augmentedPath({ PATH: "/usr/bin:/bin:/usr/local/bin" }, "darwin", "/Users/test");
	assert.equal(path, "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/sbin:/Users/test/.local/bin:/usr/bin:/bin:/usr/local/bin");
	assert.equal(augmentedPath({ PATH: "/usr/bin" }, "linux", "/Users/test"), "/usr/bin");
});
