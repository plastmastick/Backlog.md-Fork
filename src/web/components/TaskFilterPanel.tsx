import type { BoardProject, Milestone } from "../../types";
import { getPriorityOptions } from "../../utils/priority-config.ts";
import { TASK_ROLE_FIELDS } from "../../utils/task-roles.ts";
import { useI18n } from "../contexts/I18nContext";
import { NO_MILESTONE, type TaskPageFilters, type TaskRoleFilterOptions, UNASSIGNED } from "../lib/task-filters.ts";
import { getMilestoneLabel } from "../utils/milestones";
import LabelFilterDropdown from "./LabelFilterDropdown";
import { ReadyFilter } from "./TaskToolbar";
import SelectPopover from "./ui/SelectPopover";

export function projectOptions(projects: readonly BoardProject[]) {
	return projects.map(({ key, name, code }) => ({ value: key, label: `${name} (${code})` }));
}

interface TaskFilterPanelProps {
	id: string;
	showReady: boolean;
	filters: TaskPageFilters;
	/** Receives only the filters a control changed. */
	onChange: (changes: Partial<TaskPageFilters>) => void;
	statuses: string[];
	assignees: string[];
	roleOptions: TaskRoleFilterOptions;
	labels: string[];
	types: string[];
	priorities?: string[];
	boardProjects?: readonly BoardProject[];
	/** Milestone IDs to offer, named through `milestoneEntities`. */
	milestones: string[];
	milestoneEntities: Milestone[];
}

const DROPDOWN_CLASS = "w-full md:w-auto md:min-w-[11rem]";

const roleLabels = {
	taskAuthor: "taskDetails.taskAuthor",
	taskAnalyst: "tracker.analyst",
	taskDeveloper: "tracker.developer",
	taskTester: "tracker.tester",
} as const;

interface FilterSelectProps {
	/** The name shown on the control, as on the dropdown buttons beside it. */
	name: string;
	/** The accessible name of the select, such as "Filter by assignee". */
	label: string;
	value: string;
	/** The choices after "All", which keeps every task. */
	options: Array<{ value: string; label: string }>;
	onChange: (value: string) => void;
}

/**
 * A filter combobox drawn like the dropdown buttons beside it: the filter's name on the left and its choice on the
 * right, "All" when there is none.
 */
function FilterSelect({ name, label, value, options, onChange }: FilterSelectProps) {
	const { t } = useI18n();
	const current = options.find((option) => option.value === value);
	const choice = value === "" ? t("common.all") : (current?.label ?? value);
	const choices = [
		...(value !== "" && !current ? [{ value, label: value, hidden: true }] : []),
		{ value: "", label: t("common.all") },
		...options,
	];
	return (
		<SelectPopover
			label={label}
			value={value}
			choices={choices}
			onChange={onChange}
			showCaret
			wrapperClassName={`relative ${DROPDOWN_CLASS}`}
			menuClassName="min-w-full max-w-72 max-h-56"
		>
			<span>{name}</span>
			<span className="ml-auto truncate text-ink-3">{choice}</span>
		</SelectPopover>
	);
}

export function MilestoneFilter({ filters, milestones, milestoneEntities, onChange }:
	Pick<TaskFilterPanelProps, "filters" | "milestones" | "milestoneEntities" | "onChange">) {
	const { t } = useI18n();
	return (
		<FilterSelect
			name={t("common.milestone")}
			label={t("tasks.filterByMilestone")}
			value={filters.milestone}
			options={[
				{ value: NO_MILESTONE, label: t("tasks.noMilestone") },
				...milestones.map((milestone) => ({ value: milestone, label: getMilestoneLabel(milestone, milestoneEntities) })),
			]}
			onChange={(milestone) => onChange({ milestone })}
		/>
	);
}

