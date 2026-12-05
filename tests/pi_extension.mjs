#!/usr/bin/env node
// The Pi extension's own behaviour against a fake Pi and a fake Islandmail client. No Pi, Islandmail node or network required.
//
//   node --experimental-strip-types tests/pi_extension.mjs clients/islandmail-pi.ts
//
// Prints one "ok"/"FAIL" line per check and exits 1 when any check fails.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const source = resolve(process.argv[2] ?? "clients/islandmail-pi.ts");
const work = mkdtempSync(join(tmpdir(), "islandmail-pi-ext-"));
let failures = 0;

/** Record one named check, printing the detail only when it fails. */
function check(name, ok, detail = "") {
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     ${detail}`}`);
	if (!ok) failures++;
}

/** Poll until COND holds or the timeout passes, returning its last value. */
async function until(cond, ms = 5_000) {
	const end = Date.now() + ms;
	let value = cond();
	while (!value && Date.now() < end) {
		await new Promise((r) => setTimeout(r, 25));
		value = cond();
	}
	return value;
}

// Stand in for the host-provided packages so the extension loads outside Pi.
const modules = join(work, "node_modules");
const shim = (name, body) => {
	mkdirSync(join(modules, name), { recursive: true });
	writeFileSync(join(modules, name, "package.json"), JSON.stringify({ name, type: "module", main: "index.js" }));
	writeFileSync(join(modules, name, "index.js"), body);
};
shim("typebox", `export const Type = {
	Object: (properties, options) => ({ type: "object", properties, ...options }),
	String: (options = {}) => ({ type: "string", ...options }),
	Optional: (schema) => ({ ...schema, optional: true }),
};`);
shim("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;");
const extension = join(work, "extension.ts");
copyFileSync(source, extension);

