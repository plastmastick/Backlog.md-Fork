import { existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { planV1InstructionUpgrade, readInstructionText, refreshAgentInstructions } from "../agent-instructions.ts";
import { DEFAULT_DIRECTORIES } from "../constants/index.ts";
import { patchConfigValues } from "../file-system/config-serialization.ts";
import { FileSystem } from "../file-system/operations.ts";
import { markdownHeader } from "../markdown/document-file.ts";
import { patchFrontmatter } from "../markdown/frontmatter.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import type { BacklogConfig } from "../types/index.ts";
import { documentIdKey } from "../utils/document-id.ts";
import { isWithin } from "../utils/path-within.ts";
import { readTaskGeneration } from "../utils/task-generation.ts";
import { canonicalTaskId, extractDraftIdFromFilename, extractTaskIdFromFilename } from "../utils/task-path.ts";
import { isTerminalStatus } from "../utils/terminal-status.ts";
import { moveWithoutReplacing } from "./archived-task-move.ts";
import { normalizeValidatedDocumentLabels } from "./record-lifecycle.ts";

interface RecordChange {
	kind: "task" | "draft" | "document";
	id: string;
	path: string;
	before: string;
	after: string;
	completedPath?: string;
}

/** Check the nearest existing parent too: completed/ and lock directories may not exist yet. */
async function checkUpgradePath(root: string, path: string) {
	let current = path;
	while (current !== root) {
		if (!isWithin(root, current)) throw new Error(`Cannot upgrade outside the project: ${path}`);
		const entry = await lstat(current).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (entry) {
			if (!isWithin(root, await realpath(current)) || (entry.isFile() && entry.nlink > 1)) {
				throw new Error(`Cannot upgrade through an external or shared link: ${path}`);
			}
			return current === path;
		}
		current = dirname(current);
	}
	return false;
}

/** Ordinary document reads can follow folder links. An automatic migration cannot own external files. */
async function checkUpgradeDirectories(fs: FileSystem) {
	const root = fs.rootDir;
	const folders = [
		fs.tasksDir,
		fs.archiveTasksDir,
		fs.completedTasksDir,
		join(fs.backlogDir, DEFAULT_DIRECTORIES.DRAFTS),
		join(fs.backlogDir, DEFAULT_DIRECTORIES.ARCHIVE_DRAFTS),
	];
	for (const folder of folders) await checkUpgradePath(root, folder);
	const pending = [fs.docsDir, fs.archiveDocsDir];
	const seen = new Set<string>();
	for (const folder of pending) {
		if (!(await checkUpgradePath(root, folder))) continue;
		const actual = await realpath(folder);
		if (seen.has(actual)) continue;
		seen.add(actual);
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isSymbolicLink()) {
				await checkUpgradePath(root, path);
				if ((await stat(path)).isDirectory()) pending.push(path);
			} else if (entry.isDirectory()) pending.push(path);
		}
	}
}

function mergeLabels(labels: unknown, additions: string[]): string[] {
	const existing = normalizeValidatedDocumentLabels(labels, "Labels") ?? [];
	return normalizeValidatedDocumentLabels([...existing, ...additions], "Labels") ?? [];
}

/** A real directory or an explicit path is a mount. Only a category used by a 1.x task
 * identifies a list of bare names as the old project vocabulary, including unused names. */
function categorySettings(fs: FileSystem, config: BacklogConfig, used: Set<string>) {
	const projects = config.projects ?? [];
	const isCategory = (name: string) => used.has(name.toLowerCase());
	if (!projects.some(isCategory)) return;
	const mounts = projects.filter((name) => /[\\/]/.test(name) || existsSync(resolve(fs.rootDir, name)));
	const categories = projects.filter((name) => !mounts.includes(name) && (!mounts.length || isCategory(name)));
	if (!categories.length) return;
	const remaining = projects.filter((name) => !categories.includes(name));
	return {
		projects: remaining.length ? remaining : undefined,
		labels: mergeLabels(config.labels, categories),
	};
}

async function readUpgradeText(path: string) {
	const bytes = await readFile(path);
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch (cause) {
		throw new Error(`Cannot upgrade ${path}: invalid UTF-8.`, { cause });
	}
}

async function readRecord(path: string) {
	try {
		const before = await readUpgradeText(path);
		const header = markdownHeader(before);
		const { frontmatter } = parseMarkdown(header);
		return { before, header, frontmatter };
	} catch (error) {
		throw new Error(`Cannot upgrade ${path}: ${error instanceof Error ? error.message : error}`, { cause: error });
	}
}

/** Either the file name or the stored ID can occupy the destination ID. Count a file only once. */
function recordClaims(claims: Map<string, Set<string>>, id: string, path: string) {
	for (const claimed of [id, extractTaskIdFromFilename(basename(path))]) {
		if (!claimed) continue;
		const key = canonicalTaskId(claimed);
		const paths = claims.get(key) ?? new Set<string>();
		paths.add(path);
		claims.set(key, paths);
	}
}

