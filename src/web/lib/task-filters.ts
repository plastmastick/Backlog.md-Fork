/**
 * The filters of the Tasks page and their place in the URL.
 *
 * The query string is the only place these filters live. TasksPage reads them with readTaskFilters, changes them
 * with writeTaskFilters, and toTaskFilterOptions hands them to the shared task search (src/utils/task-search.ts)
 * that `backlog task list`, the TUI and MCP also use. Ready filters the same Core verdict as `backlog task list --ready`.
 * Multiple labels require every label, as in `backlog task list --labels`. Unset filters are omitted, so a plain /tasks or
 * /board link shows every task.
 */

import type { BoardProject, Milestone, Task, TaskRoles } from "../../types/index.ts";
import { createMilestoneFilterValueResolver, NO_MILESTONE_FILTER_VALUE } from "../../utils/milestone-filter.ts";
import { resolvePriorityValue } from "../../utils/priority-config.ts";
import { TASK_ROLE_FIELDS } from "../../utils/task-roles.ts";
import type { TaskFilterOptions } from "../../utils/task-search.ts";
import { resolveTaskTypeValue } from "../../utils/task-type-config.ts";
import { createStatusResolver } from "../../utils/terminal-status.ts";

/** The Assignee choice for tasks without an assignee, as it appears in the URL. */
export const UNASSIGNED = "__unassigned__";
/** The Milestone choice for tasks without a milestone, as it appears in the URL. */
export const NO_MILESTONE = "__none";

export type TaskRoleFilterOptions = Record<keyof TaskRoles, string[]>;

export interface TaskPageFilters extends TaskRoleFilterOptions {
	/** The text of the search field, kept as typed. */
	search: string;
	ready: boolean;
	needsFeedback: boolean;
	statuses: string[];
	excludedStatuses: string[];
	/** An assignee, UNASSIGNED, or "" for every assignee. */
	assignee: string;
	labels: string[];
	type: string;
	/** The normalized priority value, as `backlog task list --priority` takes it. */
	priority: string;
	/** A milestone ID, NO_MILESTONE, or "" for every milestone. */
	milestone: string;
	/** A case-sensitive project key, "" for All, or undefined outside the standalone live board. */
	projectKey?: string;
}

function mapRoleFilters(values: (field: keyof TaskRoles) => string[]): TaskRoleFilterOptions {
	return Object.fromEntries(TASK_ROLE_FIELDS.map(({ field }) => [field, values(field)])) as TaskRoleFilterOptions;
}

export const CLEAR_TASK_FILTERS: Omit<TaskPageFilters, "search" | "projectKey"> = {
	ready: false,
	needsFeedback: false,
	statuses: [],
	excludedStatuses: [],
	assignee: "",
	...mapRoleFilters(() => []),
	labels: [],
	type: "",
	priority: "",
	milestone: "",
};

/** The configured values that status, type, project and priority filters are matched against. */
interface TaskFilterChoices {
	statuses: readonly string[];
	types?: readonly string[];
	priorities?: readonly string[];
	/** Undefined outside the standalone live board; an empty catalog still owns its project query. */
	boardProjects?: readonly BoardProject[];
}

/** The URL key of each filter. A filter with several values repeats its key. */
const URL_KEYS: Record<keyof TaskPageFilters, string> = {
	search: "search",
	ready: "ready",
	needsFeedback: "needsFeedback",
	statuses: "status",
	excludedStatuses: "excludeStatus",
	assignee: "assignee",
	taskAuthor: "taskAuthor",
	taskAnalyst: "taskAnalyst",
	taskDeveloper: "taskDeveloper",
	taskTester: "taskTester",
	labels: "label",
	type: "type",
	priority: "priority",
	milestone: "milestone",
	projectKey: "project",
};
const FILTER_FIELDS = Object.keys(URL_KEYS) as Array<keyof TaskPageFilters>;

function trimmedValues(values: string[]): string[] {
	return values.map((value) => value.trim()).filter((value) => value.length > 0);
}

/** Choices come from all tasks in the view, including names outside the participant directory. */
export function getTaskRoleFilterOptions(tasks: Task[]): TaskRoleFilterOptions {
	return mapRoleFilters((field) => {
		const byName = new Map<string, string>();
		for (const task of tasks) {
			const name = task[field]?.trim();
			if (!name) continue;
			const key = name.toLowerCase();
			if (!byName.has(key)) byName.set(key, name);
		}
		return [...byName.values()].sort((left, right) => left.localeCompare(right));
	});
}

/** The URL values of one filter: every value of a list, or the value of a single filter that is set. */
function urlValues(value: TaskPageFilters[keyof TaskPageFilters]): string[] {
	if (Array.isArray(value)) return value;
	return value ? [String(value)] : [];
}

