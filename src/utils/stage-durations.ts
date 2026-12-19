import type { Task, TaskStageEntry } from "../types/index.ts";
import { parseStoredUtcDate } from "./utc-timestamp.ts";

type StageMeasurement = { status: string; milliseconds: number };

export interface StageDurations {
	closed: StageMeasurement[];
	current: StageMeasurement | null;
	ideaToStart: number | null;
	ideaToFinish: number | null;
	incompleteHistory: boolean;
}

export interface StageDurationTask {
	id: string;
	title: string;
	assignee: string[];
	taskDeveloper?: string | null;
	taskAnalyst?: string | null;
	taskTester?: string | null;
	metrics: StageDurations;
}

export interface StageDurationSnapshot {
	statuses: string[];
	tasks: StageDurationTask[];
}

export function validateStageHistory(value: unknown, currentStatus?: string): TaskStageEntry[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const history: TaskStageEntry[] = [];
	let previousTime = Number.NEGATIVE_INFINITY;
	let previousStatus: string | undefined;
	for (const item of value) {
		if (item == null || typeof item !== "object") return undefined;
		const { status, enteredAt, initial } = item as Record<string, unknown>;
		if (typeof status !== "string" || status.trim() === "" || typeof enteredAt !== "string") return undefined;
		if (initial !== undefined && (initial !== true || history.length !== 0)) return undefined;
		const key = status.toLowerCase();
		const instant = parseStoredUtcDate(enteredAt);
		// Distinct commands can have the same status, even within one second.
		if (!instant || instant.toISOString() !== enteredAt || instant.getTime() < previousTime) return undefined;
		history.push({ status, enteredAt, ...(initial === true && { initial }) });
		previousTime = instant.getTime();
		previousStatus = key;
	}
	return currentStatus === undefined || currentStatus.toLowerCase() === previousStatus ? history : undefined;
}

export function calculateStageDurations(
	task: Pick<Task, "status" | "createdDate" | "statusHistory">,
	now = Date.now(),
): StageDurations {
	const metrics: StageDurations = {
		closed: [],
		current: null,
		ideaToStart: null,
		ideaToFinish: null,
		incompleteHistory: false,
	};
	const history = validateStageHistory(task.statusHistory, task.status);
	const first = history?.[0];
	const last = history?.at(-1);
	if (!history || !first || !last) return metrics;

	const ideaTime = task.createdDate?.includes(":") ? parseStoredUtcDate(task.createdDate)?.getTime() : undefined;
	const isComplete = first.initial === true && ideaTime === Date.parse(first.enteredAt);
	metrics.incompleteHistory = !isComplete;
	const totals = new Map<string, StageMeasurement>();
	let entry = first;
	for (const next of history.slice(1)) {
		const key = entry.status.toLowerCase();
		const milliseconds = Date.parse(next.enteredAt) - Date.parse(entry.enteredAt);
		const previous = totals.get(key);
		if (previous) previous.milliseconds += milliseconds;
		else totals.set(key, { status: entry.status, milliseconds });
		entry = next;
	}
	metrics.closed = [...totals.values()];
	const lastTime = Date.parse(last.enteredAt);
	if (last.status.toLowerCase() !== "done" && now >= lastTime) {
		metrics.current = { status: last.status, milliseconds: now - lastTime };
	}
	if (ideaTime !== undefined) {
		const start = isComplete ? history.find((entry) => entry.status.toLowerCase() === "dev") : undefined;
		if (start) metrics.ideaToStart = Date.parse(start.enteredAt) - ideaTime;
		if (last.status.toLowerCase() === "done" && lastTime >= ideaTime) metrics.ideaToFinish = lastTime - ideaTime;
	}
	return metrics;
}