function checkCompletedTargets(changes: RecordChange[], claims: Map<string, Set<string>>) {
	for (const { id, path, completedPath } of changes) {
		if (!completedPath) continue;
		const fileId = extractTaskIdFromFilename(basename(path));
		if (fileId && canonicalTaskId(fileId) !== canonicalTaskId(id)) {
			throw new Error(
				`Cannot move ${path}. The filename claims ${fileId} but the record contains ${id}. Resolve the ID mismatch first.`,
			);
		}
		const paths = claims.get(canonicalTaskId(id)) ?? new Set<string>();
		if (existsSync(completedPath)) paths.add(completedPath);
		if (paths.size > 1) {
			throw new Error(
				`Cannot move ${id} to completed. Resolve the conflicting records first: ${[...paths].join(", ")}. Run 'backlog --project . doctor' in this project to review them.`,
			);
		}
	}
}

async function planTasks(fs: FileSystem, config: BacklogConfig) {
	const changes: RecordChange[] = [];
	const categories = new Set<string>();
	const claims = new Map<string, Set<string>>();
	for (const { path, draft } of await fs.taskFilesForRecordMove()) {
		await checkUpgradePath(fs.rootDir, path);
		const { before, header, frontmatter } = await readRecord(path);
		const id = String(frontmatter.id ?? "");
		if (!draft) recordClaims(claims, id, path);
		const project = typeof frontmatter.project === "string" ? frontmatter.project.trim() : "";
		const completed =
			!draft && dirname(path) === fs.archiveTasksDir && isTerminalStatus(String(frontmatter.status), config.statuses);
		if (!project && !completed) continue;
		if (!id) throw new Error(`Cannot upgrade a record without an ID: ${path}`);

		let after = before;
		if (project) {
			categories.add(project.toLowerCase());
			const labels = mergeLabels(frontmatter.labels, [project]);
			after =
				patchFrontmatter(header, { project: undefined, labels }, { keepEntryPositions: true }) +
				before.slice(header.length);
		}
		changes.push({
			kind: draft ? "draft" : "task",
			id,
			path,
			before,
			after,
			completedPath: completed ? join(fs.completedTasksDir, basename(path)) : undefined,
		});
	}
	checkCompletedTargets(changes, claims);
	return { changes, settings: categorySettings(fs, config, categories) };
}

async function planDocuments(fs: FileSystem) {
	const changes: RecordChange[] = [];
	const unreadable: string[] = [];
	const documents = await fs.listStoredDocuments(unreadable);
	for (const doc of documents) {
		if (doc.kind === "file" || doc.excludedFromBacklog || !documentIdKey(doc.id)) continue;
		const path = fs.contentRecordFilePath("document", doc);
		await checkUpgradePath(fs.rootDir, path);
		const { before, header, frontmatter } = await readRecord(path);
		if (!Array.isArray(frontmatter.tags)) continue;
		const labels = mergeLabels(frontmatter.labels, frontmatter.tags.map(String));
		const after =
			patchFrontmatter(header, { tags: undefined, labels }, { keepEntryPositions: true }) + before.slice(header.length);
		changes.push({ kind: "document", id: doc.id, path, before, after });
	}
	return { changes, unreadable };
}

// The tracker identifies an unmarked card by its inode and birth time until its first ordinary edit.
async function updateLegacyTask(root: string, { path, before, after }: RecordChange) {
	const file = await open(path, "r+");
	try {
		const opened = await file.stat({ bigint: true });
		await checkUpgradePath(root, path);
		const current = await stat(path, { bigint: true });
		const original = Buffer.from(before);
		if (
			opened.nlink !== 1n ||
			opened.ino !== current.ino ||
			opened.dev !== current.dev ||
			!(await file.readFile()).equals(original)
		) {
			throw new Error(`${path} changed during upgrade. Try again.`);
		}
		const replace = async (bytes: Buffer) => {
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
				if (!bytesWritten) throw new Error(`Cannot write ${path}`);
				offset += bytesWritten;
			}
			await file.truncate(bytes.length);
			await file.sync();
		};
		try {
			await replace(Buffer.from(after));
		} catch (error) {
			await replace(original);
			throw error;
		}
	} finally {
		await file.close();
	}
}

async function applyChange(fs: FileSystem, change: RecordChange) {
	const { id, kind, path, before, after, completedPath } = change;
	const apply = async () => {
		await checkUpgradePath(fs.rootDir, path);
		const legacy =
			kind === "task" && !readTaskGeneration(parseMarkdown(markdownHeader(before)).frontmatter.task_generation);
		if (completedPath) {
			await checkUpgradePath(fs.rootDir, completedPath);
			await mkdir(dirname(completedPath), { recursive: true });
			await fs.withRecordMove(async () => {
				if ((await readUpgradeText(path)) !== before) throw new Error(`${path} changed during upgrade. Try again.`);
				await moveWithoutReplacing(path, completedPath, { forbidCopy: legacy });
			});
		}
		// Only convert categories after the move succeeds. A retry also scans completed tasks.
		if (before !== after) {
			const target = completedPath ?? path;
			await checkUpgradePath(fs.rootDir, target);
			if (legacy) await updateLegacyTask(fs.rootDir, { ...change, path: target });
			else await fs.writeRecordIfUnchanged(target, before, after, id);
		}
	};
	if (kind === "document") return fs.withContentRecordLock(kind, id, apply);
	if (kind === "draft") {
		const canonicalId = extractDraftIdFromFilename(basename(path));
		if (!canonicalId) throw new Error(`Cannot identify draft at ${path}`);
		return fs.withDraftLock({ filePath: path, canonicalId }, apply);
	}
	return fs.withTaskLock({ id, filePath: path }, apply);
}