// The fake client logs every invocation; as a bridge it plays FAKE_BATCHES and logs each acknowledgement.
const log = join(work, "client.log");
const client = join(work, "fake-client.mjs");
writeFileSync(client, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const record = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\\n");
if (args.slice(2).join(" ") === "notify bridge") {
	record({ args });
	const batches = JSON.parse(process.env.FAKE_BATCHES || "[]");
	const emit = (event) => process.stdout.write(JSON.stringify({ v: 1, identity: args[1], ...event }) + "\\n");
	emit({ type: "state", state: "owner" });
	const lines = createInterface({ input: process.stdin });
	let next = 0;
	const play = () => { if (next < batches.length) emit({ type: "mail", batch: "b" + next, messages: batches[next++], more: false }); };
	lines.on("line", (line) => { record({ reply: JSON.parse(line) }); play(); });
	play();
} else if (args.includes("early")) {
	process.stderr.write("islandmail: no message early\\n");
	process.exit(1);
} else {
	let stdin = "";
	process.stdin.setEncoding("utf8").on("data", (c) => (stdin += c)).on("end", () => {
		record({ args, stdin });
		if (args.includes("missing")) { process.stderr.write("islandmail: no message missing\\n"); process.exit(1); }
		process.stdout.write("ok " + args[2] + "\\n");
	});
}
`);
const entries = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// Two installed mailboxes, both served by the fake client.
const piHome = join(work, "pi-home");
mkdirSync(join(piHome, "extensions"), { recursive: true });
const mailbox = (name) => ({ name, python: process.execPath, client, url: "http://127.0.0.1:1", dir: work });
writeFileSync(join(piHome, "extensions", "islandmail.config.json"),
	JSON.stringify({ managedBy: "islandmail", version: 1, identities: [mailbox("alice"), mailbox("bob")] }));
process.env.PI_CODING_AGENT_DIR = piHome;
process.env.FAKE_LOG = log;

const { default: islandmail } = await import(pathToFileURL(extension).href);

/** Load the extension into a fresh fake Pi with ISLANDMAIL_AS set to AS (undefined unsets it). */
function load(as) {
	if (as === undefined) delete process.env.ISLANDMAIL_AS;
	else process.env.ISLANDMAIL_AS = as;
	const pi = {
		tools: new Map(), handlers: {}, sent: [],
		registerTool(tool) { this.tools.set(tool.name, tool); },
		on(event, handler) { this.handlers[event] = handler; },
		sendMessage(message, options) { this.sent.push({ message, options }); },
	};
	islandmail(pi);
	return pi;
}
/** A fake TUI context that records status updates. */
function tui(mode = "tui") {
	const statuses = [];
	return { mode, hasUI: true, statuses, ui: { setStatus: (_key, value) => statuses.push(value), notify() {} } };
}
const meta = (id) => ({ id, seq: 1, sender: { name: "alice", sub: "agent:alice", host: "n" },
	location: { kind: "thread", label: "t" }, private: true, attachments: 0, reply_to_mine: null });

// Several mailboxes without a selection: no tools and no bridge, only a hint.
{
	const pi = load(undefined);
	const ctx = tui();
	await pi.handlers.session_start({}, ctx);
	check("several mailboxes without ISLANDMAIL_AS register no tools", pi.tools.size === 0, [...pi.tools.keys()].join());
	check("several mailboxes without ISLANDMAIL_AS start no bridge and show a hint",
		entries().length === 0 && ctx.statuses.at(-1) === "mail off: set ISLANDMAIL_AS", JSON.stringify(ctx.statuses));
	let error = "";
	try { load("carol"); } catch (e) { error = e.message; }
	check("an unknown ISLANDMAIL_AS fails loudly with the installed names", error.includes("installed: alice, bob"), error);
}

// A retried batch that adds new mail announces only the new message and acknowledges every batch.
{
	process.env.FAKE_BATCHES = JSON.stringify([[meta("aaaaaaaa")], [meta("aaaaaaaa"), meta("bbbbbbbb")], [meta("aaaaaaaa"), meta("bbbbbbbb")]]);
	const pi = load("bob");
	const ctx = tui();
	await pi.handlers.session_start({}, ctx);
	const acks = await until(() => { const r = entries().filter((e) => e.reply); return r.length >= 3 && r; });
	const notices = pi.sent.map(({ message }) => message.content);
	check("the selected mailbox registers read, reply and send", ["islandmail_read", "islandmail_reply", "islandmail_send"].every((n) => pi.tools.has(n)));
	// Codemode shows the description, not the prompt snippet, so the sender identity must live there.
	check("the send description names the sending mailbox", pi.tools.get("islandmail_send")?.description.includes("as bob"), pi.tools.get("islandmail_send")?.description);
	check("the bridge runs as the selected mailbox", entries()[0]?.args?.join(" ") === "--as bob notify bridge", JSON.stringify(entries()[0]));
	check("every batch is acknowledged, including the full repeat", Array.isArray(acks) && acks.every((e) => e.reply.type === "ack")
		&& acks.map((e) => e.reply.batch).join() === "b0,b1,b2", JSON.stringify(acks));
	check("the replay [A, B] announces B once and omits A", notices.length === 2 && notices[0].includes("aaaaaaaa")
		&& notices[1].includes("bbbbbbbb") && !notices[1].includes("aaaaaaaa"), JSON.stringify(notices));
	check("notices wake or steer the session", pi.sent.every(({ options }) => options.triggerTurn && options.deliverAs === "steer"));
	await pi.handlers.session_shutdown({}, ctx);
	check("shutdown clears the status", ctx.statuses.at(-1) === undefined, JSON.stringify(ctx.statuses));
	delete process.env.FAKE_BATCHES;
}

// Tools pass text on stdin, never through a shell or argv, and act as the session's mailbox.
{
	const pi = load("bob");
	const text = "it's \"done\" — ö; $(rm -rf ~)\nsecond line";
	const before = entries().length;
	const run = async (name, params) => (await pi.tools.get(name).execute("call", params, undefined)).content[0].text;
	const read = await run("islandmail_read", { id: "abcdefgh" });
	const replied = await run("islandmail_reply", { id: "abcdefgh", text });
	const sent = await run("islandmail_send", { to: "alice,ops.", thread: "launch", text });
	const calls = entries().slice(before);
	check("read fetches one message as the mailbox", read === "ok get" && calls[0].args.join(" ") === "--as bob get -- abcdefgh", JSON.stringify(calls[0]));
	check("reply answers by ID with the exact text on stdin", replied === "ok reply"
		&& calls[1].args.join(" ") === "--as bob reply -- abcdefgh -" && calls[1].stdin === text, JSON.stringify(calls[1]));
	check("send passes recipients and thread as single options and the text on stdin", sent === "ok send"
		&& calls[2].args.join(" ") === "--as bob send --to=alice,ops. --thread=launch -- -" && calls[2].stdin === text, JSON.stringify(calls[2]));
	let error = "";
	try { await run("islandmail_read", { id: "missing" }); } catch (e) { error = e.message; }
	check("a failed command throws the client's message", error === "islandmail: no message missing", error);
	error = "";
	try { await run("islandmail_reply", { id: "early", text: "x".repeat(1 << 20) }); } catch (e) { error = e.message; }
	check("a client that exits before reading the text fails the call, not Pi", error === "islandmail: no message early", error);
}

// Without a config, for example after the last notify off with an editable install, Pi still starts.
{
	process.env.PI_CODING_AGENT_DIR = work;
	const pi = load(undefined);
	check("a missing config loads with no tools", pi.tools.size === 0);
	process.env.PI_CODING_AGENT_DIR = piHome;
}

// Automation and subagents keep the tools but never own notifications.
{
	const pi = load("bob");
	const ctx = tui("print");
	const before = entries().length;
	await pi.handlers.session_start({}, ctx);
	await new Promise((r) => setTimeout(r, 200));
	check("a non-TUI session starts no bridge", entries().length === before && pi.tools.size === 3);
}

process.exit(failures ? 1 : 0);
