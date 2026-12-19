import { useEffect, useId, useMemo, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { indexLinkTarget, RecordProjects, useRecordProjects } from "./RecordProjects";
import { isDraftTaskRecord } from "../../core/task-lifecycle";
import type { Task } from "../../types";
import { documentKey, documentSelector } from "../../utils/document-id";
import { getDocumentSubPathFromRelativePath } from "../../utils/document-path";
import { collectAvailableLabels, matchesLabelFilter } from "../../utils/label-filter";
import { canonicalTaskId, isNumericTaskId } from "../../utils/task-id";
import { parseStoredUtcDate } from "../../utils/utc-timestamp";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { useI18n } from "../contexts/I18nContext";
import { useBoardTaskLabeler } from "../contexts/ProjectContext";
import type { DocumentWithDetail } from "../lib/api";
import { APP_PAGES, localizedAppPage } from "../lib/app-pages";
import { projectPageBase } from "../lib/workspace";
import { buildTaskIdIndex, resolveTaskReference } from "../utils/task-id-links";
import { documentUrlPath } from "../utils/urlHelpers";
import LabelFilterDropdown from "./LabelFilterDropdown";
import { RecordFilterTabs, RecordIndexHeader } from "./RecordPage";
import StoredDate from "./StoredDate";
import { Button } from "./ui";

const desktopColumns = "@4xl:grid-cols-[minmax(0,1fr)_96px_220px_84px]";
const chip =
	"inline-block max-w-full truncate rounded-chip px-1.5 py-1 text-[11.5px] font-medium leading-none text-ink-2";
const leadingTaskId = /^(?:\[([a-z]+-\d+(?:\.\d+)*)\]|([a-z]+-\d+(?:\.\d+)*)(?=\s|:|$))/i;

function folderTaskId(folder: string): string | undefined {
	const [root, segment] = folder.split("/", 2);
	if (root === "task-materials" && segment && segment === segment.trim() && isNumericTaskId(segment)) return segment;
	return undefined;
}

function documentTitleLabel(title: string, pathId: string | undefined, labelTaskId: (id: string) => string): string {
	const token = leadingTaskId.exec(title);
	const id = token?.[1] ?? token?.[2];
	if (!token || !id || (pathId && canonicalTaskId(pathId) !== canonicalTaskId(id))) return title;
	return token[0].replace(id, labelTaskId(id)) + title.slice(token[0].length);
}

function lastUpdateTime(doc: DocumentWithDetail) {
	return parseStoredUtcDate(doc.updatedDate ?? doc.createdDate)?.getTime() ?? Number.NEGATIVE_INFINITY;
}

interface DocumentFolderNode {
	path: string;
	name: string;
	records: DocumentWithDetail[];
	children: DocumentFolderNode[];
	count: number;
}

function buildFolderTree(docs: DocumentWithDetail[]): DocumentFolderNode[] {
	const root: DocumentFolderNode = { path: "", name: "", records: [], children: [], count: 0 };
	const foldersByPath = new Map([[root.path, root]]);
	for (const doc of docs) {
		const folderPath =
			doc.kind === "file" ? doc.path.split("/").slice(0, -1).join("/") : getDocumentSubPathFromRelativePath(doc.path);
		let parent = root;
		for (const name of folderPath ? folderPath.split("/") : []) {
			const path = parent.path ? `${parent.path}/${name}` : name;
			let folder = foldersByPath.get(path);
			if (!folder) {
				folder = { path, name, records: [], children: [], count: 0 };
				foldersByPath.set(path, folder);
				parent.children.push(folder);
			}
			folder.count++;
			parent = folder;
		}
		parent.records.push(doc);
	}
	for (const folder of foldersByPath.values()) {
		folder.records.sort((left, right) => lastUpdateTime(right) - lastUpdateTime(left));
		folder.children.sort((left, right) => left.name.localeCompare(right.name));
	}
	// The Top level group contains just the documents at the root, not the other folders.
	const { children, records } = root;
	return records.length ? [{ ...root, children: [], count: records.length }, ...children] : children;
}

/** The mark of a document in a list of records: the Docs list and the results of search. */
export function DocumentMark() {
	return (
		<svg
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			strokeLinejoin="round"
			className="size-4 shrink-0 text-ink-3"
			aria-hidden="true"
		>
			<path d="M4 2.5h5l3 3v8H4zM9 2.5v3h3M6 9h4M6 11.2h4" />
		</svg>
	);
}

function DocumentRow({
	doc,
	titleLabel,
	indexSearch,
	dateFormat,
	localScopeId,
	showScopeBadge,
}: {
	doc: DocumentWithDetail;
	titleLabel: string;
	indexSearch: string;
	dateFormat?: string;
	localScopeId: string;
	showScopeBadge: boolean;
}) {
	const { t } = useI18n();
	const labels = doc.labels ?? [];
	const urlPath = documentUrlPath(doc);
	const scope = doc.projectScope;
	const crossScopeHref = scope && scope.id !== "." && scope.id !== localScopeId ? `${projectPageBase(scope.id)}${urlPath}` : null;
	const scopeLabel =
		scope?.id === "." ? t("workspace.rootScope") : (scope?.projectName || scope?.treePath || scope?.id || "");
	const ariaLabel =
		doc.kind === "file"
			? t("docs.openFile", { path: doc.path, title: titleLabel })
			: t("common.openItem", { id: doc.id, title: titleLabel });
	const rowClassName = `grid min-h-[42px] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1 border-t border-line-soft panel-gutter py-2 text-[13px] text-ink hover:bg-hover focus-ring @4xl:py-0 ${desktopColumns}`;
	const rowContent = (
		<>
			<span className="flex min-w-0 items-center gap-[9px] font-medium">
				<DocumentMark />
				<span className="min-w-0 wrap-anywhere @4xl:truncate" title={titleLabel}>
					{titleLabel}
				</span>
				{showScopeBadge && scopeLabel && (
					<span className={`${chip} shrink-0 bg-surface-2 font-mono text-[11px]`}>{scopeLabel}</span>
				)}
			</span>
			<span title={documentKey(doc)} className="truncate font-mono text-xs font-medium text-ink-3">
				{documentSelector(doc)}
			</span>
			<span className="col-span-2 flex min-w-0 flex-wrap items-center gap-1 @4xl:contents">
				<span className="flex min-w-0 flex-wrap items-center gap-1">
					{labels.slice(0, 3).map((label) => (
						<span key={label} title={label} className={`${chip} bg-surface-2`}>
							{label}
						</span>
					))}
					{labels.length > 3 && (
						<span title={labels.slice(3).join(", ")} className="font-mono text-xs text-ink-3">
							+{labels.length - 3}
						</span>
					)}
				</span>
				<StoredDate
					value={doc.updatedDate ?? doc.createdDate}
					dateFormat={dateFormat}
					compact
					className="ml-auto text-xs text-ink-3 @4xl:ml-0"
				/>
			</span>
		</>
	);
	if (crossScopeHref) {
		return (
			<a href={crossScopeHref} aria-label={ariaLabel} className={rowClassName}>
				{rowContent}
			</a>
		);
	}
	return (
		<Link to={urlPath} state={{ indexSearch }} aria-label={ariaLabel} className={rowClassName}>
			{rowContent}
		</Link>
	);
}

const maxFolderIndentLevels = 4;

interface DocumentFolderProps {
	folder: DocumentFolderNode;
	depth?: number;
	searching: boolean;
	toggledPaths: ReadonlySet<string>;
	onToggle: (path: string) => void;
	taskPrefix?: string;
	labelTaskId: (id: string) => string;
	indexSearch: string;
	dateFormat?: string;
	localScopeId: string;
	showScopeBadge: boolean;
}

function DocumentFolder({
	folder,
	depth = 0,
	searching,
	toggledPaths,
	onToggle,
	taskPrefix,
	labelTaskId,
	...rowProps
}: DocumentFolderProps) {
	const { t } = useI18n();
	const listId = useId();
	const defaultOpen = searching || folder.path === "";
	const open = toggledPaths.has(folder.path) ? !defaultOpen : defaultOpen;
	const pathTaskId = taskPrefix ? folderTaskId(folder.path) : undefined;
	const folderLabel =
		pathTaskId &&
		folder.path === `task-materials/${pathTaskId}` &&
		pathTaskId.toLowerCase().startsWith(`${taskPrefix?.toLowerCase()}-`)
			? labelTaskId(pathTaskId)
			: folder.name;
	return (
		<li>
			<h3 className="border-t border-line-soft bg-surface-2 panel-gutter">
				<button
					type="button"
					aria-expanded={open}
					aria-controls={listId}
					onClick={() => onToggle(folder.path)}
					className="flex h-[33px] w-full items-center gap-2 rounded-control text-left text-[13px] font-semibold text-ink focus-ring"
				>
					<svg
						viewBox="0 0 16 16"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
						className={`size-3.5 shrink-0 text-ink-3 ${open ? "" : "-rotate-90"}`}
						aria-hidden="true"
					>
						<path d="m4 6 4 4 4-4" />
					</svg>
					{folder.path && (
						<svg
							viewBox="0 0 16 16"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.4"
							className="size-3.5 shrink-0 text-ink-3"
							aria-hidden="true"
						>
							<path d="M2.5 4.5a1 1 0 0 1 1-1h2.6l1.4 1.5h5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" />
						</svg>
					)}
					<span className="truncate">{folderLabel || t("docs.topLevel")}</span>
					<span className="font-mono text-[11.5px] font-medium text-ink-3">{folder.count}</span>
				</button>
			</h3>
			<ul id={listId} hidden={!open} className={folder.path && depth < maxFolderIndentLevels ? "pl-3" : undefined}>
				{open || searching ? (
					<>
						{folder.records.map((doc) => (
							<li key={`${doc.projectScope?.id ?? ""}:${doc.path || doc.id}`}>
								<DocumentRow doc={doc} titleLabel={documentTitleLabel(doc.title, pathTaskId, labelTaskId)} {...rowProps} />
							</li>
						))}
						{folder.children.map((child) => (
							<DocumentFolder
								key={child.path}
								folder={child}
								depth={depth + 1}
								searching={searching}
								toggledPaths={toggledPaths}
								onToggle={onToggle}
								taskPrefix={taskPrefix}
								labelTaskId={labelTaskId}
								{...rowProps}
							/>
						))}
					</>
				) : null}
			</ul>
		</li>
	);
}

interface DocumentationIndexProps {
	docs: DocumentWithDetail[];
	taskLabelSource?: { activeTasks: Task[]; prefix: string; dataVersion: number };
	archivedDocs?: DocumentWithDetail[];
	isLoading: boolean;
	error?: Error | null;
	onRetry: () => void;
	dateFormat?: string;
}

/** Selected labels and search text live in the URL so a link, Back, or reload opens the same list. */
export default function DocumentationIndex({
	docs,
	taskLabelSource,
	archivedDocs,
	isLoading,
	error,
	onRetry,
	dateFormat,
}: DocumentationIndexProps) {
	const { apiClient, canWrite, projectId, workspaceRecords } = useBrowserAccess();
	const { t } = useI18n();
	const location = useLocation();
	const [params, setParams] = useSearchParams();
	const { projects } = useRecordProjects(docs, archivedDocs, params.get("project"));
	const showingArchived = canWrite && params.get("archived") === "true";
	const labelTask = useBoardTaskLabeler();
	const activeTasks = isLoading ? undefined : taskLabelSource?.activeTasks;
	const version = taskLabelSource?.dataVersion;
	const [completedSnapshot, setCompletedSnapshot] = useState<{
		api: typeof apiClient;
		version: number;
		activeTasks: Task[];
		tasks: Task[];
	}>();
	useEffect(() => {
		if (!activeTasks || version === undefined) return;
		let current = true;
		void apiClient.fetchTasks({ state: "completed", crossBranch: false }).then(
			(tasks) => {
				if (current && Array.isArray(tasks)) setCompletedSnapshot({ api: apiClient, version, activeTasks, tasks });
			},
			() => { /* This supplemental read must not block the document list. */ },
		);
		return () => { current = false; };
	}, [apiClient, version, activeTasks]);
	// An optimistic tasks update can replace the active array without advancing dataVersion.
	const completedTasks = completedSnapshot?.api === apiClient && completedSnapshot.version === version &&
		completedSnapshot.activeTasks === activeTasks
		? completedSnapshot.tasks
		: undefined;
	const taskIndex = useMemo(() => {
		if (!activeTasks || !completedTasks) return undefined;
		const active = activeTasks.filter(
			(task) => task.source !== "archived" && !("archived" in task && task.archived === true) && !isDraftTaskRecord(task),
		);
		// The completed endpoint scopes by directory. Keep both records even when their IDs match exactly.
		const completed = completedTasks.filter((task) => !isDraftTaskRecord(task));
		return buildTaskIdIndex([...active, ...completed]);
	}, [activeTasks, completedTasks]);
	function labelTaskId(id: string): string {
		const task = taskIndex && resolveTaskReference(taskIndex, id);
		return task ? labelTask({ id, projectKey: task.projectKey }) : id;
	}
	const [fetchedArchived, setFetchedArchived] = useState<DocumentWithDetail[]>([]);
	const [archivedLoading, setArchivedLoading] = useState(false);
	const [archivedError, setArchivedError] = useState<Error | null>(null);
	const [archivedReload, setArchivedReload] = useState(0);

	useEffect(() => {
		if (!showingArchived || archivedDocs !== undefined) return;
		let current = true;
		setArchivedLoading(true);
		setArchivedError(null);
		apiClient
			.fetchDocs({ archived: true })
			.then((items) => {
				if (!current) return;
				setFetchedArchived(items);
				setArchivedLoading(false);
			})
			.catch((cause) => {
				if (!current) return;
				setArchivedError(cause instanceof Error ? cause : new Error(String(cause)));
				setArchivedLoading(false);
			});
		return () => {
			current = false;
		};
	}, [apiClient, archivedDocs, archivedReload, showingArchived]);

	const sourceDocs = showingArchived ? (archivedDocs ?? fetchedArchived) : docs;
	const effectiveLoading = showingArchived && archivedDocs === undefined ? archivedLoading : isLoading;
	const effectiveError = showingArchived && archivedDocs === undefined ? archivedError : error;

	const availableLabels = useMemo(() => collectAvailableLabels(sourceDocs), [sourceDocs]);
	const selectedLabels = useMemo(() => {
		const raw = params
			.getAll("label")
			.flatMap((entry) => entry.split(","))
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
		const canonicalByLower = new Map(availableLabels.map((label) => [label.toLowerCase(), label]));
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of raw) {
			const key = item.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(canonicalByLower.get(key) ?? item);
		}
		return out;
	}, [availableLabels, params]);
	const dropdownLabels = useMemo(
		() => collectAvailableLabels([{ labels: selectedLabels }], availableLabels),
		[availableLabels, selectedLabels],
	);
	const projectScopes = useMemo(() => {
		const byId = new Map<string, string>();
		for (const doc of [...docs, ...(archivedDocs ?? [])]) {
			if (!doc.projectScope) continue;
			const label =
				doc.projectScope.id === "."
					? t("workspace.rootScope")
					: (doc.projectScope.projectName || doc.projectScope.treePath || doc.projectScope.id);
			if (!byId.has(doc.projectScope.id)) byId.set(doc.projectScope.id, label);
		}
		return [...byId.entries()]
			.map(([id, label]) => ({ id, label }))
			.sort((left, right) => {
				if (left.id === ".") return -1;
				if (right.id === ".") return 1;
				return left.label.localeCompare(right.label);
			});
	}, [archivedDocs, docs, t]);

	const projectFilter = projectScopes.find((scope) => scope.id === params.get("project"))?.id ?? "";
	const search = params.get("search") ?? "";
	const query = search.trim().toLowerCase();
	const visible = useMemo(
		() =>
			sourceDocs.filter(
				(doc) =>
					matchesLabelFilter(doc.labels, selectedLabels, "any") &&
					(!projectFilter || doc.projectScope?.id === projectFilter) &&
					(!query ||
						doc.title.toLowerCase().includes(query) ||
						documentKey(doc).toLowerCase().includes(query) ||
						(doc.labels ?? []).some((label) => label.toLowerCase().includes(query))),
			),
		[projectFilter, query, selectedLabels, sourceDocs],
	);
	const groups = useMemo(() => buildFolderTree(visible), [visible]);
	const searching = query.length > 0;
	const [expansion, setExpansion] = useState(() => ({
		query,
		browseToggles: new Set<string>(),
		searchToggles: new Set<string>(),
	}));
	if (expansion.query !== query) {
		setExpansion({ ...expansion, query, searchToggles: new Set() });
	}
	const expansionMode = searching ? "searchToggles" : "browseToggles";
	const localScopeId = projectId ?? ".";
	const showScopeBadge = projectScopes.length > 0 && !projectFilter;

	function changeFilter(key: "search" | "archived" | "project", value: string) {
		const next = new URLSearchParams(params);
		if (value) next.set(key, value);
		else next.delete(key);
		setParams(next, { replace: true });
	}

	function changeLabels(nextLabels: string[]) {
		const next = new URLSearchParams(params);
		next.delete("label");
		for (const label of nextLabels) {
			if (label.trim()) next.append("label", label.trim());
		}
		setParams(next, { replace: true });
	}

	function toggleFolder(path: string) {
		setExpansion((current) => {
			const next = new Set(current[expansionMode]);
			if (!next.delete(path)) next.add(path);
			return { ...current, [expansionMode]: next };
		});
	}

	const isFiltered = Boolean(selectedLabels.length > 0 || query || projectFilter);
	const showLabelFilter = availableLabels.length > 0 || selectedLabels.length > 0;
	const filterControls =
		canWrite || showLabelFilter || projectScopes.length > 1 ? (
			<div className="flex flex-wrap items-center gap-2">
				{canWrite && (
					<RecordFilterTabs
						label={t("recordArchive.stateFilter")}
						options={[
							{ value: "", label: t("common.active") },
							{ value: "true", label: t("common.archived") },
						]}
						value={showingArchived ? "true" : ""}
						onChange={(value) => changeFilter("archived", value)}
					/>
				)}
				{showLabelFilter && (
					<LabelFilterDropdown
						availableLabels={dropdownLabels}
						selectedLabels={selectedLabels}
						onChange={changeLabels}
						menuId="doc-label-filter-menu"
						className="min-w-[160px]"
					/>
				)}
				{projectScopes.length > 1 && (
					<select
						aria-label={t("workspace.scopeFilter")}
						value={projectFilter}
						onChange={(event) => changeFilter("project", event.target.value)}
						className="h-8 rounded-control border border-line bg-surface px-2.5 text-[13px] font-medium text-ink focus-ring"
					>
						<option value="">{t("workspace.allProjects")}</option>
						{projectScopes.map((scope) => (
							<option key={scope.id} value={scope.id}>
								{scope.label}
							</option>
						))}
					</select>
				)}
			</div>
		) : undefined;

	return (
		<section className="flex min-h-0 flex-col md:h-full">
			<RecordIndexHeader
				title={localizedAppPage(APP_PAGES.documents, t).label}
				count={
					effectiveLoading || effectiveError
						? "-"
						: isFiltered
							? t("common.countOfTotal", { visible: visible.length, total: sourceDocs.length })
							: sourceDocs.length
				}
				filter={filterControls}
				search={{ label: t("docs.searchDocs"), value: search, onChange: (value) => changeFilter("search", value) }}
				create={canWrite ? { ...indexLinkTarget(workspaceRecords ? projectFilter : undefined, "/documentation/new"), label: t("docs.newDoc") } : undefined}
			/>
			<div className="@container min-h-0 flex-1 overflow-auto">
				{effectiveError ? (
					<div role="alert" className="panel-gutter py-10 text-center text-sm text-ink-2">
						<p>
							{t("docs.unableToLoad")} {effectiveError.message}
						</p>
						<Button
							variant="secondary"
							className="mt-3"
							onClick={() => {
								if (showingArchived && archivedDocs === undefined) setArchivedReload((value) => value + 1);
								else onRetry();
							}}
						>
							{t("common.retry")}
						</Button>
					</div>
				) : effectiveLoading ? (
					<p role="status" className="panel-gutter py-10 text-center text-sm text-ink-2">
						{t("docs.loadingDocs")}
					</p>
				) : groups.length === 0 ? (
					<p className="panel-gutter py-10 text-center text-sm text-ink-2">
						{sourceDocs.length ? t("docs.noDocsMatch") : showingArchived ? t("docs.noArchivedDocs") : t("docs.noDocsYet")}
					</p>
				) : (
					<>
						<div
							aria-hidden="true"
							className={`sticky top-0 z-10 hidden h-8 items-center gap-x-3.5 border-b border-line-soft bg-surface panel-gutter section-caption @4xl:grid ${desktopColumns}`}
						>
							<span>{t("common.title")}</span>
							<span>{sourceDocs.some((doc) => doc.kind === "file") ? t("docs.idOrFile") : t("docs.id")}</span>
							<span>{t("common.labels")}</span>
							<span>{t("common.updated")}</span>
						</div>
						<RecordProjects projects={workspaceRecords && projectId && !projects.some(p => p.id === projectId) ? projects : []} records={visible}>
						{(records, project) => <ul>
							{(project ? buildFolderTree(records) : groups).map((folder) => (
								<DocumentFolder
									key={folder.path}
									folder={folder}
									searching={searching || Boolean(project)}
									toggledPaths={project ? new Set([...expansion[expansionMode]].filter(key => key.startsWith(`${project.id}\0`)).map(key => key.slice(project.id.length + 1))) : expansion[expansionMode]}
									onToggle={project ? path => toggleFolder(`${project.id}\0${path}`) : toggleFolder}
									taskPrefix={taskLabelSource?.prefix}
									labelTaskId={labelTaskId}
									indexSearch={location.search}
									dateFormat={dateFormat}
									localScopeId={localScopeId}
									showScopeBadge={showScopeBadge}
								/>
							))}
						</ul>}
						</RecordProjects>
					</>
				)}
			</div>
		</section>
	);
}
