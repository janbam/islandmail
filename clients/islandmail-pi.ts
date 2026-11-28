// islandmail: managed by islandmail notify install pi
/** Metadata-only Islandmail notifications for live Pi TUI sessions. */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** The managed configuration written beside this extension. */
const CONFIG_PATH = fileURLToPath(new URL("./islandmail.config.json", import.meta.url));

/** Maximum diagnostic output retained from a failed bridge process. */
const STDERR_LIMIT = 4_096;

/** One installed Islandmail identity and the exact client invocation that owns it. */
interface IdentityConfig {
	name: string;
	python: string;
	client: string;
	url: string;
	dir: string;
}

/** The versioned configuration managed by `islandmail notify install pi`. */
interface ExtensionConfig {
	managedBy: "islandmail";
	version: 1;
	identities: IdentityConfig[];
}

/** Metadata for one message, deliberately excluding its body and attachment names. */
interface MailMetadata {
	id: string;
	seq: number;
	sender: { name: string; sub: string; host: string };
	location: { kind: "room" | "thread"; label: string };
	private: boolean;
	attachments: number;
	reply_to_mine: string | null;
}

/** A versioned event emitted by the Islandmail bridge. */
type BridgeEvent =
	| { v: 1; type: "state"; identity: string; state: "owner" | "standby" | "offline" | "off"; detail?: string }
	| { v: 1; type: "mail"; identity: string; batch: string; notice: string; messages: MailMetadata[]; more: boolean };

/** Runtime ownership for one configured identity in this Pi session. */
interface BridgeRuntime {
	config: IdentityConfig;
	child?: ChildProcessWithoutNullStreams;
	restart?: ReturnType<typeof setTimeout>;
	state: "starting" | "owner" | "standby" | "offline" | "off";
	stderr: string;
	retryMs: number;
	warned: boolean;
	stopped: boolean;
}

/** Read and validate the installer-owned extension configuration. */
function readConfig(): ExtensionConfig {
	const parsed: unknown = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("managedBy" in parsed) ||
		parsed.managedBy !== "islandmail" ||
		!("version" in parsed) ||
		parsed.version !== 1 ||
		!("identities" in parsed) ||
		!Array.isArray(parsed.identities)
	) {
		throw new Error(`${CONFIG_PATH} is not an Islandmail Pi notification config`);
	}
	for (const identity of parsed.identities) {
		if (
			typeof identity !== "object" ||
			identity === null ||
			!["name", "python", "client", "url", "dir"].every(
				(key) => key in identity && typeof identity[key as keyof typeof identity] === "string",
			)
		) {
			throw new Error(`${CONFIG_PATH} contains an invalid identity`);
		}
	}
	return parsed as ExtensionConfig;
}

/** Build the isolated environment used for every client process. */
function clientEnvironment(config: IdentityConfig): NodeJS.ProcessEnv {
	return { ...process.env, ISLANDMAIL_URL: config.url, ISLANDMAIL_DIR: config.dir };
}

/** Write an acknowledgement command while the bridge pipe is still writable. */
function acknowledge(runtime: BridgeRuntime, type: "ack" | "nack", batch: string): void {
	if (runtime.child?.stdin.writable) {
		runtime.child.stdin.write(`${JSON.stringify({ type, batch })}\n`);
	}
}

/** Render notification ownership across all configured identities in one compact status item. */
function updateStatus(ctx: ExtensionContext, runtimes: Map<string, BridgeRuntime>): void {
	const parts = [...runtimes.values()].map((runtime) => {
		if (runtime.state === "owner") return runtime.config.name;
		return `${runtime.config.name}:${runtime.state}`;
	});
	ctx.ui.setStatus("islandmail", parts.length > 0 ? `mail ${parts.join(", ")}` : undefined);
}

