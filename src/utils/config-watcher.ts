import { type FSWatcher, unwatchFile, watch, watchFile } from "node:fs";
import { basename, dirname } from "node:path";
import { parseDocument } from "yaml";
import type { Core } from "../core/backlog.ts";
import { BacklogDirectoryChangedError, type FileSystem } from "../file-system/operations.ts";
import type { BacklogConfig } from "../types/index.ts";

export interface ConfigWatcherCallbacks {
	onConfigChanged?: (config: BacklogConfig | null) => void | Promise<void>;
}

interface ConfigWatcherHandle {
	stop(): void;
}

const CONFIG_SETTLE_DELAY_MS = 50;
const CONFIG_STABILITY_DELAY_MS = 25;
const CONFIG_READ_ATTEMPTS = 8;
const CONFIG_POLL_INTERVAL_MS = 500;
const BOOLEAN_CONFIG_KEYS = new Set([
	"auto_open_browser",
	"hide_empty_columns",
	"remote_operations",
	"uuid_task_publication",
	"auto_commit",
	"filesystem_only",
	"filesystemOnly",
	"bypass_git_hooks",
	"auto_assign_document_ids",
	"check_active_branches",
]);
const ARRAY_CONFIG_KEYS = new Set(["statuses", "labels", "types", "priorities"]);
const INTEGER_CONFIG_KEYS = new Set(["max_column_width", "default_port", "zero_padded_ids", "active_branch_days"]);
function hasValidExplicitValues(content: string, config: BacklogConfig): boolean {
	// Check top-level YAML values before the config parser's defaults/coercions, not their layout.
	const document = parseDocument(content, { uniqueKeys: false });
	if (document.errors.length) return false;
	const entries = document.toJS({ mapAsMap: true }) as unknown;
	if (entries === null) return true;
	if (!(entries instanceof Map)) return false;
	for (const [key, value] of entries as Map<unknown, unknown>) {
		if (typeof key !== "string") continue;
		if (ARRAY_CONFIG_KEYS.has(key) && !Array.isArray(value)) return false;
		if (key === "definition_of_done" && config.definitionOfDone === undefined) return false;
		if ((key === "project_name" || key === "date_format") && (typeof value !== "string" || !value.trim())) return false;
		if (BOOLEAN_CONFIG_KEYS.has(key) && typeof value !== "boolean") return false;
		if (INTEGER_CONFIG_KEYS.has(key)) {
			if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return false;
			if (key === "max_column_width" && value < 1) return false;
			if (key === "default_port" && value > 65_535) return false;
		}
		if (key === "task_prefix" && (typeof value !== "string" || !/^[a-zA-Z]+$/.test(value))) return false;
	}
	return true;
}

export function isUsableConfig(config: BacklogConfig | null, content: string): config is BacklogConfig {
	return Boolean(
		config?.projectName.trim() &&
			Array.isArray(config.statuses) &&
			Array.isArray(config.labels) &&
			config.dateFormat.trim() &&
			hasValidExplicitValues(content, config),
	);
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

export function watchConfigFile(filesystem: FileSystem, callbacks: ConfigWatcherCallbacks): ConfigWatcherHandle {
	const configPath = filesystem.configFilePath;
	const configDirectory = dirname(configPath);
	const configFilename = basename(configPath);
	let watcher: FSWatcher | null = null;
	let generation = 0;
	let stopped = false;
	let processing = false;
	let pending = false;
	let lastPublishedContent = filesystem.getCachedConfigContent(configPath);

	const notifyAfterStableRead = async (eventGeneration: number): Promise<void> => {
		for (let attempt = 0; attempt < CONFIG_READ_ATTEMPTS; attempt++) {
			await delay(attempt === 0 ? CONFIG_SETTLE_DELAY_MS : CONFIG_STABILITY_DELAY_MS);
			if (stopped || eventGeneration !== generation) {
				return;
			}

			try {
				const firstContent = await Bun.file(configPath).text();
				await delay(CONFIG_STABILITY_DELAY_MS);
				if (stopped || eventGeneration !== generation) {
					return;
				}
				const secondContent = await Bun.file(configPath).text();
				if (firstContent !== secondContent) {
					continue;
				}
				if (secondContent === lastPublishedContent) {
					return;
				}

				const config = filesystem.parseConfig(secondContent);
				if (!isUsableConfig(config, secondContent)) {
					continue;
				}
				if (stopped || eventGeneration !== generation) {
					return;
				}
				let published: BacklogConfig | null = config;
				try {
					if (!filesystem.publishConfig(config, configPath, secondContent)) continue;
				} catch (error) {
					if (!(error instanceof BacklogDirectoryChangedError)) throw error;
					// Tell workspace readers to refresh the error, while observers stay on their original records.
					published = null;
				}
				while (!stopped && eventGeneration === generation) {
					try {
						await callbacks.onConfigChanged?.(published);
						lastPublishedContent = secondContent;
						break;
					} catch {
						await delay(CONFIG_STABILITY_DELAY_MS);
					}
				}
				return;
			} catch {
				// Atomic writes can temporarily remove or lock the watched path on Windows, and the
				// parser rejects values it cannot read; either way the last good config stays cached.
			}
		}
	};
	const drainStableReads = async (): Promise<void> => {
		if (processing) return;
		processing = true;
		try {
			do {
				pending = false;
				await notifyAfterStableRead(generation);
			} while (!stopped && pending);
		} finally {
			processing = false;
			if (!stopped && pending) {
				void drainStableReads().catch(() => {});
			}
		}
	};
	const scheduleStableRead = () => {
		generation += 1;
		pending = true;
		void drainStableReads().catch(() => {});
	};
	const pollListener = () => scheduleStableRead();
	const pollWatcher = watchFile(configPath, { interval: CONFIG_POLL_INTERVAL_MS }, pollListener);
	pollWatcher.unref();

	const stop = () => {
		stopped = true;
		generation += 1;
		unwatchFile(configPath, pollListener);
		if (watcher) {
			try {
				watcher.close();
			} catch {
				// Ignore
			}
			watcher = null;
		}
	};

	try {
		watcher = watch(configDirectory, (eventType, filename) => {
			if (eventType !== "change" && eventType !== "rename") {
				return;
			}
			const changedFilename = filename;
			if (eventType !== "rename" && changedFilename && basename(changedFilename) !== configFilename) {
				return;
			}
			scheduleStableRead();
		});
		watcher.on("error", (error) => {
			if (process.env.DEBUG) {
				console.warn("Config watcher error", error);
			}
		});
	} catch {}

	scheduleStableRead();

	return { stop };
}

export function watchConfig(core: Core, callbacks: ConfigWatcherCallbacks): ConfigWatcherHandle {
	return watchConfigFile(core.filesystem, callbacks);
}
