import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import lockfile from "proper-lockfile";
import { FileSystem } from "../file-system/operations.ts";
import { parseTask } from "../markdown/parser.ts";
import type { BacklogConfig, Task } from "../types/index.ts";
import { buildGlobPattern } from "../utils/prefix-config.ts";
import { legacyTaskGeneration, readTaskGeneration } from "../utils/task-generation.ts";
import { canonicalTaskId, isValidTaskId } from "../utils/task-id.ts";
import { normalizeTaskIdentity } from "../utils/task-path.ts";
import { TASK_ROLE_FIELDS } from "../utils/task-roles.ts";
import { sortByTaskId } from "../utils/task-sorting.ts";

export const TRACKER_ROLES = ["assignee", ...TASK_ROLE_FIELDS.map(({ field }) => field)] as const;
export type TrackerRole = (typeof TRACKER_ROLES)[number];

type TrackerRow = Pick<Task, "id" | "title" | "status" | "projectKey"> & {
	roles: TrackerRole[];
	stage: string;
	substage?: string;
	responsible: string;
	done: boolean;
	followed: boolean;
	rowToken?: string;
};

export type TrackerSnapshot =
	{ login: null } | { login: string; context: string; mine: TrackerRow[]; followed: TrackerRow[] };

export type TrackerAction = { taskId: string; follow: boolean; context: string; rowToken?: string };

export class TrackerTaskNotFound extends Error {}
export class TrackerContextChanged extends Error {}

const CONTEXT_LIFETIME = 15 * 60 * 1000;
export function normalizeTrackerLogin(value?: string) {
	const login = normalized(value);
	return /^@[a-z0-9](?:[a-z0-9.-]{0,37}[a-z0-9])?$/.test(login) ? login : null;
}

function signContext(secret: Uint8Array, scope: string, expires: number): string {
	return `${expires}.${createHmac("sha256", secret).update(`${scope}:${expires}`).digest("hex")}`;
}

function isCurrentContext(secret: Uint8Array, scope: string, token: string): boolean {
	if (!/^\d{13}\.[a-f0-9]{64}$/.test(token)) return false;
	const expires = Number(token.slice(0, 13));
	return expires > Date.now() && timingSafeEqual(Buffer.from(token), Buffer.from(signContext(secret, scope, expires)));
}

function signRow(secret: Uint8Array, scope: string, taskId: string, generation: string): string {
	return createHmac("sha256", secret)
		.update(JSON.stringify(["tracker-row", scope, taskId, generation]))
		.digest("hex");
}

function normalized(value?: string | null): string {
	return value?.trim().toLowerCase() ?? "";
}

function projectRow(task: Task, config: BacklogConfig, login: string): Omit<TrackerRow, "followed"> {
	const status = normalized(task.status);
	const group = config.boardStatusGroups?.find(({ stages }) =>
		stages.some((item) => normalized(item.status) === status),
	);
	const stage = group?.title ?? config.statuses.find((name) => normalized(name) === status) ?? task.status;
	const substage = group?.stages.find((item) => normalized(item.status) === status)?.title;
	const stageRole = (value: string): string | null | undefined => {
		switch (normalized(value)) {
			case "analysis":
				return task.taskAnalyst;
			case "development":
			case "developmet":
				return task.taskDeveloper;
			case "qa":
				return task.taskTester;
		}
	};
	const primary = (status === "uat" ? task.taskAuthor?.trim() || task.taskAnalyst : stageRole(stage))?.trim();
	const otherPeople = new Map<string, string>();
	for (const value of task.assignee) {
		const key = normalized(value);
		if (key && key !== normalized(primary) && !otherPeople.has(key)) otherPeople.set(key, value.trim());
	}
	const assignees = [...otherPeople.values()].join(", ");
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		projectKey: task.projectKey,
		roles: TRACKER_ROLES.filter((role) =>
			role === "assignee"
				? task.assignee.some((value) => normalized(value) === login)
				: normalized(task[role]) === login,
		),
		stage,
		...(normalized(substage) && normalized(substage) !== normalized(stage) ? { substage } : {}),
		responsible: primary && assignees ? `${primary} \\ ${assignees}` : primary || assignees,
		done: status === "done",
	};
}