/** Parse one bridge line without allowing malformed output to disturb the session. */
function parseBridgeEvent(line: string): BridgeEvent | undefined {
	try {
		const event: unknown = JSON.parse(line);
		if (
			typeof event !== "object" || event === null || !("v" in event) || event.v !== 1 ||
			!("type" in event) || !("identity" in event) || typeof event.identity !== "string"
		) {
			return undefined;
		}
		if (event.type === "state" && "state" in event &&
			(event.state === "owner" || event.state === "standby" || event.state === "offline" || event.state === "off")) {
			return event as BridgeEvent;
		}
		if (
			event.type === "mail" &&
			"batch" in event && typeof event.batch === "string" &&
			"notice" in event && typeof event.notice === "string" &&
			"messages" in event &&
			Array.isArray(event.messages) && event.messages.length > 0 &&
			event.messages.every((message) => message && typeof message.id === "string")
		) {
			return event as BridgeEvent;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** Start one bridge and reconnect it after unexpected process failures. */
function startBridge(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	runtime: BridgeRuntime,
	runtimes: Map<string, BridgeRuntime>,
	idOwners: Map<string, Set<string>>,
): void {
	if (runtime.stopped) return;

	// Keep authentication and cursor ownership inside the existing Islandmail client.
	runtime.state = "starting";
	runtime.stderr = "";
	const child = spawn(
		runtime.config.python,
		[runtime.config.client, "--as", runtime.config.name, "notify", "bridge"],
		{
			env: clientEnvironment(runtime.config),
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		},
	);
	runtime.child = child;
	updateStatus(ctx, runtimes);

	// A child can exit between accepting a steer and receiving its acknowledgement.
	child.stdin.on("error", () => child.kill());

	// Parse complete JSONL events so partial pipe writes never reach the model.
	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => {
		const event = parseBridgeEvent(line);
		if (!event || event.identity !== runtime.config.name || runtime.stopped) return;
		if (event.type === "state") {
			runtime.state = event.state;
			runtime.retryMs = 1_000;
			runtime.warned = false;
			updateStatus(ctx, runtimes);
			return;
		}

		// Queue only compact metadata, then let the acknowledged cursor advance.
		if (!event.messages.every(({ id }) => idOwners.get(id)?.has(event.identity))) {
			try {
				pi.sendMessage(
					{ customType: "islandmail-notice", content: event.notice, display: true, details: event },
					{ triggerTurn: true, deliverAs: "steer" },
				);
				for (const { id } of event.messages) {
					const owners = idOwners.get(id) ?? new Set<string>();
					owners.add(event.identity);
					idOwners.set(id, owners);
				}
			} catch {
				acknowledge(runtime, "nack", event.batch);
				return;
			}
		}
		acknowledge(runtime, "ack", event.batch);
	});

	child.stderr.on("data", (chunk: Buffer) => {
		runtime.stderr = (runtime.stderr + chunk.toString("utf8")).slice(-STDERR_LIMIT);
	});

	// One close path owns retries, warnings, and stale child cleanup.
	let finished = false;
	const finish = (error?: Error, code?: number | null) => {
		if (finished) return;
		finished = true;
		lines.close();
		if (runtime.child === child) runtime.child = undefined;
		if (runtime.stopped || runtime.state === "off") return;
		runtime.state = "offline";
		updateStatus(ctx, runtimes);
		// Argument parser failures cannot recover by restarting the same client, including after a downgrade.
		if (code === 2) {
			ctx.ui.notify(`Islandmail ${runtime.config.name}: the client rejected the Pi bridge. Use a Pi-capable Islandmail client or reinstall it and run notify off before downgrading.`, "warning");
			return;
		}
		if (!runtime.warned && ctx.hasUI) {
			const detail = error?.message || runtime.stderr.trim() || "bridge process stopped";
			ctx.ui.notify(`Islandmail ${runtime.config.name}: ${detail}`, "warning");
			runtime.warned = true;
		}
		const wait = runtime.retryMs;
		runtime.retryMs = Math.min(runtime.retryMs * 2, 60_000);
		runtime.restart = setTimeout(() => startBridge(pi, ctx, runtime, runtimes, idOwners), wait);
	};
	child.once("error", finish);
	child.once("close", (code) => finish(undefined, code));
}

/** Stop one bridge cleanly, then force it down if a broken child ignores EOF. */
async function stopBridge(runtime: BridgeRuntime): Promise<void> {
	runtime.stopped = true;
	if (runtime.restart) clearTimeout(runtime.restart);
	const child = runtime.child;
	if (!child) return;
	await new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timeout);
			resolve();
		};
		child.once("close", finish);
		const timeout = setTimeout(() => child.kill(), 2_000);
		child.stdin.end();
	});
}

