import React, { useEffect, useMemo, useRef, useState } from 'react';
import { needsCompletionOverride } from '../../core/task-completion';
import { type BoardStatusGroup, type Milestone, type Task } from '../../types';
import { type ReorderTaskPayload } from '../lib/api';
import {
  buildLanes,
  createLaneMilestoneResolver,
  DEFAULT_LANE_KEY,
  groupTasksByLaneAndStatus,
  type LaneMode,
  sortTasksForStatus,
} from '../lib/lanes';
import { collectArchivedMilestoneKeys } from '../utils/milestones';
import { createStatusResolver, getTerminalStatus } from '../../utils/terminal-status';
import { canonicalTaskId, resolveTaskById } from '../../utils/task-id';
import { useBrowserAccess } from '../contexts/BrowserAccessContext';
import { useI18n } from '../contexts/I18nContext';
import { useBoardCopyKey } from '../contexts/ProjectContext';
import { type TaskNesting, useSubtaskLevels } from '../lib/task-nesting';
import { type ColumnSortMode, readColumnSorts, rememberColumnSorts } from '../lib/task-view';
import MilestoneProgress from './MilestoneProgress';
import TaskColumn, { COLUMN_ACTION_BUTTON } from './TaskColumn';
import { BoardLoadingSkeleton } from './BoardLoadingSkeleton';
import SelectPopover from './ui/SelectPopover';
import { ChevronRightIcon, CloseIcon } from './ui/icons';

interface BoardProps {
  /** Every task of the page. Lanes are built from all of them, and moves look tasks up here. */
  tasks: Task[];
  /** The tasks the filters of the page keep. Columns and lane counts show these. */
  visibleTasks: Task[];
  /** Which tasks are subtasks of which, for the parent links and the subtask bars of the cards. */
  nesting: TaskNesting;
  onOpenTask: (task: Task) => void;
  onRefreshData?: () => Promise<void>;
  onTasksUpdated?: (tasks: Task[], requestTask: Task) => void;
  allowQuickCreate?: boolean;
  statuses: string[];
  boardStatusGroups?: BoardStatusGroup[];
  showsNoMatches?: boolean;
  isLoading: boolean;
  milestoneEntities: Milestone[];
  archivedMilestones: Milestone[];
  laneMode: LaneMode;
  availablePriorities?: string[];
  hideEmptyColumns?: boolean;
  dateFormat?: string;
  /** Opens the cleanup dialog from the final column; absent without write access. */
  onCleanup?: () => void;
}

const SELECTION_CONTROL_CLASS =
  'h-8 rounded-control border border-line bg-surface px-2.5 text-sm text-ink transition-colors duration-200 hover:bg-hover focus-ring disabled:cursor-not-allowed disabled:opacity-50';

/**
 * One drop target per configured status and lane, optionally arranged in visual status groups.
 * The page owns global filters; only the board holds the local focus on a group's stage.
 */