type Subscription = { generation: string; follow: boolean };

async function readSubscriptions(path: string): Promise<Map<string, Subscription>> {
	try {
		const info = await lstat(path);
		if (!info.isFile() || info.nlink !== 1) throw new Error("Tracker state is not a regular private file.");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
		throw error;
	}
	const state = JSON.parse(await readFile(path, "utf8"));
	if ((state?.version !== 1 && state?.version !== 2) || !Array.isArray(state.subscriptions)) {
		throw new Error("Invalid tracker state.");
	}
	const entries = new Map<string, Subscription>();
	const seen = new Set<string>();
	for (const entry of state.subscriptions) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || seen.has(entry[0])) {
			throw new Error("Invalid tracker subscription.");
		}
		const [id, subscription] = entry;
		seen.add(id);
		if (state.version === 1 && typeof subscription === "boolean") continue; // No birth evidence to carry forward.
		const generation = readTaskGeneration(subscription?.generation);
		if (state.version !== 2 || !generation || typeof subscription?.follow !== "boolean") {
			throw new Error("Invalid tracker subscription.");
		}
		entries.set(id, { generation, follow: subscription.follow });
	}
	return entries;
}

async function saveSubscriptions(path: string, subscriptions: Map<string, Subscription>): Promise<void> {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, `${JSON.stringify({ version: 2, subscriptions: [...subscriptions] })}\n`, {
			flag: "wx",
			mode: 0o600,
			flush: true,
		});
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

const inside = (parent: string, target: string) => {
	const distance = relative(parent, target);
	return !isAbsolute(distance) && distance !== ".." && !distance.startsWith(`..${sep}`);
};