async function checkInstructions(root: string, init: boolean) {
	const planned = await planV1InstructionUpgrade(root);
	if (planned || init) await checkUpgradePath(root, join(root, "AGENTS.md"));
	const claude = join(root, "CLAUDE.md");
	// Startup reports directories per file. Init needs a writable instruction file.
	if ((await checkUpgradePath(root, claude)) && (init || !(await stat(claude)).isDirectory())) {
		await readInstructionText(claude);
	}
	return planned;
}

/** Run before routing commands. Only config.yml records completion of the data upgrade. */
export async function upgradeV1Project(projectRoot: string, mode: "startup" | "init" | "ui" | "mcp" = "startup") {
	const root = await realpath(projectRoot);
	const fs = new FileSystem(root);
	const { configPath, backlogPath } = fs.resolveBacklogDirectoryInfo();
	if (!configPath || !existsSync(configPath)) {
		if (mode === "init") await checkInstructions(root, true);
		return;
	}
	const initial = fs.parseConfig(await readUpgradeText(configPath), "1.x");
	if (initial.dataSchemaVersion === 2) {
		if (initial.manageAgentInstructions === false) return;
		if (mode === "init") {
			await checkInstructions(root, true);
			return;
		}
		if (!(await planV1InstructionUpgrade(root))) {
			if (mode === "startup") return;
			return { records: 0, changedConfig: false, pending: undefined, ...(await refreshAgentInstructions(root)) };
		}
	}
	if (!backlogPath || !existsSync(backlogPath)) return;
	await checkUpgradePath(root, configPath);
	await checkUpgradePath(root, backlogPath);
	await checkUpgradePath(root, join(backlogPath, ".locks"));
	return fs.withCreateLock(async () => {
		// Another command may have completed the upgrade while this one waited.
		await checkUpgradePath(root, configPath);
		const source = await readUpgradeText(configPath);
		const config = fs.parseConfig(source, "1.x");
		const instructions =
			config.manageAgentInstructions === false ? undefined : await checkInstructions(root, mode === "init");
		const changes: RecordChange[] = [];
		let settings: ReturnType<typeof categorySettings>;
		let pending: string | undefined;
		if (config.dataSchemaVersion !== 2) {
			await checkUpgradeDirectories(fs);
			const [tasks, docs] = await Promise.all([planTasks(fs, config), planDocuments(fs)]);
			settings = tasks.settings;
			changes.push(...tasks.changes, ...docs.changes);
			if (docs.unreadable.length) {
				pending = `Cannot finish the 2.0 upgrade. Run 'backlog doctor' to check unreadable documents: ${docs.unreadable.join(", ")}.`;
			}
		}
		if (pending && mode === "init") throw new Error(pending);
		if ((await readUpgradeText(configPath)) !== source) {
			throw new Error(`${configPath} changed during upgrade. Run the command again.`);
		}
		// The task project fields are evidence for the config change. Keep them until it succeeds.
		let updated = source;
		if (settings) {
			await checkUpgradePath(root, configPath);
			updated = patchConfigValues(source, configPath, settings);
			await fs.writeRecordIfUnchanged(configPath, source, updated, "projects");
		}
		for (const change of changes) await applyChange(fs, change);

		const result = { records: changes.length, changedConfig: !!settings, pending };
		// Keep valid records readable. Retry after the user fixes the unreadable documents.
		if (pending) return { ...result, updated: [], failed: [] };
		// Init writes and reports its own instructions.
		if (mode !== "init" && instructions) {
			const { path, before, after } = instructions;
			await checkUpgradePath(root, path);
			if (after && after !== before) {
				if (before === undefined) await writeFile(path, after, { flag: "wx" });
				else await fs.writeRecordIfUnchanged(path, before, after, "AGENTS.md");
			}
		}
		const refreshed =
			config.manageAgentInstructions !== false &&
			(mode === "ui" || mode === "mcp" || (mode === "startup" && instructions))
				? await refreshAgentInstructions(root)
				: { updated: [], failed: [] };
		if (mode !== "init" && instructions?.after && instructions.after !== instructions.before)
			refreshed.updated.unshift(instructions.path);
		if (config.dataSchemaVersion !== 2 && !refreshed.failed.length) {
			await checkUpgradePath(root, configPath);
			const completed = patchConfigValues(updated, configPath, { data_schema_version: 2 });
			await fs.writeRecordIfUnchanged(configPath, updated, completed, "data_schema_version");
		}
		if (mode === "init") return;
		return { ...refreshed, ...result };
	});
}