const Board: React.FC<BoardProps> = ({
  tasks,
  visibleTasks,
  nesting,
  onOpenTask,
  onRefreshData,
  onTasksUpdated,
  allowQuickCreate = true,
  statuses,
  boardStatusGroups,
  showsNoMatches = false,
  isLoading,
  milestoneEntities,
  archivedMilestones,
  laneMode,
  availablePriorities,
  hideEmptyColumns = false,
  dateFormat,
  onCleanup,
}) => {
  const { apiClient, canWrite } = useBrowserAccess();
  const copyKey = useBoardCopyKey();
  const savedSorts = useMemo(() => copyKey ? readColumnSorts(copyKey) : undefined, [copyKey]);
  const [sortOverride, setSortOverride] = useState<{ copyKey: string; sorts: Map<string, ColumnSortMode> }>();
  const columnSorts = sortOverride?.copyKey === copyKey ? sortOverride?.sorts : savedSorts;
  const changeColumnSort = (status: string, mode: ColumnSortMode | null) => {
    if (!copyKey) return;
    const sorts = new Map(columnSorts);
    if (mode === null) sorts.delete(status);
    else sorts.set(status, mode);
    setSortOverride({ copyKey, sorts });
    rememberColumnSorts(copyKey, sorts);
  };
  const [updateError, setUpdateError] = useState<string | null>(null);
  const { t } = useI18n();
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null);
  // True while a drag that moves the whole selection is in flight, so every selected card can
  // carry the same dragging treatment as the grabbed one.
  const [isSelectionDragging, setIsSelectionDragging] = useState(false);
  const [batchMoveStatus, setBatchMoveStatus] = useState<string>('');
  const [dragSourceStatus, setDragSourceStatus] = useState<string | null>(null);
  const [dragSourceLane, setDragSourceLane] = useState<string | null>(null);
  // Set one task after dragstart, never inside it: see handleColumnDragStart.
  const [hiddenColumnsRevealed, setHiddenColumnsRevealed] = useState(false);
  const revealHiddenColumnsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [collapsedLanes, setCollapsedLanes] = useState<Record<string, boolean>>({});
  // Missing = combined column; null = all subcolumns; a status = a single visible subcolumn.
  const [openGroupsByLane, setOpenGroupsByLane] = useState<Map<string, Map<string, string | null>>>(() => new Map());
  // The subtask levels opened on the cards, kept here so filters and lanes do not reset them.
  const subtaskLevels = useSubtaskLevels();
  const terminalStatus = getTerminalStatus(statuses);
  const resolveStatus = useMemo(() => createStatusResolver(statuses), [statuses]);
  const columns = useMemo(() => {
    const groupsByStatus = new Map<string, BoardStatusGroup>();
    for (const group of boardStatusGroups ?? []) {
      for (const stage of group.stages) groupsByStatus.set(stage.status, group);
    }
    const placedGroups = new Set<BoardStatusGroup>();
    return statuses.flatMap<{ status: string; group?: BoardStatusGroup }>((status) => {
      const group = groupsByStatus.get(status);
      if (!group) return [{ status }];
      if (placedGroups.has(group)) return [];
      placedGroups.add(group);
      return [{ status, group }];
    });
  }, [statuses, boardStatusGroups]);
  const laneMilestone = useMemo(
    () => createLaneMilestoneResolver(milestoneEntities, archivedMilestones),
    [milestoneEntities, archivedMilestones]
  );
  const archivedMilestoneIds = useMemo(
    () => collectArchivedMilestoneKeys(archivedMilestones, milestoneEntities),
    [archivedMilestones, milestoneEntities]
  );

  const clearSelection = React.useCallback(() => {
    setSelectedTaskIds([]);
    setSelectionAnchorId(null);
    // A completed batch drop can unmount the grabbed card before its dragend fires, so the
    // selection-drag state resets here rather than trusting that event.
    setIsSelectionDragging(false);
  }, []);

  const toggleTaskSelection = React.useCallback((taskId: string) => {
    setSelectedTaskIds((previous) =>
      previous.includes(taskId) ? previous.filter((id) => id !== taskId) : [...previous, taskId]
    );
    setSelectionAnchorId(taskId);
  }, []);

  // A range only adds to the selection, so leaving the anchor on the first clicked card reaches the
  // same union a moved anchor would. The anchor moves on ctrl-click, where it does change the range.
  const selectTaskRange = React.useCallback((taskIds: string[]) => {
    setSelectedTaskIds((previous) => {
      const next = [...previous];
      for (const taskId of taskIds) {
        if (!next.includes(taskId)) next.push(taskId);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (selectedTaskIds.length === 0) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clearSelection();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [selectedTaskIds.length, clearSelection]);


  // targetMilestone is only supplied by a drop into a milestone lane; the toolbar moves the
  // selection between columns and leaves every task's milestone alone.
  const handleBatchMove = async (targetStatus: string, targetMilestone?: string | null) => {
    if (selectedTaskIds.length === 0 || !targetStatus) return;
    const resolutions = selectedTaskIds.map((taskId) => {
      const resolution = resolveTaskById(tasks, taskId);
      return { taskId, task: resolution.status === 'found' ? resolution.task : undefined };
    });
    const selectedTasks = resolutions
      .map((resolution) => resolution.task)
      .filter((task): task is Task => task !== undefined);

    // Keep the shared board order, not the presentation sort or the order cards were clicked.
    // Unresolvable IDs stay in the request so the server can report them per task.
    const boardOrderedStatuses = columns.flatMap(({ status, group }) => group?.stages.map((stage) => stage.status) ?? [status]);
    const orderedTasks = boardOrderedStatuses.flatMap((status) =>
      sortTasksForStatus(selectedTasks.filter((task) => resolveStatus(task.status) === status), status, statuses)
    );
    const orderedIds = new Set(orderedTasks.map((task) => task.id));
    const taskIds = [
      ...orderedTasks.map((task) => task.id),
      ...resolutions.filter(({ task }) => !task || !orderedIds.has(task.id)).map(({ taskId }) => taskId),
    ];

    // Dropping the selection back where it already sits changes nothing, so it stays a pure no-op:
    // no request, no refresh, and the selection survives so the drag can be retried.
    const landsWhereItAlreadyIs =
      selectedTasks.length === taskIds.length &&
      selectedTasks.every(
        (task) =>
          resolveStatus(task.status) === targetStatus &&
          (targetMilestone === undefined ||
            laneMilestone(task.milestone) === laneMilestone(targetMilestone))
      );
    if (landsWhereItAlreadyIs) return;

    const force = selectedTasks.some((task) => needsCompletionOverride(task, targetStatus, statuses, task.status));
    if (force && !window.confirm(t('taskDetails.confirmIncomplete'))) return;
    clearSelection();
    setBatchMoveStatus('');
    await moveTasks(taskIds, targetStatus, targetMilestone, selectedTasks[0], force);
  };

  const moveTasks = async (taskIds: string[], targetStatus: string, targetMilestone?: string | null, requestTask?: Task, force = false) => {
    try {
      const result = await apiClient.moveTasks({
        taskIds,
        targetStatus,
        ...(force && { force }),
        ...(targetMilestone !== undefined ? { targetMilestone } : {}),
      });
      const requested = new Set(taskIds.map((id) => canonicalTaskId(id)));
      const failedMoves = result.failures.filter(({ taskId }) => requested.has(canonicalTaskId(taskId)));
      const failedOrderUpdates = result.failures.filter(({ taskId }) => !requested.has(canonicalTaskId(taskId)));
      const describe = ({ taskId, reason }: { taskId: string; reason: string }) => `${taskId}: ${reason}`;
      setUpdateError([
        failedMoves.length > 0
          ? t('board.moveFailedCount', { failed: failedMoves.length, total: requested.size, details: failedMoves.map(describe).join(' ') })
          : null,
        failedOrderUpdates.length > 0
          ? t('board.neighborOrderFailed', { details: failedOrderUpdates.map(describe).join(' ') })
          : null,
        result.commitWarning,
        result.lockWarning,
      ].filter(Boolean).join(' ') || null);
      // Feed the moved tasks back through the board's own store update, exactly as a single-card
      // reorder does. Reloading every board resource instead remounts the whole view.
      const movedTasks = result.changedTasks ?? result.tasks;
      if (requestTask && onTasksUpdated && movedTasks.length > 0) {
        onTasksUpdated(movedTasks, requestTask);
      } else if (onRefreshData) await onRefreshData();
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : t('board.failedToMove'));
    }
  };

  const appendTaskToColumn = (id: string, status: string, targetMilestone?: string | null) => {
    const resolution = resolveTaskById(tasks, id);
    const task = resolution.status === 'found' ? resolution.task : undefined;
    if (task && resolveStatus(task.status) === status &&
        (targetMilestone === undefined || laneMilestone(task.milestone) === laneMilestone(targetMilestone))) return;
    const force = task && needsCompletionOverride(task, status, statuses, task.status);
    if (force && !window.confirm(t('taskDetails.confirmIncomplete'))) return;
    void moveTasks([id], status, targetMilestone, task, force);
  };

  const handleTaskReorder = async (payload: ReorderTaskPayload) => {
    try {
      const requestResolution = resolveTaskById(tasks, payload.taskId);
      const requestTask = requestResolution.status === 'found' ? requestResolution.task : undefined;
      const force = requestTask && needsCompletionOverride(requestTask, payload.targetStatus, statuses, requestTask.status);
      if (force && !window.confirm(t('taskDetails.confirmIncomplete'))) return;
      const result = await apiClient.reorderTask(force ? { ...payload, force } : payload);
      if (requestTask && onTasksUpdated) {
        onTasksUpdated(result.changedTasks ?? [result.task], requestTask);
      } else if (onRefreshData) await onRefreshData();
      setUpdateError([
        ...(result.failures ?? []).map((failure) => `${failure.taskId}: ${failure.reason}`),
        result.commitWarning,
        result.lockWarning,
      ].filter(Boolean).join(' ') || null);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : t('board.failedToReorder'));
    }
  };

  // Lanes come from every task, so their order and keys, and the collapse state kept by key, stay put while the
  // filters change. visibleLanes below hides a lane the filters leave empty.
  const lanes = useMemo(
    () => buildLanes(laneMode, tasks, milestoneEntities.map((milestone) => milestone.id), milestoneEntities, {
      archivedMilestoneIds,
      archivedMilestones,
    }),
    [laneMode, tasks, milestoneEntities, archivedMilestoneIds, archivedMilestones]
  );

  // What the columns show, and what lane counts and progress are computed from.
  const visibleTasksByLane = useMemo(
    () =>
      groupTasksByLaneAndStatus(laneMode, lanes, statuses, visibleTasks, {
        archivedMilestoneIds,
        milestoneEntities,
        archivedMilestones,
      }),
    [laneMode, lanes, statuses, visibleTasks, archivedMilestoneIds, milestoneEntities, archivedMilestones]
  );

  const getTasksForLane = (laneKey: string, status: string): Task[] => {
    const statusMap = visibleTasksByLane.get(laneKey);
    if (!statusMap) {
      return [];
    }
    return statusMap.get(status) ?? [];
  };

  const laneTaskCount = (laneKey: string): number => {
    const statusMap = visibleTasksByLane.get(laneKey);
    if (!statusMap) return 0;
    let count = 0;
    for (const list of statusMap.values()) {
      count += list.length;
    }
    return count;
  };

  const getLaneProgress = (laneKey: string): number => {
    const total = laneTaskCount(laneKey);
    if (total === 0 || !terminalStatus) return 0;
    const done = visibleTasksByLane.get(laneKey)?.get(terminalStatus)?.length ?? 0;
    return Math.round((done / total) * 100);
  };

  // Keep the focused stage and its reset button available even if a move empties the entire lane.
  const visibleLanes = useMemo(() => {
    if (laneMode !== 'milestone') return lanes;
    return lanes.filter(l => laneTaskCount(l.key) > 0 || [...(openGroupsByLane.get(l.key)?.values() ?? [])].some(stage => stage !== null));
  }, [laneMode, lanes, visibleTasksByLane, openGroupsByLane]);

  const availableStatuses = useMemo(() => {
    // Keep the existing board-wide empty-column rule. Empty columns are drop targets while dragging.
    if (!hideEmptyColumns || hiddenColumnsRevealed) return new Set(statuses);
    const laneTasks = Array.from(visibleTasksByLane.values());
    return new Set(statuses.filter((status) => laneTasks.some((lane) => lane.get(status)?.length)));
  }, [hideEmptyColumns, hiddenColumnsRevealed, statuses, visibleTasksByLane]);

  const cancelHiddenColumnsReveal = () => {
    if (revealHiddenColumnsTimer.current !== null) clearTimeout(revealHiddenColumnsTimer.current);
    revealHiddenColumnsTimer.current = null;
  };

  const handleColumnDragStart = ({ status, laneId }: { status: string; laneId?: string | null }) => {
    setDragSourceStatus(status);
    setDragSourceLane(laneId ?? null);
    if (!hideEmptyColumns) return;
    // Adding the hidden columns changes the board layout, and Chromium aborts a native drag whose
    // dragstart handler does that: the card never becomes draggable. React commits this state
    // update synchronously inside the event, so the reveal has to wait for the next task, by which
    // time the browser has committed the drag.
    cancelHiddenColumnsReveal();
    revealHiddenColumnsTimer.current = setTimeout(() => {
      revealHiddenColumnsTimer.current = null;
      setHiddenColumnsRevealed(true);
    }, 0);
  };

  const handleColumnDragEnd = () => {
    cancelHiddenColumnsReveal();
    setDragSourceStatus(null);
    setDragSourceLane(null);
    setHiddenColumnsRevealed(false);
  };

  useEffect(() => cancelHiddenColumnsReveal, []);

  // Only show lane headers when multiple lanes exist
  const shouldShowLaneHeaders = useMemo(() => {
    if (laneMode !== 'milestone') return false;
    return visibleLanes.length > 1;
  }, [laneMode, visibleLanes]);

  // Only a lane header opens a collapsed lane, so a lane shown without one, the only lane left, is always open.
  const isLaneCollapsed = (laneKey: string): boolean =>
    shouldShowLaneHeaders && (collapsedLanes[laneKey] ?? false);

  const toggleLaneCollapse = (laneKey: string) => {
    setCollapsedLanes(prev => ({
      ...prev,
      [laneKey]: !prev[laneKey],
    }));
  };

  const setGroupView = (laneKey: string, groupTitle: string, status?: string | null) => {
    setOpenGroupsByLane((previous) => {
      const next = new Map(previous);
      const laneStages = new Map(previous.get(laneKey));
      if (status === undefined) laneStages.delete(groupTitle);
      else laneStages.set(groupTitle, status);
      if (laneStages.size > 0) next.set(laneKey, laneStages);
      else next.delete(laneKey);
      return next;
    });
  };

  useEffect(() => {
    setOpenGroupsByLane((previous) => {
      const groups = new Map((boardStatusGroups ?? []).map((group) => [group.title, group.stages]));
      let changed = false;
      const next = new Map<string, Map<string, string | null>>();
      for (const [lane, open] of previous) {
        const valid = new Map<string, string | null>();
        for (const [title, status] of open) {
          const stages = groups.get(title);
          if (!stages) { changed = true; continue; }
          const selected = stages.some(stage => stage.status === status) ? status : null;
          if (selected !== status) changed = true;
          valid.set(title, selected);
        }
        if (valid.size > 0) next.set(lane, valid);
      }
      return changed ? next : previous;
    });
  }, [boardStatusGroups]);

  // A card hidden by a filter or a collapsed lane is no longer part of what the user sees, so it
  // must not ride along in a batch move. Pruning here keeps the selection equal to the visible cards.
  useEffect(() => {
    if (!canWrite) return;
    const visibleIds = new Set(visibleTasks.map((task) => task.id));
    for (const [laneKey, statusMap] of visibleTasksByLane) {
      if (isLaneCollapsed(laneKey)) {
        for (const laneTasks of statusMap.values()) for (const task of laneTasks) visibleIds.delete(task.id);
        continue;
      }
      const openGroups = openGroupsByLane.get(laneKey);
      if (!openGroups) continue;
      for (const { group } of columns) {
        const selectedStatus = group && openGroups.get(group.title);
        if (!group || !selectedStatus || !group.stages.some(stage => stage.status === selectedStatus)) continue;
        for (const stage of group.stages) {
          if (stage.status === selectedStatus) continue;
          for (const task of statusMap.get(stage.status) ?? []) visibleIds.delete(task.id);
        }
      }
    }
    setSelectedTaskIds((previous) => {
      const next = previous.filter((taskId) => visibleIds.has(taskId));
      return next.length === previous.length ? previous : next;
    });
    setSelectionAnchorId((previous) => (previous && visibleIds.has(previous) ? previous : null));
    // biome-ignore lint/correctness/useExhaustiveDependencies: isLaneCollapsed is a plain render-scope helper; its inputs are listed.
  }, [canWrite, visibleTasks, visibleTasksByLane, collapsedLanes, shouldShowLaneHeaders, openGroupsByLane, columns]);

  const handleQuickCreateTask = async (status: string, title: string, targetMilestone?: string | null, projectKey?: string) => {
    setUpdateError(null);
    try {
      await apiClient.createTask({
        title,
        status,
        assignee: [],
        labels: [],
        dependencies: [],
        ...(projectKey ? { projectKey } : {}),
        ...(targetMilestone ? { milestone: targetMilestone } : {}),
      });
      await onRefreshData?.();
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : t('tasks.failedToLoad'));
      throw err;
    }
  };

  const columnActions = canWrite ? {
    onTaskReorder: handleTaskReorder,
    onAppendTask: appendTaskToColumn,
    dragSourceStatus,
    dragSourceLane,
    onDragStart: handleColumnDragStart,
    onDragEnd: handleColumnDragEnd,
    selectedTaskIds,
    selectionAnchorId,
    onToggleTaskSelection: toggleTaskSelection,
    onSelectTaskRange: selectTaskRange,
    onBatchMove: handleBatchMove,
    isSelectionDragging,
    onSelectionDragChange: setIsSelectionDragging,
    onQuickCreateTask: allowQuickCreate ? handleQuickCreateTask : undefined,
  } : undefined;

  // Stretch the drop targets to the tallest column in this lane, not to the viewport height.
  const renderColumns = (laneKey: string, targetMilestone?: string | null) => {
    const renderStatus = (
      status: string,
      stageHeading?: React.ComponentProps<typeof TaskColumn>['stageHeading'],
      hidden = false,
    ) => (
      <TaskColumn
        key={status}
        status={status}
        stageHeading={stageHeading}
        hidden={hidden}
        statuses={statuses}
        tasks={getTasksForLane(laneKey, status)}
        sortMode={columnSorts?.get(status)}
        onChangeSort={canWrite && copyKey ? (mode) => changeColumnSort(status, mode) : undefined}
        onOpenTask={onOpenTask}
        nesting={nesting}
        subtaskLevels={subtaskLevels}
        laneId={laneKey}
        targetMilestone={targetMilestone}
        priorityOrder={availablePriorities}
        dateFormat={dateFormat}
        onCleanup={status === terminalStatus ? onCleanup : undefined}
        {...columnActions}
      />
    );

    return (
      <div className="grid grow grid-flow-col content-start items-stretch gap-3 overflow-x-auto pb-3 auto-cols-[minmax(13rem,1fr)] sm:auto-cols-[minmax(15rem,1fr)] lg:auto-cols-[minmax(16.5rem,1fr)]">
        {columns.map(({ status, group }) => {
          if (!group) return availableStatuses.has(status) ? renderStatus(status, undefined, showsNoMatches) : null;

          const focus = openGroupsByLane.get(laneKey)?.get(group.title);
          const expanded = focus !== undefined;
          const selectedStatus = group.stages.some((stage) => stage.status === focus) ? focus : undefined;
          if (selectedStatus === undefined && !group.stages.some(stage => availableStatuses.has(stage.status))) return null;
          const stageTasks = group.stages.map(stage => getTasksForLane(laneKey, stage.status));
          const total = stageTasks.reduce((count, tasks) => count + tasks.length, 0);
          const stages = group.stages.filter((stage) => selectedStatus === undefined || stage.status === selectedStatus);
          const groupLabel = { group: group.title };
          const toggleLabel = t(expanded ? 'board.hideGroupStages' : 'board.showGroupStages', groupLabel);
          const resetLabel = t('board.clearGroupStageFilter', groupLabel);
          return (
            <section
              key={status}
              role="group"
              aria-label={group.title}
              hidden={showsNoMatches && selectedStatus === undefined}
              // Keep the group's width when focusing so neighboring columns do not move.
              style={expanded ? { gridColumnEnd: `span ${group.stages.length}` } : undefined}
              className="flex min-w-0 flex-col gap-2 rounded-panel border border-line-soft bg-surface-2/70 p-2"
            >
              <header className="flex min-h-8 items-center gap-1.5 px-1">
                <button
                  type="button"
                  aria-label={toggleLabel}
                  title={toggleLabel}
                  className={COLUMN_ACTION_BUTTON}
                  aria-expanded={expanded}
                  onClick={() => setGroupView(laneKey, group.title, expanded ? undefined : null)}
                >
                  <ChevronRightIcon className={`size-3.5 transition-transform ${expanded ? 'rotate-90' : ''}`} />
                </button>
                <h3 className="min-w-0 text-[13px] font-semibold text-ink wrap-anywhere">{group.title}</h3>
                <span className="rounded-chip border border-line-soft bg-surface px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none text-ink-3">
                  {total}
                </span>
                {expanded && (
                  <button
                    type="button"
                    aria-label={resetLabel}
                    title={resetLabel}
                    className={`ml-auto ${COLUMN_ACTION_BUTTON}`}
                    disabled={selectedStatus === undefined}
                    onClick={() => setGroupView(laneKey, group.title, null)}
                  ><CloseIcon className="size-3.5" /></button>
                )}
              </header>
              {expanded ? (
                <div
                  className="grid grow items-stretch gap-3"
                  style={{ gridTemplateColumns: `repeat(${stages.length}, minmax(0, 1fr))` }}
                >
                  {stages.map((stage) => {
                    const selected = selectedStatus === stage.status;
                    const filterLabel = t('board.showOnlyStage', { stage: stage.title });
                    return renderStatus(stage.status, {
                      title: stage.title,
                      action: (
                        <button
                          type="button"
                          aria-label={filterLabel}
                          title={selected ? resetLabel : filterLabel}
                          className={COLUMN_ACTION_BUTTON}
                          aria-pressed={selected}
                          onClick={() => setGroupView(laneKey, group.title, selected ? null : stage.status)}
                        >
                          <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
                            <path d="M2.5 3.5h11l-4 4.5v4l-3 1V8z" />
                          </svg>
                        </button>
                      ),
                    });
                  })}
                </div>
              ) : (
                <TaskColumn
                  statuses={statuses}
                  tasks={stageTasks.flat()}
                  nesting={nesting}
                  subtaskLevels={subtaskLevels}
                  laneId={laneKey}
                  priorityOrder={availablePriorities}
                  dateFormat={dateFormat}
                  onOpenTask={onOpenTask}
                  {...columnActions}
                />
              )}
            </section>
          );
        })}
      </div>
    );
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape already clears the selection for keyboard users.
    <div
      hidden={showsNoMatches && ![...openGroupsByLane.values()].some(groups => [...groups.values()].some(stage => stage !== null))}
      className="flex w-full grow flex-col panel-gutter pt-2"
      onClick={(event) => {
        if (selectedTaskIds.length > 0 && event.target === event.currentTarget) clearSelection();
      }}
    >
      {updateError && (
        <div role="alert" className="mb-4 rounded-control bg-blocked-bg px-4 py-3 text-sm text-blocked wrap-anywhere transition-colors duration-200">
          {updateError}
        </div>
      )}
      {selectedTaskIds.length > 0 && (
        <div
          className="mb-3 flex flex-wrap items-center gap-3 rounded-control border border-line bg-surface-2 px-3 py-2"
          role="toolbar"
          aria-label={t('board.taskSelection')}
        >
          <span className="text-sm font-medium text-ink">
            {t('board.selectedCount', { count: selectedTaskIds.length })}
          </span>
          <SelectPopover
            id="batch-move-status"
            label={t('board.moveSelectedTo')}
            value={batchMoveStatus}
            choices={[
              { value: '', label: t('board.moveTo'), dividerAfter: true },
              ...statuses.map((status) => ({ value: status, label: status })),
            ]}
            onChange={setBatchMoveStatus}
            showCaret
            triggerClassName={`inline-flex items-center gap-2 ${SELECTION_CONTROL_CLASS}`}
          />
          <button
            type="button"
            className={SELECTION_CONTROL_CLASS}
            disabled={!batchMoveStatus}
            onClick={() => handleBatchMove(batchMoveStatus)}
          >
            {t('board.move')}
          </button>
          <button type="button" className={SELECTION_CONTROL_CLASS} onClick={clearSelection}>
            {t('board.clearSelection')}
          </button>
        </div>
      )}

      {isLoading ? (
        <BoardLoadingSkeleton columnCount={statuses.length} />
      ) : laneMode === 'milestone' ? (
        <div className="space-y-4 pb-4">
          {visibleLanes.map((lane) => {
            const taskCount = laneTaskCount(lane.key);
            const progress = getLaneProgress(lane.key);
            const isCollapsed = isLaneCollapsed(lane.key);
            const laneLabel = lane.key === DEFAULT_LANE_KEY
              ? t('board.allTasksLane')
              : lane.isNoMilestone
                ? t('board.noMilestoneLane')
                : lane.label;

            return (
              <div key={lane.key} role="group" aria-label={laneLabel} className="overflow-hidden rounded-panel border border-line">
                {/* Lane header inside the box */}
                {shouldShowLaneHeaders && (
                  <button
                    type="button"
                    onClick={() => toggleLaneCollapse(lane.key)}
                    aria-expanded={!isCollapsed}
                    className={`group flex w-full items-center justify-between gap-4 bg-surface-2 px-4 py-2.5 transition-colors duration-200 hover:bg-hover focus-ring ${!isCollapsed ? 'border-b border-line' : ''}`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <svg
                        className={`size-3.5 text-ink-3 transition-transform duration-200 ${isCollapsed ? '' : 'rotate-90'}`}
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                      </svg>
                      <h3 className="truncate text-sm font-semibold text-ink">
                        {laneLabel}
                      </h3>
                      <span className="shrink-0 font-mono text-[11.5px] font-medium text-ink-3">
                        {taskCount}
                      </span>
                    </div>

                    <MilestoneProgress progress={progress} />
                  </button>
                )}

                {/* Lane content - columns */}
                {!isCollapsed && (
                  <div className="p-2 pb-4">
                    {renderColumns(lane.key, lane.milestone ?? null)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : renderColumns(DEFAULT_LANE_KEY)}
    </div>
  );
};

export default Board;