async function readTrackerTasks(directory: string, backlog: string, prefix: string, active: boolean): Promise<Task[]> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (!info.isDirectory() || !inside(backlog, await realpath(directory)))
		throw new Error("Tracker task store is not local.");
	const tasks: Task[] = [];
	const taskFiles = new Bun.Glob(buildGlobPattern(prefix.toLowerCase()));
	for (const name of await readdir(directory)) {
		if (!taskFiles.match(name)) continue;
		const path = join(directory, name);
		try {
			const entry = await lstat(path, { bigint: true });
			if (!entry.isFile() || entry.nlink !== 1n) continue;
			const file = await open(path, "r");
			try {
				const opened = await file.stat({ bigint: true });
				if (opened.dev !== entry.dev || opened.ino !== entry.ino || opened.nlink !== 1n)
					throw new Error("Tracker task source changed.");
				const task = parseTask(await file.readFile("utf8"));
				task.taskGeneration ??= legacyTaskGeneration(opened);
				if (isValidTaskId(task.id)) tasks.push(active ? normalizeTaskIdentity(task) : task);
			} finally {
				await file.close();
			}
		} catch (error) {
			// A move or deletion after listing must not hide the rest of the board.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return sortByTaskId(tasks);
}

async function externalStateDirectory(directory: string, root: string, backlog: string): Promise<string> {
	if (!isAbsolute(directory) || inside(root, directory) || inside(backlog, directory)) {
		throw new Error("Tracker state must be outside the board and use an absolute path.");
	}
	// Check the nearest existing ancestor before making directories (including linked paths).
	let ancestor = directory;
	let resolved: string;
	for (;;) {
		try {
			resolved = await realpath(ancestor);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(ancestor) === ancestor) throw error;
			ancestor = dirname(ancestor);
		}
	}
	const destination = join(resolved, relative(ancestor, directory));
	if (inside(root, destination) || inside(backlog, destination))
		throw new Error("Tracker state must be outside the board.");
	for (let current = destination; ; current = dirname(current)) {
		try {
			await lstat(join(current, ".git"));
			throw new Error("Tracker state must be outside Git worktrees.");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (dirname(current) === current) break;
	}
	await mkdir(destination, { recursive: true, mode: 0o700 });
	return destination;
}

/** Local process configuration only. No request parameter can select a user or storage directory. */
export async function syncTracker(
	rootPath: string,
	secret: Uint8Array,
	login: string | null,
	action?: TrackerAction,
): Promise<TrackerSnapshot> {
	if (!login) {
		if (action) throw new TrackerContextChanged();
		return { login: null };
	}
	const root = await realpath(rootPath);
	const filesystem = new FileSystem(root);
	filesystem.pinBacklogDirectory();
	const config = await filesystem.loadConfig({ useCache: false });
	if (!config || config.projects?.length) throw new Error("Tracker requires a configured standalone board.");
	const backlog = await realpath(filesystem.backlogDir);
	if (!inside(root, backlog) || !(await lstat(filesystem.backlogDir)).isDirectory())
		throw new Error("Tracker board is not local.");
	const configuredStateBase = () => process.env.BACKLOG_TRACKER_STATE_DIR ?? join(homedir(), ".backlog.md", "tracker");
	const stateBase = configuredStateBase();
	const identity = JSON.stringify([root, backlog, login]);
	const scope = JSON.stringify([identity, stateBase]);
	const assertContext = () => {
		if (configuredStateBase() !== stateBase || (action && !isCurrentContext(secret, scope, action.context)))
			throw new TrackerContextChanged();
	};
	assertContext();
	const directory = await externalStateDirectory(stateBase, root, backlog);
	const key = createHash("sha256").update(identity).digest("hex");
	const path = join(directory, `${key}.json`);
	const release = await lockfile.lock(path, {
		realpath: false,
		retries: { retries: 20, factor: 1, minTimeout: 25, maxTimeout: 25 },
	});
	try {
		filesystem.assertBacklogDirectoryBinding();
		assertContext();
		const subscriptions = await readSubscriptions(path);
		const prefix = config.prefixes?.task ?? "task";
		const [active, completed] = await Promise.all([
			readTrackerTasks(filesystem.tasksDir, backlog, prefix, true),
			readTrackerTasks(filesystem.completedTasksDir, backlog, prefix, false),
		]);
		const byId = new Map<string, Task | null>();
		for (const task of [...active, ...completed]) {
			const key = canonicalTaskId(task.id, prefix);
			byId.set(key, byId.has(key) ? null : task);
		}
		let changed = false;
		if (action) {
			const key = canonicalTaskId(action.taskId, prefix);
			const task = byId.get(key);
			if (
				action.rowToken !== undefined &&
				(!task?.taskGeneration ||
					!/^[a-f0-9]{64}$/.test(action.rowToken) ||
					!timingSafeEqual(Buffer.from(action.rowToken), Buffer.from(signRow(secret, scope, key, task.taskGeneration))))
			)
				throw new TrackerContextChanged();
			if (!task) throw new TrackerTaskNotFound("No unambiguous task with that ID on this board.");
			if (!task.taskGeneration) throw new Error("Cannot verify the identity of this legacy task.");
			const previous = subscriptions.get(key);
			changed = previous?.generation !== task.taskGeneration || previous.follow !== action.follow;
			subscriptions.set(key, { generation: task.taskGeneration, follow: action.follow });
		}
		const mine: TrackerRow[] = [];
		const followed: TrackerRow[] = [];
		for (const [key, task] of byId) {
			if (!task) continue;
			const row = projectRow(task, config, login);
			const saved = subscriptions.get(key);
			const sameGeneration = saved && saved.generation === task.taskGeneration ? saved : undefined;
			if (saved && !sameGeneration) {
				subscriptions.delete(key);
				changed = true;
			}
			if (row.roles.length && !sameGeneration && task.taskGeneration) {
				subscriptions.set(key, { generation: task.taskGeneration, follow: true });
				changed = true;
			}
			const result = {
				...row,
				followed: subscriptions.get(key)?.follow === true,
				...(task.taskGeneration && { rowToken: signRow(secret, scope, key, task.taskGeneration) }),
			};
			if (row.roles.length) mine.push(result);
			if (result.followed) followed.push(result);
		}
		filesystem.assertBacklogDirectoryBinding();
		assertContext();
		if (changed) await saveSubscriptions(path, subscriptions);
		return { login, context: signContext(secret, scope, Date.now() + CONTEXT_LIFETIME), mine, followed };
	} finally {
		await release();
	}
}