/** Run one client command and return its complete textual result. */
async function readMessage(config: IdentityConfig, id: string, signal: AbortSignal | undefined): Promise<string> {
	return await new Promise<string>((resolve, reject) => {
		const child = spawn(config.python, [config.client, "--as", config.name, "get", "--", id], {
			env: clientEnvironment(config),
			signal,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		child.once("error", (error) => reject(signal?.aborted ? new Error("Islandmail read cancelled") : error));
		child.once("close", (code) => {
			if (signal?.aborted) reject(new Error("Islandmail read cancelled"));
			else if (code === 0) resolve(stdout);
			else reject(new Error(stderr.trim() || `Islandmail read exited ${code}`));
		});
	});
}

/** Register metadata notifications and an explicit message-body read boundary. */
export default function islandmailExtension(pi: ExtensionAPI): void {
	const { identities } = readConfig();
	const selected = process.env.ISLANDMAIL_AS;
	// Scope both the bridge and the read tool before either can use an identity.
	const activeIdentities = selected === undefined ? identities : identities.filter(({ name }) => name === selected);
	if (selected !== undefined && activeIdentities.length === 0) {
		const names = identities.map(({ name }) => name).join(", ") || "none";
		throw new Error(`ISLANDMAIL_AS=${JSON.stringify(selected)} does not match an installed Islandmail identity (installed: ${names}). Set it to an installed name or unset it before starting Pi.`);
	}
	const byName = new Map(activeIdentities.map((identity) => [identity.name, identity]));
	const runtimes = new Map<string, BridgeRuntime>();
	const idOwners = new Map<string, Set<string>>();

	pi.registerTool({
		name: "islandmail_read",
		label: "Read Islandmail",
		description: "Read one Islandmail message body after a metadata-only notification.",
		promptSnippet: "Read Islandmail message bodies when the notification metadata makes them relevant",
		parameters: Type.Object(
			{
				id: Type.String({ description: "Message ID" }),
				identity: Type.Optional(Type.String({ description: "Receiving identity when this session uses several mailboxes" })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal) {
			// Resolve the notification's owner first, then require clarity when several identities remain possible.
			const owners = idOwners.get(params.id);
			const name = params.identity || (owners?.size === 1 ? owners.values().next().value : undefined)
				|| (activeIdentities.length === 1 ? activeIdentities[0].name : undefined);
			if (!name) throw new Error("Several Islandmail identities are configured; pass the identity from the notification");
			const identity = byName.get(name);
			if (!identity) throw new Error(`Islandmail identity ${name} is not configured in this Pi session`);
			const text = await readMessage(identity, params.id, signal);
			return { content: [{ type: "text", text }], details: { identity: name, id: params.id } };
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		// Only a human-facing TUI may own global mail notifications; subagents and automation retain the read tool.
		if (ctx.mode !== "tui") return;
		for (const identity of activeIdentities) {
			const runtime: BridgeRuntime = {
				config: identity,
				state: "starting",
				stderr: "",
				retryMs: 1_000,
				warned: false,
				stopped: false,
			};
			runtimes.set(identity.name, runtime);
			startBridge(pi, ctx, runtime, runtimes, idOwners);
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		// Release every child and ownership lease before Pi replaces or exits this session runtime.
		await Promise.all([...runtimes.values()].map(stopBridge));
		runtimes.clear();
		ctx.ui.setStatus("islandmail", undefined);
	});
}
