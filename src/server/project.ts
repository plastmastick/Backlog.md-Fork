import { isAbsolute, join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import {
	ChangeNotCommittedError,
	Core,
	formatCleanupResult,
	RecordRefusedError,
	type TaskEditResult,
	TaskUpdateNotCommittedError,
	UuidTaskWriteError,
} from "../core/backlog.ts";
import { applyBrowserConfigUpdates, CRM_FIELDS, CRM_VISIBILITY } from "../core/config-schema.ts";
import type { ContentStore } from "../core/content-store.ts";
import { readTaskReferences } from "../core/groma-references.ts";
import { defaultProjectName, initializeProject } from "../core/init.ts";
import { MilestoneHandlers, MilestoneOperationError } from "../core/milestones.ts";
import { readMutationDemotionCause } from "../core/mutation-state.ts";
import {
	findParentTask,
	parentNotFoundMessage,
	parseSearchQuery,
	parseSearchTypes,
	parseTaskListQuery,
	readTaskList,
	runSearchQuery,
} from "../core/project-list-queries.ts";
import { parseStatisticsWindowParam } from "../core/statistics.ts";
import { loadSingleProjectStatistics } from "../core/statistics-loader.ts";
import { TaskCompletionConflict } from "../core/task-completion.ts";
import { loadTaskDetail } from "../core/task-detail.ts";
import { TaskAssignmentConflict } from "../core/task-fields.ts";
import {
	normalizeTaskCreatePayload,
	normalizeTaskUpdatePayload,
	parseDueDatePayload,
	TaskProjectError,
} from "../core/task-lifecycle.ts";
import { UuidPublicationError, UuidTaskPublisher } from "../core/uuid-task-publication.ts";
import { readWorkspaceProjectCounts, readWorkspaceProjectData } from "../core/workspace.ts";
import { WorkspaceWatch } from "../core/workspace-watch.ts";
import { isConfigValueError, isCreateLockError, isTaskLockError, ProjectFileError } from "../file-system/operations.ts";
import { backgroundRefresh } from "../git/refresh.ts";
import type { BacklogConfig, Task } from "../types/index.ts";
import { isParticipantLogin, isParticipantRole } from "../utils/board-metadata.ts";
import type { BrowserLoadingState } from "../utils/browser-loading-state.ts";
import { isUsableConfig } from "../utils/config-watcher.ts";
import { isAmbiguousIdError } from "../utils/entity-id.ts";
import { resolveMilestoneInputForStorage } from "../utils/milestone-storage.ts";
import { getTaskPrefixError } from "../utils/prefix-config.ts";
import { calculateStageDurations, type StageDurationSnapshot } from "../utils/stage-durations.ts";
import { getValidStatuses } from "../utils/status.ts";
import { canonicalTaskId, isValidTaskId } from "../utils/task-id.ts";
import { isAmbiguousTaskIdError, LOCAL_TASK_LOOKUP_HINT, taskNotFoundMessage } from "../utils/task-path.ts";
import { TaskChangedError } from "../utils/task-revision.ts";
import { InvalidTaskRoleError, TASK_ROLE_FIELDS } from "../utils/task-roles.ts";
import { projectPageBase } from "../web/lib/workspace.ts";
import { type BoardSyncResult, BoardSyncWorker } from "./board-sync.ts";
import { openInEditor, projectFileErrorResponse, readMovedState } from "./record-responses.ts";
import { BrowserRecords } from "./record-routes.ts";
import { browserReleaseRoutes } from "./release-routes.ts";
import { duplicateGroupRows, statisticsWithTaskRows, taskRow } from "./task-rows.ts";

/**
 * Lookups stay local on every surface, but the CLI's hint ends by telling the reader to open
 * 'backlog browser' - nonsensical once the rejected save already happened there. Same fact,
 * addressed to a reader who is already in the browser.
 */
const WEB_TASK_LOOKUP_HINT =
	"Task lookups read only the local working copy; a task that exists only on another branch cannot be referenced yet.";

function formatErrorForWeb(message: string): string {
	return message.replace(LOCAL_TASK_LOOKUP_HINT, WEB_TASK_LOOKUP_HINT);
}

function withTaskRoles<T extends Task>(task: T): T {
	return { ...task, ...Object.fromEntries(TASK_ROLE_FIELDS.map(({ field }) => [field, task[field] ?? null])) };
}

/** HTTP spellings only. Core parses the values and checks the project configuration. */
function completionConflict(error: TaskCompletionConflict): Response {
	return Response.json({ error: error.prompt, code: "UNCHECKED_CRITERIA" }, { status: 409 });
}

function listOptions(params: URLSearchParams) {
	const entries = (...names: string[]) => names.flatMap((name) => params.getAll(name)).filter(Boolean);
	return {
		status: entries("status"),
		excludeStatus: entries("excludeStatus", "exclude-status", "excludeStatuses", "exclude-statuses"),
		priority: entries("priority"),
		labels: entries("label", "labels"),
	};
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") {
		return value;
	}
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

export interface ProjectSocketData {
	project: BrowserProject;
	overview: boolean;
}

type UuidTaskOperation = "create" | "status" | "publish" | "recover" | "retry" | "refresh" | "incoming";

export function uuidTaskError(status: number, code: string, message: string, details?: { field: string }): Response {
	return Response.json({ code, message, ...details }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Owns one checkout's requests, services and live updates for the life of the browser server. */
export class BrowserProject {
	readonly core: Core;
	readonly basePath: string;
	private readonly uuidPublisher: UuidTaskPublisher;
	private readonly boardSync: BoardSyncWorker;
	private incomingRequest?: Promise<void>;
	private configWrites = Promise.resolve();
	private incomingCount: number | null = null;
	private gitActionRunning = false;
	private readonly projectSockets = new Set<ServerWebSocket<ProjectSocketData>>();
	private readonly overviewSockets = new Set<ServerWebSocket<ProjectSocketData>>();
	private stopOverviewWatcher?: () => void;
	private contentStore: ContentStore | null = null;
	private servicesReadyPromise: Promise<void> | null = null;
	private servicesInitialized = false;
	private browserLoadingState: BrowserLoadingState = { type: "loading", message: null };
	private unsubscribeContentStore?: () => void;
	private taskBroadcastTimer?: ReturnType<typeof setTimeout>;
	private pendingDataBroadcastScope: "tasks" | "milestones" = "tasks";
	private storeReadyBroadcasted = false;

	constructor(
		projectPath: string,
		readonly id?: string,
		private readonly overviewWatch = new WorkspaceWatch(),
		workspaceRoot?: string,
		mountedProject?: (id: string) => Core | undefined,
	) {
		this.core = new Core(projectPath, { enableWatchers: !id, workspaceRoot, mountedProject });
		this.uuidPublisher = new UuidTaskPublisher(this.core.filesystem.rootDir);
		this.boardSync = new BoardSyncWorker(this.core.filesystem.rootDir);
		if (id) this.core.filesystem.pinBacklogDirectory();
		this.basePath = id ? projectPageBase(id) : "";
	}

	private async resolveMilestoneInput(milestone: string): Promise<string> {
		const [activeMilestones, archivedMilestones] = await Promise.all([
			this.core.filesystem.listMilestones(),
			this.core.filesystem.listArchivedMilestones(),
		]);
		return resolveMilestoneInputForStorage(milestone, activeMilestones, archivedMilestones);
	}

	private async ensureServicesReady(): Promise<void> {
		if (!this.servicesReadyPromise) {
			this.publishBrowserLoadingState({ type: "loading", message: null });
			const readyPromise = this.initializeServices()
				.then(() => this.publishBrowserLoadingState({ type: "loaded" }))
				.catch((error) => {
					if (this.servicesReadyPromise === readyPromise) this.servicesReadyPromise = null;
					this.publishBrowserLoadingState({
						type: "error",
						message: error instanceof Error ? error.message : String(error),
					});
					throw error;
				});
			this.servicesReadyPromise = readyPromise;
		}
		await this.servicesReadyPromise;
	}

	private async initializeServices(): Promise<void> {
		const store = await this.core.openLiveSession((message) => {
			this.publishBrowserLoadingState({ type: "loading", message });
		});
		this.contentStore = store;

		if (!this.unsubscribeContentStore) {
			this.unsubscribeContentStore = store.subscribe((event) => {
				if (event.type === "config") {
					this.storeReadyBroadcasted = true;
					this.broadcastConfigUpdated();
					return;
				}

				if (event.type === "ready") {
					if (!this.storeReadyBroadcasted) {
						this.storeReadyBroadcasted = true;
						return;
					}
					this.broadcastDataUpdated();
					return;
				}

				// Broadcast for tasks/documents/decisions so clients refresh caches/search
				this.storeReadyBroadcasted = true;
				this.broadcastDataUpdated();
			});
		}

		this.servicesInitialized = true;
	}

	private async getContentStoreInstance(): Promise<ContentStore> {
		await this.ensureServicesReady();
		if (!this.contentStore) {
			throw new Error("Content store not initialized");
		}
		return this.contentStore;
	}

	private broadcastDataUpdated(scope: "tasks" | "milestones" = "tasks") {
		// Milestone changes widen the message so clients also refetch milestone
		// entities; the debounce keeps the widest scope seen in the window.
		if (scope === "milestones") this.pendingDataBroadcastScope = "milestones";
		if (this.taskBroadcastTimer) clearTimeout(this.taskBroadcastTimer);
		this.taskBroadcastTimer = setTimeout(() => {
			this.taskBroadcastTimer = undefined;
			const message = this.pendingDataBroadcastScope === "milestones" ? "milestones-updated" : "tasks-updated";
			this.pendingDataBroadcastScope = "tasks";
			this.broadcast(message);
		}, 75);
	}

	private broadcastConfigUpdated() {
		this.broadcast("config-updated");
	}

	private publishBrowserLoadingState(state: BrowserLoadingState) {
		this.browserLoadingState = state;
		this.broadcast(state);
	}

	private socketMessage(event: string | BrowserLoadingState): string {
		if (this.id) return JSON.stringify({ projectId: this.id, event });
		return typeof event === "string" ? event : JSON.stringify(event);
	}

	private broadcast(event: string | BrowserLoadingState, sockets = this.projectSockets) {
		const message = this.socketMessage(event);
		for (const ws of sockets) {
			try {
				ws.send(message);
			} catch {}
		}
	}

	connect(ws: ServerWebSocket<ProjectSocketData>): void {
		if (ws.data.overview) {
			this.overviewSockets.add(ws);
			try {
				this.stopOverviewWatcher ??= this.overviewWatch.watch(
					this.core,
					(change) => this.broadcast(change === "config" ? "config-updated" : "tasks-updated", this.overviewSockets),
					(error) => this.overviewWatchFailed(error),
				);
			} catch (error) {
				this.overviewWatchFailed(error);
				return;
			}
			ws.send(this.socketMessage({ type: "loaded" }));
			return;
		}
		this.projectSockets.add(ws);
		ws.send(this.socketMessage(this.browserLoadingState));
		if (this.browserLoadingState.type === "loading") void this.ensureServicesReady().catch(() => {});
	}

	disconnect(ws: ServerWebSocket<ProjectSocketData>): void {
		this.projectSockets.delete(ws);
		if (this.overviewSockets.delete(ws) && this.overviewSockets.size === 0) {
			this.stopOverviewWatcher?.();
			this.stopOverviewWatcher = undefined;
		}
	}

	private overviewWatchFailed(error: unknown): void {
		this.broadcast(
			{ type: "error", message: error instanceof Error ? error.message : String(error) },
			this.overviewSockets,
		);
		for (const ws of this.overviewSockets) {
			ws.close(1011, "Workspace Overview updates are unavailable");
			this.disconnect(ws);
		}
	}

	async open(): Promise<Response> {
		await this.core.ensureConfigLoaded();
		return new Response(null, { status: 204 });
	}

	async overview(req: Request): Promise<Response> {
		try {
			const query = new URL(req.url).searchParams;
			const overview = await backgroundRefresh.run(true, async () => {
				if (query.get("records") !== "true")
					return readWorkspaceProjectCounts(this.core, query.get("draftCount") === "true");
				const data = await readWorkspaceProjectData(this.core);
				return {
					...data,
					config: this.browserConfig(data.config),
					tasks: data.tasks.map(taskRow),
					drafts: data.drafts.map(taskRow),
				};
			});
			return Response.json(overview);
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
		}
	}

	/** A route that answers with several tasks or drafts sends each through `taskRow` (src/server/task-rows.ts). */
	routes() {
		return {
			...(this.id === undefined ? browserReleaseRoutes(this.core) : {}),
			"/api/stage-durations": { GET: () => this.handleGetStageDurations() },
			...new BrowserRecords(
				() => this.core,
				() => this.broadcastDataUpdated(),
				this.basePath,
			).routes(),
			"/api/tasks": {
				GET: async (req: Request) => await this.handleListTasks(req),
				POST: async (req: Request) => await this.handleCreateTask(req),
			},
			"/api/participants": { GET: () => this.handleParticipants() },
			...(this.id === undefined && { "/api/participant-roles": { GET: () => this.handleParticipantRoles() } }),
			"/api/task/:id": {
				GET: async (req: Request & { params: { id: string } }) => await this.handleGetTask(req.params.id),
			},
			"/api/tasks/:id": {
				GET: async (req: Request & { params: { id: string } }) => await this.handleGetTask(req.params.id),
				PUT: async (req: Request & { params: { id: string } }) => await this.handleUpdateTask(req, req.params.id),
			},
			"/api/tasks/:id/promote-answer": {
				POST: (req: Request & { params: { id: string } }) => this.handlePromoteTaskAnswer(req, req.params.id),
			},
			"/api/tasks/:id/archive": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleArchiveTask(req.params.id),
			},
			"/api/tasks/:id/restore": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleRestoreTask(req.params.id),
			},
			"/api/tasks/:id/delete": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleDeleteTask(req.params.id, req),
			},
			"/api/tasks/:id/demote": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleDemoteTask(req.params.id),
			},
			"/api/statuses": {
				GET: async () => await this.handleGetStatuses(),
			},
			"/api/config": {
				GET: async () => await this.handleGetConfig(),
				PUT: async (req: Request) => await this.handleUpdateConfig(req),
			},
			"/api/drafts": {
				GET: async (req: Request) => await this.handleListDrafts(req),
			},
			"/api/drafts/:id/promote": {
				POST: async (req: Request & { params: { id: string } }) => await this.handlePromoteDraft(req, req.params.id),
			},
			"/api/drafts/:id/restore": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleRestoreTask(req.params.id, true),
			},
			"/api/drafts/:id/delete": {
				POST: async (req: Request & { params: { id: string } }) =>
					await this.handleDeleteTask(req.params.id, req, true),
			},
			"/api/milestones": {
				GET: async () => await this.handleListMilestones(),
				POST: async (req: Request) => await this.handleCreateMilestone(req),
			},
			"/api/milestones/archived": {
				GET: async () => await this.handleListArchivedMilestones(),
			},
			"/api/milestones/:id": {
				GET: async (req: Request & { params: { id: string } }) => await this.handleGetMilestone(req.params.id),
				PUT: async (req: Request & { params: { id: string } }) => await this.handleUpdateMilestone(req, req.params.id),
				DELETE: async (req: Request & { params: { id: string } }) =>
					await this.handleRemoveMilestone(req, req.params.id),
			},
			"/api/milestones/:id/archive": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleArchiveMilestone(req.params.id),
			},
			"/api/milestones/:id/restore": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleRestoreMilestone(req.params.id),
			},
			"/api/milestones/:id/delete": {
				POST: async (req: Request & { params: { id: string } }) => await this.handleDeleteMilestone(req.params.id),
			},
			"/api/tasks/reorder": {
				POST: async (req: Request) => await this.handleReorderTask(req),
			},
			"/api/tasks/move": {
				POST: async (req: Request) => await this.handleMoveTasks(req),
			},
			"/api/tasks/cleanup": {
				GET: async (req: Request) => await this.handleCleanupPreview(req),
			},
			"/api/tasks/duplicates": {
				GET: async () => await this.handleGetDuplicateTasks(),
				POST: async (req: Request) => await this.handleRepairDuplicateTasks(req),
			},
			"/api/tasks/cleanup/execute": {
				POST: async (req: Request) => await this.handleCleanupExecute(req),
			},
			"/api/statistics": {
				GET: async (req: Request) => await this.handleGetStatistics(req),
			},
			"/api/status": {
				GET: async () => await this.handleGetStatus(),
			},
			"/api/init": {
				POST: async (req: Request) => await this.handleInit(req),
			},
			"/api/search": {
				GET: async (req: Request) => await this.handleSearch(req),
			},
			// The file viewer reads through the Core for this project.
			"/api/project-file": {
				GET: async (req: Request) => await this.handleReadProjectFile(req),
			},
			"/api/project-file/open-in-editor": {
				POST: async (req: Request) => await this.handleOpenProjectFileInEditor(req),
			},
		};
	}

	uuidTaskRoutes() {
		const route = (operation: UuidTaskOperation) => (req: Request, server: Server<ProjectSocketData>) =>
			this.handleUuidTask(req, server, operation);
		return {
			"/api/uuid-tasks": { POST: route("create") },
			"/api/uuid-tasks/status": { GET: route("status") },
			"/api/uuid-tasks/publish": { POST: route("publish") },
			"/api/uuid-tasks/recover": { POST: route("recover") },
			"/api/uuid-tasks/retry": { POST: route("retry") },
			"/api/uuid-tasks/refresh": { POST: route("refresh") },
			"/api/uuid-tasks/incoming": { POST: route("incoming") },
		};
	}

	closeSockets(): void {
		for (const ws of [...this.projectSockets, ...this.overviewSockets]) {
			try {
				ws.close();
			} catch {}
			this.disconnect(ws);
		}
	}

	async stop(): Promise<void> {
		// A socket can start Core indexing without an HTTP request keeping the server open.
		// Let it finish before releasing its services, including when initialization failed.
		await this.servicesReadyPromise?.catch(() => {});
		if (this.taskBroadcastTimer) clearTimeout(this.taskBroadcastTimer);
		this.taskBroadcastTimer = undefined;
		// Stop filesystem watcher first to reduce churn
		try {
			this.unsubscribeContentStore?.();
			this.unsubscribeContentStore = undefined;
		} catch {}

		this.core.disposeSearchService();
		this.core.disposeContentStore();
		this.contentStore = null;
		this.servicesReadyPromise = null;
		this.servicesInitialized = false;
		this.browserLoadingState = { type: "loading", message: null };
		this.storeReadyBroadcasted = false;
		this.pendingDataBroadcastScope = "tasks";
	}

	private async handleReadProjectFile(req: Request): Promise<Response> {
		const path = new URL(req.url).searchParams.get("path") ?? "";
		try {
			return Response.json(await this.core.readProjectFile(path));
		} catch (error) {
			if (error instanceof ProjectFileError) return projectFileErrorResponse(error);
			console.error("Error reading project file:", error);
			return Response.json({ error: `${path} could not be read.` }, { status: 500 });
		}
	}

	private async handleOpenProjectFileInEditor(req: Request): Promise<Response> {
		const body = await req.json().catch(() => null);
		return openInEditor(this.core, { kind: "project", path: typeof body?.path === "string" ? body.path : "" });
	}

	// Task handlers
	private async handleListTasks(req: Request): Promise<Response> {
		let refreshCrossBranch = this.servicesInitialized;
		await this.ensureServicesReady();
		const params = new URL(req.url).searchParams;
		const state = params.get("state");
		if (state && !["active", "completed", "archived"].includes(state)) {
			return Response.json(
				{ error: "Invalid state filter. Valid values are: active, completed, archived" },
				{ status: 400 },
			);
		}
		try {
			const query = await parseTaskListQuery(this.core, {
				...listOptions(params),
				assignee: params.get("assignee") ?? undefined,
				parent: params.get("parent") ?? undefined,
				milestone: params.get("milestone") ?? undefined,
				type: params.getAll("type"),
				search: params.get("search") ?? undefined,
				completed: state === "completed",
				archived: state === "archived",
			});
			let parentId: string | undefined;
			if (query.parent) {
				try {
					parentId = await findParentTask(this.core, query.parent, refreshCrossBranch);
				} catch (error) {
					if (error instanceof RecordRefusedError) return Response.json({ error: error.message }, { status: 409 });
					throw error;
				}
				if (!parentId) return Response.json({ error: parentNotFoundMessage(query.parent) }, { status: 404 });
				refreshCrossBranch = false;
			}
			const tasks = await readTaskList(this.core, query, parentId, {
				includeCrossBranch: params.get("crossBranch") !== "false",
				refreshCrossBranch,
			});
			return Response.json(tasks.map(taskRow));
		} catch (error) {
			if (error instanceof RecordRefusedError) return Response.json({ error: error.message }, { status: 400 });
			throw error;
		}
	}

	private async handleSearch(req: Request): Promise<Response> {
		try {
			const params = new URL(req.url).searchParams;
			const options = {
				...listOptions(params),
				type: [...params.getAll("type"), ...params.getAll("types")],
				taskType: params.getAll("taskType"),
				assignee: [...params.getAll("assignee"), ...params.getAll("assignees")],
				modifiedFile: [...params.getAll("modifiedFile"), ...params.getAll("modifiedFiles")],
				limit: params.get("limit") || undefined,
			};
			const types = parseSearchTypes(options);
			if (!types.length) return Response.json({ error: "type must be task, document, or decision" }, { status: 400 });
			const query = await parseSearchQuery(this.core, options, types);
			const results = await runSearchQuery(this.core, params.get("query") ?? undefined, query, {
				includeReadiness: params.get("includeReadiness") === "true",
				refreshCrossBranch: true,
			});
			return Response.json(
				results.map((result) => (result.type === "task" ? { ...result, task: taskRow(result.task) } : result)),
			);
		} catch (error) {
			if (error instanceof RecordRefusedError) return Response.json({ error: error.message }, { status: 400 });
			console.error("Error performing search:", error);
			return Response.json({ error: "Search failed" }, { status: 500 });
		}
	}

	private async readParticipantLogins(): Promise<string[]> {
		let source: string;
		try {
			source = (await this.core.readProjectFile(join(this.core.filesystem.backlogDirName, "participants.json")))
				.content;
		} catch (error) {
			if (error instanceof ProjectFileError && error.reason === "missing") return [];
			throw error;
		}
		const participants: unknown = JSON.parse(source);
		if (!Array.isArray(participants) || !participants.every(isParticipantLogin))
			throw new Error("Invalid participants.json");
		return participants;
	}

	private async handleParticipants(): Promise<Response> {
		const unique = new Map<string, string>();
		try {
			await this.core.filesystem.loadConfig();
			for (const login of await this.readParticipantLogins()) {
				if (!unique.has(login.toLowerCase())) unique.set(login.toLowerCase(), login);
			}
		} catch {
			/* The suggestions endpoint keeps its existing empty-directory behavior. */
		}
		return Response.json([...unique.values()], { headers: { "Cache-Control": "no-store" } });
	}

	private async handleParticipantRoles(): Promise<Response> {
		try {
			const config = await this.core.filesystem.loadConfig({ useCache: false });
			if (!config) return Response.json({ error: "Configuration not found" }, { status: 404 });
			const entries = (await this.readParticipantLogins()).map((login) => ({
				login,
				role: config.participantRoles?.[login.toLowerCase()] ?? null,
			}));
			return Response.json(entries, { headers: { "Cache-Control": "no-store" } });
		} catch {
			return Response.json({ error: "Could not read the participant directory" }, { status: 500 });
		}
	}

	private async checkIncoming(): Promise<Response> {
		if (!this.gitActionRunning) {
			this.incomingRequest ??= this.boardSync
				.run(true)
				.then(
					(result) => {
						if (result.outcome !== "busy") this.incomingCount = result.incomingCount;
					},
					() => {
						this.incomingCount = null;
					},
				)
				.finally(() => {
					this.incomingRequest = undefined;
				});
			await this.incomingRequest;
		}
		return Response.json({ incomingCount: this.incomingCount }, { headers: { "Cache-Control": "no-store" } });
	}

	private async reloadSyncedData(): Promise<void> {
		try {
			await this.servicesReadyPromise;
			await this.contentStore?.refreshLocalTaskCorpus();
			await this.contentStore?.refreshContentRecords();
		} finally {
			this.broadcastDataUpdated();
		}
	}

	private async handleUuidTask(
		req: Request,
		server: Server<ProjectSocketData>,
		operation: UuidTaskOperation,
	): Promise<Response> {
		try {
			const isStatus = operation === "status";
			if (req.method !== (isStatus ? "GET" : "POST")) {
				return uuidTaskError(405, "method_not_allowed", "Unsupported method for this UUID task operation.");
			}
			if (new URL(req.url).search || (operation !== "create" && operation !== "retry" && req.body)) {
				return uuidTaskError(400, "invalid_request", "Unexpected query parameters or request body.");
			}
			if (operation === "create") return await this.handleCreateTask(req, true);

			// The watcher can retain the last good config after a failed read; permission must not.
			const config = await this.core.filesystem.loadConfig({ useCache: false }).catch(() => null);
			const publicationEnabled = config?.uuidTaskPublication === true;
			const headers = { "Cache-Control": "no-store" };
			const refreshEnabled = publicationEnabled && this.boardSync.isConfigured();
			if (isStatus) {
				const status = await this.uuidPublisher.status();
				return Response.json(
					{
						...status,
						busy: this.gitActionRunning || (status.busy && !this.incomingRequest),
						publicationEnabled,
						refreshEnabled,
						incomingCount: this.incomingCount,
					},
					{ headers },
				);
			}
			if (!publicationEnabled) {
				return uuidTaskError(403, "publication_disabled", "Enable uuid_task_publication in the project configuration.");
			}
			if ((operation === "refresh" || operation === "incoming") && !refreshEnabled) {
				return uuidTaskError(503, "board_refresh_unavailable", "Обновление не настроено при запуске доски.");
			}
			let expectedCandidate: string | undefined;
			if (operation === "retry") {
				const input: unknown = await req.json().catch(() => null);
				if (
					typeof input !== "object" ||
					input === null ||
					Object.keys(input).length !== 1 ||
					!("expectedCandidate" in input) ||
					typeof input.expectedCandidate !== "string" ||
					!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.expectedCandidate)
				) {
					return uuidTaskError(400, "invalid_candidate", "Supply the exact candidate SHA from the publication status.");
				}
				expectedCandidate = input.expectedCandidate;
			}
			server.timeout(req, 0);
			if (operation === "incoming") return await this.checkIncoming();
			if (this.gitActionRunning) {
				return uuidTaskError(409, "uuid_publication_busy", "Другая операция синхронизации уже выполняется.");
			}
			this.gitActionRunning = true;
			try {
				await this.incomingRequest;
				if (operation === "refresh") {
					let result: BoardSyncResult;
					try {
						result = await this.boardSync.run(false);
					} catch {
						this.incomingCount = null;
						return uuidTaskError(
							502,
							"board_refresh_failed",
							"Не удалось обновить данные. Подробности в журнале синхронизации.",
						);
					}
					if (result.outcome === "busy") return uuidTaskError(409, "board_sync_busy", result.message);
					this.incomingCount = result.incomingCount;
					try {
						await this.reloadSyncedData();
					} catch {
						result.message += " Перезагрузите страницу, чтобы увидеть изменения.";
					}
					return Response.json(result, { headers });
				}
				const result = expectedCandidate
					? await this.uuidPublisher.retry(expectedCandidate)
					: operation === "recover"
						? await this.uuidPublisher.recover()
						: await this.uuidPublisher.publish();
				if (result.localApplied && (result.published.length > 0 || result.changedFileCount)) {
					this.incomingCount = null;
					// A cache failure must not turn a confirmed publication into an HTTP failure.
					try {
						await this.reloadSyncedData();
					} catch {
						result.warning ??= "The tasks were published. Reload the board to see them.";
					}
				}
				return Response.json(result, { headers });
			} finally {
				this.gitActionRunning = false;
			}
		} catch (error) {
			if (error instanceof UuidPublicationError) return uuidTaskError(error.status, error.code, error.message);
			return uuidTaskError(
				500,
				"uuid_operation_failed",
				"The UUID task operation failed. Check the queue before retrying.",
			);
		}
	}

	private async handleCreateTask(req: Request, uuid = false): Promise<Response> {
		const invalid = (message: string, details?: { field: string }) =>
			uuid
				? uuidTaskError(400, "invalid_task", message, details)
				: Response.json({ error: message, ...details }, { status: 400 });
		const payload = uuid ? await req.json().catch(() => null) : await req.json();
		if (uuid && (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.hasOwn(payload, "id"))) {
			return invalid("Supply a JSON task object without an id.");
		}
		const normalized = normalizeTaskCreatePayload(payload);
		if (!normalized.ok) {
			return invalid(normalized.error);
		}

		try {
			const createInput = { ...normalized.input };
			if (typeof createInput.milestone === "string") {
				createInput.milestone = await this.resolveMilestoneInput(createInput.milestone);
			}

			if (uuid) {
				const created = await this.core.createUuidTaskFromInput(createInput);
				return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
			}
			const { task: createdTask } = await this.core.createTaskFromInput(createInput);
			return Response.json(withTaskRoles(createdTask), { status: 201 });
		} catch (error) {
			if (error instanceof TaskCompletionConflict) return completionConflict(error);
			if (error instanceof InvalidTaskRoleError) {
				return invalid(error.message, { field: error.field });
			}
			if (error instanceof TaskProjectError) return invalid(error.message, { field: "projectKey" });
			if (uuid && error instanceof UuidTaskWriteError) {
				return uuidTaskError(500, "uuid_write_failed", "Could not save the UUID task in the local queue.");
			}
			if (isCreateLockError(error)) {
				const message = error instanceof Error ? error.message : "Failed to create task";
				return uuid
					? uuidTaskError(409, "create_lock_busy", message)
					: Response.json({ error: message }, { status: 409 });
			}
			const message = formatErrorForWeb(error instanceof Error ? error.message : "Failed to create task");
			return invalid(message);
		}
	}

	/**
	 * Resolve the one task a detail read is about, or the response that explains why it could not be
	 * resolved. Shared so every detail endpoint fails closed on an ambiguous ID the same way.
	 */
	private async resolveDetailTask(taskId: string): Promise<{ task: Task; isDraft: boolean } | Response> {
		if (!isValidTaskId(taskId)) return Response.json({ error: `Invalid task ID: ${taskId}` }, { status: 400 });
		try {
			return (
				(await this.core.resolveTaskOrDraft(taskId)) ??
				Response.json({ error: `Task ${taskId} not found` }, { status: 404 })
			);
		} catch (error) {
			if (!isAmbiguousIdError(error)) throw error;
			const message =
				isAmbiguousTaskIdError(error) && error.candidates.some((candidate) => !isAbsolute(candidate))
					? `Task ID ${taskId} is ambiguous. Repair duplicate task IDs before opening it.`
					: error.message;
			return Response.json({ error: message }, { status: 409 });
		}
	}

	/**
	 * One task as the browser shows it: the record plus what is derived from it, such as the dependency graph, the
	 * record state and the kind of each reference. A read and a save both answer with it, so a saved task keeps
	 * those fields. Without `isDraft`, the Draft status says whether the task is a draft.
	 */
	private async taskDetail(task: Task, isDraft?: boolean) {
		await this.ensureServicesReady();
		const [detail, resolvedReferences] = await Promise.all([
			loadTaskDetail(this.core, task, { includeCrossBranch: true, isDraft }),
			readTaskReferences(this.core.filesystem, task.references ?? []),
		]);
		return { ...detail, recordState: this.core.taskRecordState(task), resolvedReferences };
	}

	private async handleGetTask(taskId: string): Promise<Response> {
		const resolved = await this.resolveDetailTask(taskId);
		if (resolved instanceof Response) return resolved;
		return Response.json(withTaskRoles(await this.taskDetail(resolved.task, resolved.isDraft)));
	}

	private async handleUpdateTask(req: Request, taskId: string): Promise<Response> {
		const updates = await req.json();
		const normalized = normalizeTaskUpdatePayload(updates);
		if (!normalized.ok) {
			return Response.json({ error: normalized.error }, { status: 400 });
		}
		const updateInput = { ...normalized.input };
		if (typeof updateInput.milestone === "string") {
			updateInput.milestone = await this.resolveMilestoneInput(updateInput.milestone);
		}

		let result: TaskEditResult;
		try {
			await this.core.checkSharedDraft(taskId);
			result = await this.core.editTaskOrDraft(taskId, updateInput, undefined, { includeCrossBranch: false });
		} catch (error) {
			if (error instanceof TaskCompletionConflict) return completionConflict(error);
			if (error instanceof TaskAssignmentConflict) {
				return Response.json({ error: error.prompt, code: "TASK_ASSIGNED", revision: error.revision }, { status: 409 });
			}
			if (error instanceof TaskUpdateNotCommittedError) {
				return Response.json({
					...withTaskRoles(error.task),
					commitWarning: formatErrorForWeb(error.message),
					lockWarning: error.lockWarning,
				});
			}
			if (error instanceof TaskChangedError) {
				return Response.json({ error: error.message, code: "TASK_CHANGED" }, { status: 409 });
			}
			if (error instanceof InvalidTaskRoleError) {
				return Response.json({ error: error.message, field: error.field }, { status: 400 });
			}
			if (error instanceof TaskProjectError) {
				return Response.json({ error: error.message, field: "projectKey" }, { status: 400 });
			}
			const message = formatErrorForWeb(error instanceof Error ? error.message : "Failed to update task");
			// Editing a task into the Draft status demotes it, so the same "already moved" report the
			// demote endpoint makes applies here: refresh, and do not invite a retry.
			const demotionState = readMovedState(error, "demotionState");
			if (demotionState) {
				this.broadcastDataUpdated();
				const demotionFailureCause = readMutationDemotionCause(error);
				return Response.json(
					{ error: message, demotionState, ...(demotionFailureCause ? { demotionFailureCause } : {}) },
					{ status: 500 },
				);
			}
			const conflict = isAmbiguousIdError(error) || isAmbiguousTaskIdError(error) || isTaskLockError(error);
			return Response.json({ error: message }, { status: conflict ? 409 : 400 });
		}
		// Built after the save, so a failed read is never reported as a rejected change. Every saved draft has the
		// Draft status: a draft edit keeps it, promotion replaces it and demotion sets it.
		const { task, ...report } = result;
		if (report.newId) this.broadcastDataUpdated();
		return Response.json({
			...withTaskRoles(await this.taskDetail(task)),
			...(report.newId ? { linkChanges: report } : {}),
		});
	}

	private async handleArchiveTask(taskId: string): Promise<Response> {
		try {
			const archived = (await this.core.checkSharedDraft(taskId))
				? await this.core.archiveDraft(taskId)
				: await this.core.archiveTask(taskId);
			if (!archived) {
				return Response.json({ error: taskNotFoundMessage(taskId) }, { status: 404 });
			}
			this.broadcastDataUpdated();
			return Response.json({ success: true });
		} catch (error) {
			if (error instanceof RecordRefusedError) {
				return Response.json({ error: error.message }, { status: 400 });
			}
			// The task reached the archive and the commit after that failed. Say so, and refresh:
			// a client told only "error" would offer to archive a task that is already archived.
			const archiveState = readMovedState(error, "archiveState");
			if (archiveState) {
				this.broadcastDataUpdated();
				const message = error instanceof Error ? error.message : "Failed to archive task";
				console.error("Error archiving task after it moved:", error);
				return Response.json({ error: message, archiveState }, { status: 500 });
			}
			if (isAmbiguousIdError(error) || isAmbiguousTaskIdError(error) || isTaskLockError(error)) {
				return Response.json({ error: error.message }, { status: 409 });
			}
			throw error;
		}
	}

	private async handleRestoreTask(taskId: string, draftOnly = false): Promise<Response> {
		try {
			const restored =
				draftOnly || (await this.core.checkSharedDraft(taskId))
					? await this.core.restoreDraft(taskId)
					: await this.core.restoreTask(taskId);
			if (!restored) {
				return Response.json({ error: taskNotFoundMessage(taskId) }, { status: 404 });
			}
			this.broadcastDataUpdated();
			return Response.json({ success: true });
		} catch (error) {
			if (error instanceof RecordRefusedError) {
				return Response.json({ error: error.message }, { status: 400 });
			}
			const restoreState = readMovedState(error, "restoreState");
			if (restoreState) {
				this.broadcastDataUpdated();
				const message = error instanceof Error ? error.message : "Failed to restore task";
				console.error("Error restoring task after it moved:", error);
				return Response.json({ error: message, restoreState }, { status: 500 });
			}
			if (
				isAmbiguousIdError(error) ||
				isAmbiguousTaskIdError(error) ||
				isCreateLockError(error) ||
				isTaskLockError(error)
			) {
				return Response.json({ error: error.message }, { status: 409 });
			}
			const message = error instanceof Error ? error.message : "Failed to restore task";
			console.error("Error restoring task:", error);
			return Response.json({ error: message }, { status: 500 });
		}
	}

	private async handleDeleteTask(taskId: string, req: Request, draftOnly = false): Promise<Response> {
		try {
			if (draftOnly || (await this.core.checkSharedDraft(taskId))) {
				const { success, cleanedRecordIds, notCleaned } = await this.core.deleteDraft(taskId);
				if (!success) {
					return Response.json({ error: taskNotFoundMessage(taskId) }, { status: 404 });
				}
				this.broadcastDataUpdated();
				return Response.json({ success: true, cleanedRecordIds, notCleaned });
			}

			const force = new URL(req.url).searchParams.get("force") === "true";
			const { success, cleanedRecordIds, notCleaned } = await this.core.deleteTask(taskId, undefined, { force });
			if (!success) {
				return Response.json({ error: taskNotFoundMessage(taskId) }, { status: 404 });
			}
			this.broadcastDataUpdated();
			return Response.json({ success: true, cleanedRecordIds, notCleaned });
		} catch (error) {
			if (error instanceof RecordRefusedError) {
				return Response.json({ error: error.message }, { status: 400 });
			}
			const deleteState = readMovedState(error, "deleteState");
			if (deleteState) {
				this.broadcastDataUpdated();
				const message = error instanceof Error ? error.message : "Failed to delete task";
				console.error("Error deleting task after it moved:", error);
				return Response.json({ error: message, deleteState }, { status: 500 });
			}
			if (
				isAmbiguousIdError(error) ||
				isAmbiguousTaskIdError(error) ||
				isCreateLockError(error) ||
				isTaskLockError(error)
			) {
				return Response.json({ error: error.message }, { status: 409 });
			}
			const message = error instanceof Error ? error.message : "Failed to delete task";
			console.error("Error deleting task:", error);
			return Response.json({ error: message }, { status: 500 });
		}
	}

	private async handleDemoteTask(taskId: string): Promise<Response> {
		try {
			if (await this.core.checkSharedDraft(taskId)) {
				return Response.json({ error: `Task ${taskId} is already a draft` }, { status: 400 });
			}
			const demotion = await this.core.demoteTask(taskId);
			if (!demotion) {
				return Response.json({ error: taskNotFoundMessage(taskId) }, { status: 404 });
			}

			this.broadcastDataUpdated();
			const { task: _draft, ...report } = demotion;
			return Response.json({ success: true, ...report });
		} catch (error) {
			const message = error instanceof Error ? error.message : "Failed to demote task";
			const conflict = isAmbiguousIdError(error) || isCreateLockError(error) || isTaskLockError(error);
			const knownDemotionState = readMovedState(error, "demotionState");
			const demotionFailureCause = readMutationDemotionCause(error);
			if (knownDemotionState) {
				this.broadcastDataUpdated();
			}
			if (!conflict) {
				console.error("Error demoting task:", error);
			}
			const status = knownDemotionState ? 500 : conflict ? 409 : 500;
			return Response.json(
				{
					error: message,
					...(knownDemotionState ? { demotionState: knownDemotionState } : {}),
					...(demotionFailureCause ? { demotionFailureCause } : {}),
				},
				{ status },
			);
		}
	}

	private async handleGetStatuses(): Promise<Response> {
		const statuses = await getValidStatuses(this.core);
		return Response.json(statuses);
	}

	private async handlePromoteTaskAnswer(req: Request, taskId: string): Promise<Response> {
		try {
			const input = await req.json();
			if (!input || typeof input !== "object" || Array.isArray(input)) {
				return Response.json({ error: "Expected a question number and decision fields." }, { status: 400 });
			}
			const { index, ...edits } = input;
			if (await this.core.checkSharedDraft(taskId)) {
				return Response.json({ error: "Cannot promote a draft answer" }, { status: 400 });
			}
			const decision = await this.core.promoteTaskAnswer(taskId, index, edits);
			return Response.json(decision);
		} catch (error) {
			if (error instanceof SyntaxError)
				return Response.json({ error: "Invalid JSON decision promotion" }, { status: 400 });
			if (
				isAmbiguousIdError(error) ||
				isAmbiguousTaskIdError(error) ||
				isCreateLockError(error) ||
				isTaskLockError(error)
			) {
				return Response.json({ error: error.message }, { status: 409 });
			}
			if (error instanceof RecordRefusedError) return Response.json({ error: error.message }, { status: 400 });
			if (error instanceof ChangeNotCommittedError) return Response.json({ error: error.message }, { status: 500 });
			console.error("Error promoting task answer:", error);
			return Response.json({ error: "Failed to promote task answer" }, { status: 500 });
		}
	}

	private browserConfig(config: BacklogConfig): BacklogConfig {
		if (this.id === undefined) {
			const effective = { ...config };
			for (const field of CRM_FIELDS) effective[field] = config[field] !== false;
			return effective;
		}
		const { participantRoles: _participantRoles, ...projectConfig } = config;
		return projectConfig;
	}

	private async handleGetConfig(): Promise<Response> {
		const filesystem = this.core.filesystem;
		try {
			const config = await filesystem.loadConfig({ useCache: false, validate: isUsableConfig }).catch((error) => {
				// Serve only a published snapshot for this config path during an invalid edit.
				if (isConfigValueError(error) && filesystem.getCachedConfigContent(filesystem.configFilePath) !== null) {
					return filesystem.loadConfig();
				}
				throw error;
			});
			if (!config) {
				return Response.json({ error: "Configuration not found" }, { status: 500 });
			}
			return Response.json(this.browserConfig(config));
		} catch (error) {
			console.error("Error loading config:", error);
			return Response.json({ error: "Failed to load configuration" }, { status: 500 });
		}
	}

	private async handleUpdateConfig(req: Request): Promise<Response> {
		let input: unknown;
		try {
			input = await req.json();
		} catch {
			return Response.json({ error: "Invalid configuration" }, { status: 400 });
		}
		// Serialize read/modify/write requests for this board, including single-role patches.
		const result = this.configWrites.then(() => this.applyConfigUpdate(input));
		this.configWrites = result.then(
			() => undefined,
			() => undefined,
		);
		return await result;
	}

	private async applyConfigUpdate(input: unknown): Promise<Response> {
		try {
			if (!input || typeof input !== "object" || Array.isArray(input)) {
				return Response.json({ error: "Invalid configuration" }, { status: 400 });
			}
			if (this.id !== undefined && "participantRole" in input) {
				return Response.json({ error: "Participant roles are only available on a standalone board" }, { status: 404 });
			}
			if (Object.keys(input).some((key) => Object.hasOwn(CRM_VISIBILITY, key))) {
				return Response.json({ error: "Use camelCase configuration fields" }, { status: 400 });
			}
			if (this.id !== undefined && CRM_FIELDS.some((field) => Object.hasOwn(input, field))) {
				return Response.json({ error: "CRM visibility is only editable on a standalone board" }, { status: 403 });
			}
			const filesystem = this.core.filesystem;
			const { configFilePath, backlogDir } = filesystem;
			const currentConfig = await filesystem.loadConfig({ useCache: false, validate: isUsableConfig });
			if (!currentConfig) return Response.json({ error: "Configuration not found" }, { status: 500 });
			const save = (config: BacklogConfig) => filesystem.saveConfig(config, { configFilePath, backlogDir });
			if ("participantRole" in input) {
				const update: unknown = input.participantRole;
				if (
					Object.keys(input).length !== 1 ||
					!update ||
					typeof update !== "object" ||
					Object.keys(update).length !== 2 ||
					!("login" in update) ||
					!isParticipantLogin(update.login) ||
					!("role" in update) ||
					(update.role !== null && !isParticipantRole(update.role))
				) {
					return Response.json({ error: "Expected a participant login and a supported role or null" }, { status: 400 });
				}
				const key = update.login.toLowerCase();
				if (!(await this.readParticipantLogins()).some((login) => login.toLowerCase() === key)) {
					return Response.json({ error: "Participant not found" }, { status: 400 });
				}
				const participantRoles = { ...currentConfig.participantRoles };
				if (update.role === null) delete participantRoles[key];
				else participantRoles[key] = update.role;
				await save({ ...currentConfig, participantRoles });
				return Response.json({ login: update.login, role: update.role });
			}

			// Browser settings are allowlisted; they cannot change the on-disk UUID publication opt-in.
			const applied = applyBrowserConfigUpdates(currentConfig, input);
			if (!applied.ok) {
				return Response.json({ error: applied.error }, { status: 400 });
			}

			await save(applied.next);
			return Response.json(this.browserConfig(applied.next));
		} catch (error) {
			console.error("Error updating config:", error);
			if (error instanceof Error && "code" in error && ["EACCES", "EPERM", "EROFS"].includes(String(error.code))) {
				return Response.json({ error: "Configuration is read-only" }, { status: 403 });
			}
			return Response.json({ error: "Failed to update configuration" }, { status: 500 });
		}
	}

	// Draft handlers
	private async handleListDrafts(req?: Request): Promise<Response> {
		try {
			const archived = req ? new URL(req.url).searchParams.get("archived") === "true" : false;
			const drafts = archived
				? await this.core.filesystem.listArchivedDrafts()
				: await this.core.filesystem.listDrafts();
			return Response.json(drafts.map(taskRow));
		} catch (error) {
			console.error("Error listing drafts:", error);
			return Response.json([]);
		}
	}

	private async handlePromoteDraft(req: Request, draftId: string): Promise<Response> {
		const text = await req.text();
		let payload: unknown = {};
		try {
			if (text.trim()) payload = JSON.parse(text);
		} catch {
			return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
		}
		const normalized = normalizeTaskUpdatePayload(payload);
		if (!normalized.ok) return Response.json({ error: normalized.error }, { status: 400 });
		try {
			const force = new URL(req.url).searchParams.get("force") === "true" || normalized.input.force === true;
			const promoted = await this.core.promoteDraft(draftId, undefined, {
				force,
				projectKey: normalized.input.projectKey,
			});
			if (!promoted) {
				return Response.json({ error: "Draft not found" }, { status: 404 });
			}
			this.broadcastDataUpdated();
			const { task: _task, ...report } = promoted;
			return Response.json({ success: true, ...report });
		} catch (error) {
			if (error instanceof TaskCompletionConflict) return completionConflict(error);
			if (error instanceof TaskProjectError) {
				return Response.json({ error: error.message, field: "projectKey" }, { status: 400 });
			}
			console.error("Error promoting draft:", error);
			if (isCreateLockError(error) || isAmbiguousIdError(error) || isTaskLockError(error)) {
				return Response.json({ error: error.message }, { status: 409 });
			}
			return Response.json({ error: "Failed to promote draft" }, { status: 500 });
		}
	}

	// Milestone handlers
	private async readOptionalJsonBody(req: Request): Promise<Record<string, unknown>> {
		const text = await req.text();
		if (!text.trim()) {
			return {};
		}

		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			throw new MilestoneOperationError("Request body must be valid JSON.", "VALIDATION_ERROR");
		}

		if (!body || typeof body !== "object" || Array.isArray(body)) {
			throw new MilestoneOperationError("Request body must be a JSON object.", "VALIDATION_ERROR");
		}

		return body as Record<string, unknown>;
	}

	private milestoneMutationErrorResponse(error: unknown, context: string): Response {
		const status =
			error instanceof MilestoneOperationError
				? error.code === "NOT_FOUND"
					? 404
					: error.code === "VALIDATION_ERROR"
						? 400
						: 500
				: 500;
		const message = error instanceof Error ? error.message : context;
		if (status === 500) {
			console.error(context, error);
		}
		return Response.json(
			{ error: message, code: error instanceof MilestoneOperationError ? error.code : "INTERNAL_ERROR" },
			{ status },
		);
	}

	private async handleListMilestones(): Promise<Response> {
		try {
			const milestones = await this.core.filesystem.listMilestones();
			return Response.json(milestones);
		} catch (error) {
			console.error("Error listing milestones:", error);
			return Response.json([]);
		}
	}

	private async handleListArchivedMilestones(): Promise<Response> {
		try {
			const milestones = await this.core.filesystem.listArchivedMilestones();
			return Response.json(milestones);
		} catch (error) {
			console.error("Error listing archived milestones:", error);
			return Response.json([]);
		}
	}

	private async handleGetMilestone(milestoneId: string): Promise<Response> {
		try {
			const milestone = await this.core.filesystem.loadMilestone(milestoneId);
			if (!milestone) {
				return Response.json({ error: "Milestone not found" }, { status: 404 });
			}
			return Response.json(milestone);
		} catch (error) {
			console.error("Error loading milestone:", error);
			return Response.json({ error: "Milestone not found" }, { status: 404 });
		}
	}

	private async handleCreateMilestone(req: Request): Promise<Response> {
		try {
			const body = (await req.json()) as { title?: string; description?: string; dueDate?: unknown };
			const title = body.title?.trim();

			if (!title) {
				return Response.json({ error: "Milestone title is required" }, { status: 400 });
			}
			const dueDate = parseDueDatePayload(body.dueDate, false);
			if (!dueDate.ok) return Response.json({ error: dueDate.error }, { status: 400 });

			const result = await new MilestoneHandlers(this.core).addMilestone({
				name: title,
				description: body.description,
				dueDate: dueDate.value ?? undefined,
			});
			this.broadcastDataUpdated("milestones");
			return Response.json(result.milestone, { status: 201 });
		} catch (error) {
			if (error instanceof MilestoneOperationError && error.code === "VALIDATION_ERROR") {
				const message =
					error.reason === "alias-conflict" ? "A milestone with this title or ID already exists" : error.message;
				return Response.json({ error: message }, { status: 400 });
			}
			console.error("Error creating milestone:", error);
			return Response.json({ error: "Failed to create milestone" }, { status: 500 });
		}
	}

	private async handleUpdateMilestone(req: Request, milestoneId: string): Promise<Response> {
		try {
			const body = await this.readOptionalJsonBody(req);
			const title = typeof body.title === "string" ? body.title.trim() : "";
			const updateTasks = typeof body.updateTasks === "boolean" ? body.updateTasks : true;
			const dueDate = parseDueDatePayload(body.dueDate, true);
			if (!dueDate.ok) return Response.json({ error: dueDate.error }, { status: 400 });

			if (!title) {
				return Response.json({ error: "Milestone title is required" }, { status: 400 });
			}

			const result = await new MilestoneHandlers(this.core).renameMilestone({
				from: milestoneId,
				to: title,
				updateTasks,
				dueDate: "dueDate" in body ? (dueDate.value ?? null) : undefined,
			});
			this.broadcastDataUpdated("milestones");
			return Response.json({
				success: true,
				milestone: result.milestone,
				updatedTaskIds: result.updatedTaskIds,
				message: result.message,
			});
		} catch (error) {
			return this.milestoneMutationErrorResponse(error, "Error updating milestone");
		}
	}

	private async handleRemoveMilestone(req: Request, milestoneId: string): Promise<Response> {
		try {
			const body = await this.readOptionalJsonBody(req);
			const rawTaskHandling = body.taskHandling;
			const taskHandling =
				rawTaskHandling === undefined
					? "clear"
					: rawTaskHandling === "clear" || rawTaskHandling === "keep" || rawTaskHandling === "reassign"
						? rawTaskHandling
						: null;
			const reassignTo = typeof body.reassignTo === "string" ? body.reassignTo : undefined;

			if (!taskHandling) {
				return Response.json({ error: "taskHandling must be clear, keep, or reassign" }, { status: 400 });
			}

			const result = await new MilestoneHandlers(this.core).removeMilestone({
				name: milestoneId,
				taskHandling,
				reassignTo,
			});
			this.broadcastDataUpdated("milestones");
			return Response.json({
				success: true,
				milestone: result.milestone,
				updatedTaskIds: result.updatedTaskIds,
				message: result.message,
			});
		} catch (error) {
			return this.milestoneMutationErrorResponse(error, "Error removing milestone");
		}
	}

	private async handleArchiveMilestone(milestoneId: string): Promise<Response> {
		try {
			const result = await new MilestoneHandlers(this.core).archiveMilestone({ name: milestoneId });
			this.broadcastDataUpdated("milestones");
			return Response.json({ success: true, milestone: result.milestone, message: result.message });
		} catch (error) {
			return this.milestoneMutationErrorResponse(error, "Error archiving milestone");
		}
	}

	private async handleRestoreMilestone(milestoneId: string): Promise<Response> {
		try {
			const result = await new MilestoneHandlers(this.core).restoreMilestone({ name: milestoneId });
			this.broadcastDataUpdated("milestones");
			return Response.json({ success: true, milestone: result.milestone, message: result.message });
		} catch (error) {
			return this.milestoneMutationErrorResponse(error, "Error restoring milestone");
		}
	}

	private async handleDeleteMilestone(milestoneId: string): Promise<Response> {
		try {
			const { milestone, message, cleanedRecordIds, notCleaned } = await new MilestoneHandlers(
				this.core,
			).deleteMilestone({
				name: milestoneId,
			});
			this.broadcastDataUpdated("milestones");
			return Response.json({ success: true, milestone, message, cleanedRecordIds, notCleaned });
		} catch (error) {
			// The milestone is gone even though a later step failed, so clients must reload.
			if (readMovedState(error, "deleteState")) this.broadcastDataUpdated("milestones");
			return this.milestoneMutationErrorResponse(error, "Error deleting milestone");
		}
	}

	private async handleReorderTask(req: Request): Promise<Response> {
		try {
			const body = await req.json();
			const taskId = typeof body.taskId === "string" ? body.taskId : "";
			const targetStatus = typeof body.targetStatus === "string" ? body.targetStatus : "";
			const orderedTaskIds = Array.isArray(body.orderedTaskIds) ? body.orderedTaskIds : [];
			const targetMilestone =
				typeof body.targetMilestone === "string"
					? body.targetMilestone
					: body.targetMilestone === null
						? null
						: undefined;

			if (!taskId || !targetStatus || orderedTaskIds.length === 0) {
				return Response.json(
					{ error: "Missing required fields: taskId, targetStatus, and orderedTaskIds" },
					{ status: 400 },
				);
			}

			const { updatedTask, changedTasks, failures, commitWarning, lockWarning } = await this.core.reorderTask({
				taskId,
				targetStatus,
				force: body.force === true,
				orderedTaskIds,
				targetMilestone,
				commitMessage: `Reorder tasks in ${targetStatus}`,
			});

			return Response.json({
				success: failures.length === 0 && !lockWarning,
				task: taskRow(updatedTask),
				changedTasks: changedTasks.map(taskRow),
				...(failures.length > 0 && { failures }),
				...(commitWarning && { commitWarning: formatErrorForWeb(commitWarning) }),
				...(lockWarning && { lockWarning }),
			});
		} catch (error) {
			if (error instanceof TaskCompletionConflict) return completionConflict(error);
			const message = error instanceof Error ? error.message : "Failed to reorder task";
			if (isAmbiguousTaskIdError(error) || isTaskLockError(error)) {
				return Response.json({ error: message }, { status: 409 });
			}
			// Cross-branch and validation errors are client errors (400), not server errors (500)
			const isCrossBranchError = message.includes("exists in branch");
			const isValidationError = message.includes("not found") || message.includes("Missing required");
			const status = isCrossBranchError || isValidationError ? 400 : 500;
			if (status === 500) {
				console.error("Error reordering task:", error);
			}
			return Response.json({ error: message }, { status });
		}
	}

	private async handleMoveTasks(req: Request): Promise<Response> {
		try {
			const body = await req.json();
			const taskIds = Array.isArray(body.taskIds) ? body.taskIds.filter((id: unknown) => typeof id === "string") : [];
			const targetStatus = typeof body.targetStatus === "string" ? body.targetStatus : "";
			// Same shape as the reorder endpoint: a string names a lane, null is the no-milestone lane,
			// and an absent field leaves each task's milestone alone.
			const targetMilestone =
				typeof body.targetMilestone === "string"
					? body.targetMilestone
					: body.targetMilestone === null
						? null
						: undefined;

			if (taskIds.length === 0 || !targetStatus) {
				return Response.json({ error: "Missing required fields: taskIds and targetStatus" }, { status: 400 });
			}

			const { movedTasks, changedTasks, failures, commitWarning, lockWarning } = await this.core.moveTasksToStatus({
				taskIds,
				targetStatus,
				confirmWholeBatch: true,
				force: body.force === true,
				targetMilestone,
				commitMessage: `Move ${taskIds.length} tasks to ${targetStatus}`,
			});

			return Response.json({
				success: failures.length === 0 && !lockWarning,
				tasks: movedTasks.map(taskRow),
				changedTasks: changedTasks.map(taskRow),
				failures,
				...(commitWarning && { commitWarning: formatErrorForWeb(commitWarning) }),
				...(lockWarning && { lockWarning }),
			});
		} catch (error) {
			if (error instanceof TaskCompletionConflict) return completionConflict(error);
			const message = error instanceof Error ? error.message : "Failed to move tasks";
			if (isTaskLockError(error)) return Response.json({ error: message }, { status: 409 });
			const isValidationError = message.includes("required");
			if (!isValidationError) {
				console.error("Error moving tasks:", error);
			}
			return Response.json({ error: message }, { status: isValidationError ? 400 : 500 });
		}
	}

	private async handleGetDuplicateTasks(): Promise<Response> {
		try {
			await this.ensureServicesReady();
			const plan = await this.core.previewProjectDuplicateIdRepair();
			return Response.json({ ...plan, groups: duplicateGroupRows(plan.groups) });
		} catch (error) {
			return Response.json({ error: String(error) }, { status: 500 });
		}
	}

	private async handleRepairDuplicateTasks(req: Request): Promise<Response> {
		try {
			const body = (await req.json()) as { fingerprint?: unknown };
			const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint.trim() : "";
			if (!fingerprint) {
				return Response.json({ error: "A repair preview fingerprint is required." }, { status: 400 });
			}
			const result = await this.core.repairProjectDuplicateIds(fingerprint);
			if ((result.remainingContentGroups?.length ?? 0) === 0 && result.changes.some((change) => Boolean(change.kind))) {
				this.broadcastDataUpdated();
			}
			return Response.json({ ...result, remainingGroups: duplicateGroupRows(result.remainingGroups) });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const status = message.includes("changed after the preview") ? 409 : 400;
			return Response.json({ error: message }, { status });
		}
	}

	private async handleCleanupPreview(req: Request): Promise<Response> {
		try {
			const url = new URL(req.url);
			const ageParam = url.searchParams.get("age");

			if (!ageParam) {
				return Response.json({ error: "Missing age parameter" }, { status: 400 });
			}

			const age = Number.parseInt(ageParam, 10);
			if (Number.isNaN(age) || age < 0) {
				return Response.json({ error: "Invalid age parameter" }, { status: 400 });
			}

			const tasksToCleanup = await this.core.getTerminalStatusTasksByAge(age);

			// Return preview of tasks to be cleaned up
			const preview = tasksToCleanup.map((task) => ({
				id: task.id,
				title: task.title,
				updatedDate: task.updatedDate,
				createdDate: task.createdDate,
			}));

			return Response.json({
				count: preview.length,
				tasks: preview,
			});
		} catch (error) {
			console.error("Error getting cleanup preview:", error);
			return Response.json({ error: "Failed to get cleanup preview" }, { status: 500 });
		}
	}

	private async handleCleanupExecute(req: Request): Promise<Response> {
		try {
			// The browser posts the IDs its preview showed, as `backlog cleanup` passes the IDs it listed,
			// so a task that became eligible after the preview is not archived.
			const body = (await req.json().catch(() => null)) as { taskIds?: unknown } | null;
			const taskIds = body?.taskIds;
			if (
				!Array.isArray(taskIds) ||
				taskIds.length === 0 ||
				!taskIds.every((id): id is string => typeof id === "string" && id.trim() !== "")
			) {
				return Response.json({ error: "taskIds must be a non-empty list of task IDs" }, { status: 400 });
			}
			const totalCount = taskIds.length;

			const result = await this.core.archiveTerminalStatusTasks(taskIds);
			const lines = formatCleanupResult(result, totalCount);
			for (const line of lines.failed) console.error(line);

			// Notify listeners to refresh
			this.broadcastDataUpdated();

			return Response.json({
				success: true,
				movedCount: result.archivedTaskIds.length,
				totalCount,
				failedTasks: result.failures.length > 0 ? result.failures.map((failure) => failure.taskId) : undefined,
				message: [...lines.skipped, ...lines.failed, lines.summary].join("\n"),
			});
		} catch (error) {
			console.error("Error executing cleanup:", error);
			return Response.json({ error: "Failed to execute cleanup" }, { status: 500 });
		}
	}

	private async handleGetStageDurations(): Promise<Response> {
		try {
			const [index, configuredStatuses] = await Promise.all([
				this.core.loadWorkingCopyTaskIndex(undefined, { includeFilenameClaims: true, strictRead: true }),
				getValidStatuses(this.core),
			]);
			const contestedIds = index.getContestedIds();
			const now = Date.now();
			const statuses = new Map(configuredStatuses.map((status) => [status.toLowerCase(), status]));
			const tasks = index
				.getTasks(true)
				.filter(
					(task) =>
						!contestedIds.has(canonicalTaskId(task.id)) &&
						(task.source !== "archived" || this.core.filesystem.isTaskInCompletedDir(task)),
				)
				.map(({ id, title, assignee, taskDeveloper, taskAnalyst, taskTester, ...task }) => {
					const metrics = calculateStageDurations(task, now);
					for (const stage of task.statusHistory ?? []) {
						const key = stage.status.toLowerCase();
						if (!statuses.has(key)) statuses.set(key, stage.status);
					}
					return { id, title, assignee, taskDeveloper, taskAnalyst, taskTester, metrics };
				});
			return Response.json({ statuses: [...statuses.values()], tasks } satisfies StageDurationSnapshot);
		} catch (error) {
			console.error("Error getting stage durations:", error);
			return Response.json({ error: "Failed to get stage durations" }, { status: 500 });
		}
	}

	private async handleGetStatistics(req?: Request): Promise<Response> {
		try {
			const rawDays = req ? new URL(req.url).searchParams.get("days") : null;
			const windowDays = parseStatisticsWindowParam(rawDays);
			if (windowDays === "invalid") {
				return Response.json(
					{ error: 'Invalid days parameter. Provide a positive integer (1-3650) or "all".' },
					{ status: 400 },
				);
			}

			const servicesWereReady = this.servicesInitialized;
			const store = await this.getContentStoreInstance();
			const currentConfig = await this.core.filesystem.loadConfig();
			await store.ensureConfigWatcher();
			if (servicesWereReady) await this.core.refreshTasksForTaskRead();
			const statistics = await loadSingleProjectStatistics(this.core, {
				projectId: this.id,
				windowDays,
				corpus: store.getTaskCorpusSnapshot(),
				currentConfig,
			});

			return Response.json(statisticsWithTaskRows(statistics));
		} catch (error) {
			console.error("Error getting statistics:", error);
			return Response.json({ error: "Failed to get statistics" }, { status: 500 });
		}
	}

	private async handleGetStatus(): Promise<Response> {
		try {
			const config = await this.core.filesystem.loadConfig();
			const backlogResolution = this.core.filesystem.resolveBacklogDirectoryInfo();
			return Response.json({
				initialized: !!config,
				defaultProjectName: defaultProjectName(this.core.filesystem.rootDir, config),
				projectPath: this.core.filesystem.rootDir,
				backlogDirectory: backlogResolution.backlogDir,
				backlogDirectorySource: backlogResolution.source,
				configLocation: backlogResolution.configSource,
				rootConfigPath: backlogResolution.rootConfigPath,
			});
		} catch (error) {
			console.error("Error getting status:", error);
			return Response.json({
				initialized: false,
				defaultProjectName: defaultProjectName(this.core.filesystem.rootDir),
				projectPath: this.core.filesystem.rootDir,
				backlogDirectory: null,
				backlogDirectorySource: null,
				configLocation: null,
				rootConfigPath: null,
			});
		}
	}

	private async handleInit(req: Request): Promise<Response> {
		try {
			const body = await req.json();
			const projectName = typeof body.projectName === "string" ? body.projectName.trim() : "";
			const backlogDirectory = typeof body.backlogDirectory === "string" ? body.backlogDirectory.trim() : undefined;
			const backlogDirectorySource =
				body.backlogDirectorySource === "backlog" ||
				body.backlogDirectorySource === ".backlog" ||
				body.backlogDirectorySource === "custom"
					? body.backlogDirectorySource
					: undefined;
			const configLocation =
				body.configLocation === "folder" || body.configLocation === "root" ? body.configLocation : undefined;
			const filesystemOnly = parseOptionalBoolean(body.filesystemOnly) ?? false;
			const advancedConfig = { ...(body.advancedConfig || {}) };
			// The browser cannot choose a command for this server to run, as in Settings: Open in editor runs
			// defaultEditor, so it is set with `backlog config` only.
			delete advancedConfig.defaultEditor;

			// Input validation (browser layer responsibility)
			if (!projectName) {
				return Response.json({ error: "Project name is required" }, { status: 400 });
			}
			const taskPrefixError = getTaskPrefixError(
				typeof advancedConfig.taskPrefix === "string" ? advancedConfig.taskPrefix : "",
			);
			if (taskPrefixError) {
				return Response.json({ error: taskPrefixError }, { status: 400 });
			}

			// Check if already initialized (for browser, we don't allow re-init)
			const existingConfig = await this.core.filesystem.loadConfig();
			if (existingConfig) {
				return Response.json({ error: "Project is already initialized" }, { status: 400 });
			}

			// Call shared core init function
			const result = await initializeProject(this.core, {
				projectName,
				backlogDirectory,
				backlogDirectorySource,
				configLocation,
				filesystemOnly,
				advancedConfig,
				existingConfig: null,
			});

			// Ensure config watcher is set up now that config file exists
			if (this.contentStore) {
				await this.contentStore.ensureConfigWatcher();
			}

			return Response.json({
				success: result.success,
				projectName: result.projectName,
				agentFilesSummary: result.agentFilesSummary,
			});
		} catch (error) {
			console.error("Error initializing project:", error);
			const message = error instanceof Error ? error.message : "Failed to initialize project";
			return Response.json({ error: message }, { status: 500 });
		}
	}
}