/** The filters of the Tasks page. Every change goes to the URL through `onChange`, so every layout follows it. */
export default function TaskFilterPanel({
	id,
	showReady,
	filters,
	onChange,
	statuses,
	assignees,
	roleOptions,
	labels,
	types,
	priorities,
	boardProjects,
	milestones,
	milestoneEntities,
}: TaskFilterPanelProps) {
	const { t } = useI18n();
	// A link may spell the assignee in another letter case than the option that selects the same tasks.
	const assigneeOption =
		assignees.find((name) => name.toLowerCase() === filters.assignee.toLowerCase()) ?? filters.assignee;
	const valuesAsOptions = (values: string[]) => values.map((value) => ({ value, label: value }));

	return (
		<div id={id} className="grid grid-cols-1 gap-2 pt-3 sm:grid-cols-2 md:flex md:flex-wrap md:items-center">
			{showReady && <ReadyFilter ready={filters.ready} onToggle={() => onChange({ ready: !filters.ready })} />}
			<LabelFilterDropdown
				availableLabels={statuses}
				selectedLabels={filters.statuses}
				onChange={(next) => onChange({ statuses: next })}
				menuId={`${id}-status`}
				label={t("common.status")}
				emptyLabel={t("common.all")}
				noOptionsLabel={t("tasks.noStatuses")}
				clearLabel={t("tasks.clearStatusFilter")}
				className={DROPDOWN_CLASS}
			/>
			<LabelFilterDropdown
				availableLabels={statuses}
				selectedLabels={filters.excludedStatuses}
				onChange={(next) => onChange({ excludedStatuses: next })}
				menuId={`${id}-exclude-status`}
				label={t("tasks.filterExcludeStatus")}
				emptyLabel={t("common.none")}
				noOptionsLabel={t("tasks.noStatuses")}
				clearLabel={t("tasks.clearExcludedStatuses")}
				className={DROPDOWN_CLASS}
			/>
			<FilterSelect
				name={t("common.assignee")}
				label={t("tasks.filterByAssignee")}
				value={assigneeOption}
				options={[{ value: UNASSIGNED, label: t("tasks.unassigned") }, ...valuesAsOptions(assignees)]}
				onChange={(assignee) => onChange({ assignee })}
			/>
			{TASK_ROLE_FIELDS.map(({ field }) => {
				const options = roleOptions[field];
				const byName = new Map(options.map((name) => [name.toLowerCase(), name]));
				return (
					<LabelFilterDropdown
						key={field}
						availableLabels={options}
						selectedLabels={filters[field].map((name) => byName.get(name) ?? name)}
						onChange={(names) => onChange({ [field]: names.map((name) => name.toLowerCase()) })}
						menuId={`${id}-${field}`}
						label={t(roleLabels[field])}
						noOptionsLabel={t("tasks.noRoleAssignments")}
						clearLabel={t("tasks.clearRoleFilter")}
						className={DROPDOWN_CLASS}
					/>
				);
			})}
			<LabelFilterDropdown
				availableLabels={labels}
				selectedLabels={filters.labels}
				onChange={(next) => onChange({ labels: next })}
				menuId={`${id}-labels`}
				className={DROPDOWN_CLASS}
			/>
			<FilterSelect
				name={t("common.type")}
				label={t("tasks.filterByType")}
				value={filters.type}
				options={valuesAsOptions(types)}
				onChange={(type) => onChange({ type })}
			/>
			<FilterSelect
				name={t("common.priority")}
				label={t("tasks.filterByPriority")}
				value={filters.priority}
				options={getPriorityOptions(priorities)}
				onChange={(priority) => onChange({ priority })}
			/>
			<FilterSelect
				name={t("common.milestone")}
				label={t("tasks.filterByMilestone")}
				value={filters.milestone}
				options={[
					{ value: NO_MILESTONE, label: t("tasks.noMilestone") },
					...milestones.map((milestone) => ({
						value: milestone,
						label: getMilestoneLabel(milestone, milestoneEntities),
					})),
				]}
				onChange={(milestone) => onChange({ milestone })}
			/>
			{boardProjects && boardProjects.length > 0 && (
				<FilterSelect
					name={t("common.project")}
					label={t("tasks.filterByProject")}
					value={filters.projectKey ?? ""}
					options={projectOptions(boardProjects)}
					onChange={(projectKey) => onChange({ projectKey })}
				/>
			)}
		</div>
	);
}