/** Configured statuses in their configured spelling, other names as typed, each name once. */
function canonicalStatuses(values: string[], statuses: readonly string[]): string[] {
	const toConfiguredSpelling = createStatusResolver(statuses);
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of trimmedValues(values)) {
		const status = toConfiguredSpelling(value);
		const key = status.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(status);
	}
	return result;
}

/**
 * Reads the filters of a Tasks page URL. Statuses take their configured spelling and role names are normalized
 * for case-insensitive matching. Type, priority and project values that are not configured are dropped.
 */
export function readTaskFilters(params: URLSearchParams, choices: TaskFilterChoices): TaskPageFilters {
	const projectKey = choices.boardProjects ? params.get(URL_KEYS.projectKey) : null;
	return {
		search: params.get(URL_KEYS.search) ?? "",
		ready: params.get(URL_KEYS.ready) === "true",
		needsFeedback: params.get(URL_KEYS.needsFeedback) === "true",
		statuses: canonicalStatuses(params.getAll(URL_KEYS.statuses), choices.statuses),
		excludedStatuses: canonicalStatuses(params.getAll(URL_KEYS.excludedStatuses), choices.statuses),
		assignee: params.get(URL_KEYS.assignee)?.trim() ?? "",
		...mapRoleFilters((field) => [
			...new Set(trimmedValues(params.getAll(URL_KEYS[field])).map((name) => name.toLowerCase())),
		]),
		labels: [...new Set(trimmedValues(params.getAll(URL_KEYS.labels)))],
		type: resolveTaskTypeValue(params.get(URL_KEYS.type), choices.types) ?? "",
		priority: resolvePriorityValue(params.get(URL_KEYS.priority), choices.priorities) ?? "",
		milestone: params.get(URL_KEYS.milestone)?.trim() ?? "",
		projectKey: choices.boardProjects
			? (choices.boardProjects.find(({ key }) => key === projectKey)?.key ?? "")
			: undefined,
	};
}

/**
 * Returns a copy of `params` with the filters named in `changes` set to their new values. Every other parameter
 * stays as it was: the filters left out and parameters that are not filters, such as the board's `lane`. So an edit
 * made before the configuration has loaded cannot drop a value that is not resolved yet. Pass CLEAR_TASK_FILTERS to
 * clear the shared filters without dropping the search, or the filters readTaskFilters returned to write their
 * canonical form. A written filter keeps the place it had in the query and a new one goes at the end, so a URL
 * that is already canonical comes back unchanged.
 */
export function writeTaskFilters(params: URLSearchParams, changes: Partial<TaskPageFilters>): URLSearchParams {
	const valuesByKey = new Map<string, string[]>();
	for (const field of FILTER_FIELDS) {
		const value = changes[field];
		if (value !== undefined) valuesByKey.set(URL_KEYS[field], urlValues(value));
	}
	const next = new URLSearchParams();
	const writtenKeys = new Set<string>();
	const writeFilter = (key: string) => {
		if (writtenKeys.has(key)) return;
		writtenKeys.add(key);
		for (const value of valuesByKey.get(key) ?? []) next.append(key, value);
	};
	for (const [key, value] of params) {
		if (valuesByKey.has(key)) writeFilter(key);
		else next.append(key, value);
	}
	for (const key of valuesByKey.keys()) writeFilter(key);
	return next;
}

/** Count the fields common to every Filter panel. Flow also puts the Ready toggle in its panel. */
export function countActiveFilters(filters: TaskPageFilters): number {
	return FILTER_FIELDS.filter(
		(field) =>
			field !== "search" && field !== "ready" && field !== "needsFeedback" && urlValues(filters[field]).length > 0,
	).length;
}

/** True while the search or any filter can hide a task. */
export function isFiltered(filters: TaskPageFilters): boolean {
	return filters.ready || filters.needsFeedback || filters.search.trim() !== "" || countActiveFilters(filters) > 0;
}

/**
 * The options of the shared task search for these filters. `milestones` lists active and archived milestones, so
 * a milestone filter resolves an ID or a title the way the CLI does.
 */
export function toTaskFilterOptions(filters: TaskPageFilters, milestones: Milestone[]): TaskFilterOptions {
	return {
		query: filters.search,
		needsFeedback: filters.needsFeedback,
		status: filters.statuses,
		excludeStatus: filters.excludedStatuses,
		assignee: filters.assignee === UNASSIGNED ? undefined : filters.assignee,
		unassigned: filters.assignee === UNASSIGNED,
		roles: mapRoleFilters((field) => filters[field]),
		labels: filters.labels,
		labelMatch: "all",
		type: filters.type,
		priority: filters.priority,
		projectKey: filters.projectKey,
		milestone: filters.milestone === NO_MILESTONE ? NO_MILESTONE_FILTER_VALUE : filters.milestone,
		resolveMilestoneLabel: createMilestoneFilterValueResolver(milestones),
	};
}
