import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ContentStore } from "../core/content-store.ts";
import { UuidPublicationError, UuidTaskPublisher } from "../core/uuid-task-publication.ts";
import { FileSystem } from "../file-system/operations.ts";
import {
	addConfiguredSubprojects,
	readWorkspaceProjects,
	removeConfiguredSubproject,
} from "../file-system/workspace.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import { BoardSyncWorker } from "../server/board-sync.ts";
import { BacklogServer, resolveBrowserHost } from "../server/index.ts";
import type { BacklogConfig } from "../types/index.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const config: BacklogConfig = {
	projectName: "UUID queue test",
	statuses: ["To Do", "In Progress", "Done"],
	labels: [],
	dateFormat: "yyyy-mm-dd",
	remoteOperations: false,
	checkActiveBranches: false,
	filesystemOnly: true,
	autoCommit: false,
};

describe("UUID task routes", () => {
	let root: string;
	let filesystem: FileSystem;
	let server: BacklogServer;
	let origin: string;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("server-uuid-tasks");
		filesystem = new FileSystem(root);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig(config);
		server = new BacklogServer(root);
		await start();
	});

	afterEach(async () => {
		await server.stop();
		await safeCleanup(root);
	});

	async function start(host?: string): Promise<void> {
		await server.start(0, false, host ? await resolveBrowserHost(host) : undefined);
		origin = `http://${host === "::1" ? "[::1]" : "127.0.0.1"}:${server.getPort()}`;
	}

	function request(path: string, options?: RequestInit): Promise<Response> {
		return fetch(`${origin}/api/uuid-tasks${path}`, options);
	}

	function postOptions(data?: unknown, headers: Record<string, string> = {}): RequestInit {
		return {
			method: "POST",
			headers: { Origin: origin, "Content-Type": "application/json", ...headers },
			...(data !== undefined ? { body: JSON.stringify(data) } : {}),
		};
	}

	function post(path: string, data?: unknown, headers?: Record<string, string>): Promise<Response> {
		return request(path, postOptions(data, headers));
	}

	it("only accepts explicit project opt-in, independent of remote operations and ordinary settings", async () => {
		const legacy = 'project_name: "Legacy config"\nremote_operations: false\n';
		await Bun.write(filesystem.configFilePath, legacy);
		const status = await request("/status");
		expect(status.headers.get("cache-control")).toBe("no-store");
		expect(await status.json()).toMatchObject({ pendingCount: 0, publicationEnabled: false });
		expect(await (await post("/publish")).json()).toMatchObject({ code: "publication_disabled" });

		async function saveSettings(uuidTaskPublication: boolean) {
			const settings = await fetch(`${origin}/api/config`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectName: "Renamed",
					uuidTaskPublication,
					uuid_task_publication: uuidTaskPublication,
				}),
			});
			expect(settings.status).toBe(200);
			return settings.json();
		}

		expect(await saveSettings(true)).toMatchObject({ projectName: "Renamed", uuidTaskPublication: false });
		expect((await post("/publish")).status).toBe(403);

		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		expect(await saveSettings(false)).toMatchObject({ remoteOperations: false, uuidTaskPublication: true });
		const saved = await Bun.file(filesystem.configFilePath).text();
		expect(saved).toContain("uuid_task_publication: true");
		expect(await (await request("/status")).json()).toMatchObject({ publicationEnabled: true });

		for (const configured of [
			'uuid_task_publication: "true"',
			"uuid_task_publication: !!bool true",
			"metadata:\n  uuid_task_publication: true",
			"metadata: &trueValue true\nuuid_task_publication: *trueValue",
			"uuid_task_publication: false\nuuid_task_publication: true",
			"uuid_task_publication: [unclosed",
		]) {
			await Bun.write(filesystem.configFilePath, `${legacy}${configured}\n`);
			expect(await (await post("/publish")).json()).toMatchObject({ code: "publication_disabled" });
		}
		await Bun.write(filesystem.configFilePath, `${legacy}uuid_task_publication: true # Explicit opt-in\n`);
		expect(await (await request("/status")).json()).toMatchObject({ publicationEnabled: true });
	});

	it("requires trusted authorities and an exact Origin on every write", async () => {
		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		for (const path of ["", "/publish", "/recover", "/retry", "/refresh", "/incoming"]) {
			const withoutOrigin = await request(path, { method: "POST" });
			expect(withoutOrigin.status).toBe(403);
			expect(await withoutOrigin.json()).toMatchObject({ code: "same_origin_required" });
			for (const badOrigin of ["null", "https://example.invalid", `${origin}.example.invalid`]) {
				const mismatch = await post(path, undefined, { Origin: badOrigin });
				expect(mismatch.status).toBe(403);
				expect(await mismatch.json()).toMatchObject({ code: "same_origin_required" });
			}
		}
		for (const host of [`untrusted.invalid:${server.getPort()}`, "127.0.0.1:1"]) {
			const badHost = await post("/publish", undefined, { Host: host, Origin: `http://${host}` });
			expect(badHost.status).toBe(403);
			expect(await badHost.json()).toMatchObject({ code: "loopback_required" });
		}
		const localAlias = `localhost:${server.getPort()}`;
		expect(
			(await post("", { title: "Local alias" }, { Host: localAlias, Origin: `http://${localAlias}` })).status,
		).toBe(201);
	});

	it("denies UUID access on a non-loopback listener even when reached locally", async () => {
		await server.stop();
		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		server = new BacklogServer(root);
		await start("0.0.0.0");
		for (const response of [
			await request("/status"),
			await post("", { title: "Not queued" }),
			await post("/publish"),
			await post("/refresh"),
		]) {
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ code: "loopback_required" });
		}
	});

	it("allows same-origin writes on an IPv6 loopback listener", async () => {
		await server.stop();
		server = new BacklogServer(root);
		await start("::1");
		expect((await post("", { title: "Queued on IPv6" })).status).toBe(201);
		expect(await (await request("/status")).json()).toMatchObject({ pendingCount: 1 });
	});

	it("writes a separate UUID card with the ordinary form fields and leaves numeric creation unchanged", async () => {
		for (const invalid of [
			{ title: " " },
			{ title: "Given id", id: "TASK-1" },
			{ title: "Bad role", taskTester: [] },
		]) {
			const failure = await post("", invalid);
			expect(failure.status).toBe(400);
			expect(await failure.json()).toMatchObject({ code: "invalid_task", message: expect.any(String) });
		}
		expect(await (await request("/status")).json()).toMatchObject({ pendingCount: 0 });

		const created = await post("", {
			title: "Queued task",
			status: "In Progress",
			assignee: ["@owner"],
			taskAuthor: " @author ",
			taskAnalyst: "@analyst",
			taskDeveloper: "@developer",
			taskTester: "@tester",
			acceptanceCriteriaItems: [{ text: "Save the same criterion", checked: false }],
		});
		expect(created.status).toBe(201);
		expect(created.headers.get("cache-control")).toBe("no-store");
		const { id, path } = await created.json();
		expect(id).toMatch(/^TASK-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(path).toBe(`backlog/task-uuid/${id}.md`);
		const { frontmatter, content } = parseMarkdown(await Bun.file(join(root, path)).text());
		expect(frontmatter).toMatchObject({
			id,
			status: "In Progress",
			assignee: ["@owner"],
			task_author: "@author",
			task_analyst: "@analyst",
			task_developer: "@developer",
			task_tester: "@tester",
		});
		expect(content).toContain("Save the same criterion");
		expect(await (await request("/status")).json()).toMatchObject({ pendingCount: 1 });
		expect(await (await fetch(`${origin}/api/tasks`)).json()).toEqual([]);
		expect(await (await fetch(`${origin}/api/search?type=task&query=Queued`)).json()).toEqual([]);
		const ordinary = await fetch(`${origin}/api/tasks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Numbered task" }),
		});
		expect(ordinary.status).toBe(201);
		expect(await ordinary.json()).toMatchObject({ id: "TASK-1" });
	});

	async function startWorkspace() {
		await server.stop();
		const ids = ["app", "lib"];
		await Promise.all(
			ids.map(async (id) => {
				const path = join(root, id);
				await mkdir(path);
				const fs = new FileSystem(path);
				await fs.ensureBacklogStructure();
				await fs.saveConfig({ ...config, projectName: id, uuidTaskPublication: id === "app" });
			}),
		);
		await addConfiguredSubprojects(root, ids);
		server = new BacklogServer({ root, file: filesystem.configFilePath, projects: await readWorkspaceProjects(root) });
		await start();
	}

	it("routes workspace requests to the selected project's queue", async () => {
		await startWorkspace();
		const queued = await fetch(`${origin}/projects/app/api/uuid-tasks`, postOptions({ title: "App task" }));
		expect(queued.status).toBe(201);
		const { path } = await queued.json();
		expect(await Bun.file(join(root, "app", path)).exists()).toBe(true);
		expect(await (await fetch(`${origin}/projects/app/api/uuid-tasks/status`)).json()).toMatchObject({
			pendingCount: 1,
			publicationEnabled: true,
		});
		expect(await (await fetch(`${origin}/projects/lib/api/uuid-tasks/status`)).json()).toMatchObject({
			pendingCount: 0,
			publicationEnabled: false,
		});
	});

	it("rejects a stale UUID write when another directory takes the same workspace project ID", async () => {
		await startWorkspace();
		const replacement = new FileSystem(join(root, "replacement", "app"));
		await replacement.ensureBacklogStructure();
		await replacement.saveConfig({ ...config, projectName: "Replacement", uuidTaskPublication: true });
		await removeConfiguredSubproject(root, "app");
		await addConfiguredSubprojects(root, ["replacement/app"]);
		const app = (await readWorkspaceProjects(root)).find(({ id }) => id === "app");
		expect(app?.path).toBe(replacement.rootDir);

		const response = await fetch(`${origin}/projects/app/api/uuid-tasks`, postOptions({ title: "Stale request" }));
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "Workspace project changed. Reload the workspace." });
		for (const path of [join(root, "app"), replacement.rootDir]) {
			expect(await new UuidTaskPublisher(path).status()).toMatchObject({ pendingCount: 0 });
		}
	});

	it("reports queue I/O failure instead of implying a successful create or an empty queue", async () => {
		await Bun.write(join(root, "backlog", "task-uuid"), "not a directory");
		const create = await post("", { title: "Cannot write" });
		expect(create.status).toBe(500);
		expect(await create.json()).toEqual({
			code: "uuid_write_failed",
			message: "Could not save the UUID task in the local queue.",
		});
		const status = await request("/status");
		expect(status.ok).toBe(false);
		expect(await status.json()).not.toHaveProperty("pendingCount");
	});

	it("validates inputs and keeps typed publisher results and safe errors on the wire", async () => {
		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		const candidate = "a".repeat(40);
		const result = {
			published: [
				{ uuid: "TASK-00000000-0000-4000-8000-000000000001", id: "TASK-1", projectKey: "sample" },
				{ uuid: "TASK-00000000-0000-4000-8000-000000000002", id: "TASK-2" },
			],
			changedFileCount: 1,
			pendingCount: 0,
			localApplied: false,
			recovery: "local_apply_required",
			retryCandidate: null,
			recoveredFiles: [],
			warning: "Push confirmed, local apply pending.",
		} satisfies Awaited<ReturnType<UuidTaskPublisher["publish"]>>;
		const publish = spyOn(UuidTaskPublisher.prototype, "publish").mockResolvedValue(result);
		const recover = spyOn(UuidTaskPublisher.prototype, "recover").mockRejectedValue(
			new UuidPublicationError("uuid_push_unknown", 502, "Push outcome is unknown."),
		);
		const retry = spyOn(UuidTaskPublisher.prototype, "retry").mockRejectedValue(
			new UuidPublicationError("uuid_stale_candidate", 409, "The saved candidate changed."),
		);
		try {
			expect((await post("/publish", { remote: "not accepted" })).status).toBe(400);
			expect((await post("/recover?anything=true")).status).toBe(400);
			expect((await post("/retry", { expectedCandidate: "main" })).status).toBe(400);
			expect((await post("/retry", { expectedCandidate: candidate, remote: "not accepted" })).status).toBe(400);
			expect(publish).not.toHaveBeenCalled();
			expect(recover).not.toHaveBeenCalled();
			expect(retry).not.toHaveBeenCalled();
			expect(await (await post("/publish")).json()).toEqual(result);
			const uncertain = await post("/recover");
			expect(uncertain.status).toBe(502);
			expect(await uncertain.json()).toEqual({ code: "uuid_push_unknown", message: "Push outcome is unknown." });
			recover.mockResolvedValueOnce(result);
			expect(await (await post("/recover")).json()).toEqual(result);
			expect((await post("/retry", { expectedCandidate: candidate })).status).toBe(409);
			retry.mockResolvedValueOnce(result);
			expect(await (await post("/retry", { expectedCandidate: candidate })).json()).toEqual(result);
			expect(retry).toHaveBeenCalledWith(candidate);
		} finally {
			publish.mockRestore();
			recover.mockRestore();
			retry.mockRestore();
		}
	});

	it("refreshes the loaded project corpus on local application without changing the result", async () => {
		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		expect(await (await fetch(`${origin}/api/tasks`)).json()).toEqual([]);
		const result = {
			// An ordinary edited file, without any UUID card, still requires a reload.
			published: [],
			changedFileCount: 1,
			pendingCount: 0,
			localApplied: true,
			recovery: "none",
			retryCandidate: null,
			recoveredFiles: [],
		} satisfies Awaited<ReturnType<UuidTaskPublisher["recover"]>>;
		const recover = spyOn(UuidTaskPublisher.prototype, "recover").mockResolvedValue(result);
		const refresh = spyOn(ContentStore.prototype, "refreshLocalTaskCorpus");
		try {
			expect(await (await post("/recover")).json()).toEqual(result);
			expect(refresh).toHaveBeenCalledTimes(1);
			refresh.mockRejectedValue(new Error("Refresh failed"));
			const response = await post("/recover");
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ ...result, warning: expect.any(String) });
		} finally {
			recover.mockRestore();
			refresh.mockRestore();
		}
	});

	it("reads the current project participant directory without changing stored assignments", async () => {
		const url = `${origin}/api/participants`;
		const path = join(filesystem.backlogDir, "participants.json");
		expect(await (await fetch(url)).json()).toEqual([]);
		await Bun.write(path, '["@sample-owner", "@Sample-Owner", "@sample-analyst"]');
		const response = await fetch(url);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual(["@sample-owner", "@sample-analyst"]);
		await Bun.write(path, '["@sample-developer"]');
		expect(await (await fetch(url)).json()).toEqual(["@sample-developer"]);
		await Bun.write(path, '["@sample-developer", false]');
		expect(await (await fetch(url)).json()).toEqual([]);
	});

	it("rejects unsafe refresh requests and serializes explicit operations behind the incoming check", async () => {
		const configured = spyOn(BoardSyncWorker.prototype, "isConfigured").mockReturnValue(true);
		const checking = Promise.withResolvers<Awaited<ReturnType<BoardSyncWorker["run"]>>>();
		const refreshing = Promise.withResolvers<Awaited<ReturnType<BoardSyncWorker["run"]>>>();
		const startedCheck = Promise.withResolvers<void>();
		const startedRefresh = Promise.withResolvers<void>();
		const refreshCorpus = spyOn(ContentStore.prototype, "refreshLocalTaskCorpus");
		const publicationStatus = spyOn(UuidTaskPublisher.prototype, "status").mockResolvedValue({
			pendingCount: 0,
			busy: true,
			recovery: "none",
			retryCandidate: null,
			recoveredFiles: [],
		});
		const run = spyOn(BoardSyncWorker.prototype, "run").mockImplementation((fetchOnly) => {
			if (fetchOnly) {
				startedCheck.resolve();
				return checking.promise;
			}
			startedRefresh.resolve();
			return refreshing.promise;
		});
		try {
			expect((await post("/refresh")).status).toBe(403);
			await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
			expect((await post("/refresh", { command: "git" })).status).toBe(400);
			expect(run).not.toHaveBeenCalled();
			expect(await (await fetch(`${origin}/api/tasks`)).json()).toEqual([]);
			expect(await (await request("/status")).json()).toMatchObject({ busy: true });
			const incoming = post("/incoming");
			await startedCheck.promise;
			expect(await (await request("/status")).json()).toMatchObject({ busy: false });
			const refresh = post("/refresh");
			checking.resolve({ outcome: "fetched_only", message: "Fetched", incomingCount: 4 });
			expect(await (await incoming).json()).toEqual({ incomingCount: 4 });
			await startedRefresh.promise;
			expect((await post("/refresh")).status).toBe(409);
			expect((await post("/publish")).status).toBe(409);
			expect(await (await request("/status")).json()).toMatchObject({ busy: true });
			refreshing.resolve({ outcome: "updated", message: "Updated", incomingCount: 0 });
			expect(await (await refresh).json()).toMatchObject({ outcome: "updated", incomingCount: 0 });
			expect(run.mock.calls).toEqual([[true], [false]]);
			expect(refreshCorpus).toHaveBeenCalledTimes(1);
			run.mockResolvedValue({ outcome: "current", message: "Already current", incomingCount: 0 });
			expect(await (await post("/refresh")).json()).toMatchObject({ outcome: "current" });
			expect(refreshCorpus).toHaveBeenCalledTimes(2);
			run.mockRejectedValue(new Error("synthetic credential should not be surfaced"));
			const failure = await post("/refresh");
			expect(failure.status).toBe(502);
			expect(await failure.text()).not.toContain("synthetic credential");
			expect(await (await request("/status")).json()).toMatchObject({ incomingCount: null });
		} finally {
			checking.resolve({ outcome: "fetched_only", message: "Fetched", incomingCount: 4 });
			refreshing.resolve({ outcome: "updated", message: "Updated", incomingCount: 0 });
			configured.mockRestore();
			run.mockRestore();
			publicationStatus.mockRestore();
			refreshCorpus.mockRestore();
		}
	});
});
