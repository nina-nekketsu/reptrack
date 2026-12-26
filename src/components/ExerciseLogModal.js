import React, { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import SetTimer from './SetTimer';
import RecordBadges from './RecordBadges';
import VolumeGraph from './VolumeGraph';
import CoachFeedback from './CoachFeedback';
import RestAdvisor from './RestAdvisor';
import Toast from './Toast';
import Dialog from './ui/Dialog';
import { CheckIcon, ClipboardIcon, EmptyIcon, TrashIcon } from './icons';
import { formatBuildId } from '../utils/buildInfo';
import { getMobilityDrill } from '../utils/mobilityVideos';
import {
  calcTotals,
  bestSet,
  deleteSession,
  getBestAllTimeSetRecord,
  getRecords,
  getLogsLoadError,
  getSessionRepFeedback,
  getSessionsAsc,
  getSessionsDesc,
  loadLogs,
  saveLogs,
  upsertSession,
} from '../utils/exerciseHelpers';
import { updateRemoteSession } from '../lib/sync';
import { reportBackgroundFailure } from '../lib/clientDiagnosticsRuntime';
import { getStoredVisibleActiveWorkoutSession } from '../lib/activeWorkoutSession';
import { useAuth } from '../context/AuthContext';
import { useCoach } from '../context/CoachContext';
import { getPreviousSets, isIntensityAllowed } from '../lib/coachEngine';
import { ensureSetIdentity, getSetFingerprint, normalizeSetIdentities } from '../utils/setIdentity';
import {
  deriveExerciseDraftProgress,
  getAnchorContextIndex,
  getAnchorScrollTop,
  getAnchorSetIndex,
} from '../utils/exerciseDraftProgress';
import useOnlineStatus from '../hooks/useOnlineStatus';
import './CoachComponents.css';

const EMPTY_SET_ROW = { reps: '', weight: '', setType: 'normal', done: false };
const DROPSET_CHILD_COUNT = 2;

function reportSessionSyncFailure(error) {
  reportBackgroundFailure(error, { source: 'sync', category: 'unknown' });
}

function createClientSessionId() {
  const random = Math.random().toString(36).slice(2, 10);
  return `client-session-${Date.now().toString(36)}-${random}`;
}

function sessionIdentity(session = {}) {
  const value = session || {};
  return value.clientSessionId || value.remoteId || value.id || value.sessionId || value.date;
}

function normalizeTargetSetCount(value, fallback = 1) {
  const numericValue = Number(value);
  if (Number.isFinite(numericValue) && numericValue >= 1) return Math.floor(numericValue);
  const numericFallback = Number(fallback);
  return Number.isFinite(numericFallback) && numericFallback >= 1
    ? Math.floor(numericFallback)
    : 1;
}

function getSessionTargetSetCount(session, fallback) {
  return normalizeTargetSetCount(session?.targetSetCount, fallback);
}

function getCurrentWorkoutEntrySessions({
  allLogs,
  exerciseId,
  workoutSessionEntryKey,
  allowLegacyWorkoutSessionMatch,
}) {
  const activeWorkoutSession = getStoredVisibleActiveWorkoutSession();
  if (!activeWorkoutSession?.startedAt || !exerciseId) return [];
  const sessionStart = new Date(activeWorkoutSession.startedAt);
  const sessionsDuringWorkout = (allLogs[exerciseId] || [])
    .filter((item) => new Date(item.workoutSessionStartedAt || item.date) >= sessionStart);
  if (!workoutSessionEntryKey) return sessionsDuringWorkout;
  const exactMatches = sessionsDuringWorkout.filter(
    (item) => item.workoutSessionOrderKey === workoutSessionEntryKey
  );
  if (exactMatches.length > 0 || !allowLegacyWorkoutSessionMatch) return exactMatches;
  return sessionsDuringWorkout.filter((item) => !item.workoutSessionOrderKey);
}

export function isDropsetChild(set = {}) {
  return set.dropSetChild === true || set.setType === 'dropset_child';
}

export function roundDropsetWeight(weight) {
  const numericWeight = Number(weight);
  if (!Number.isFinite(numericWeight) || numericWeight <= 0) return '';
  return String(Math.round(numericWeight * 0.7));
}

export function createDropsetChildRows(parentWeight) {
  const children = [];
  let previousWeight = parentWeight;
  for (let i = 0; i < DROPSET_CHILD_COUNT; i += 1) {
    const weight = roundDropsetWeight(previousWeight);
    children.push(ensureSetIdentity({
      reps: '',
      weight,
      setType: 'dropset_child',
      dropSetChild: true,
      done: false,
    }, i));
    previousWeight = weight;
  }
  return children;
}

function emptySetRow({ planned = false, automaticPlaceholder = true } = {}) {
  return ensureSetIdentity({ ...EMPTY_SET_ROW, planned, automaticPlaceholder });
}

export function normalizeSetRow(set = {}, { resetDone = false } = {}) {
  const setType = set.setType || (set.dropSetChild ? 'dropset_child' : 'normal');
  return {
    clientSetId: set.clientSetId,
    setIndex: set.setIndex,
    reps: set.reps?.toString() ?? '',
    weight: set.weight?.toString() ?? '',
    setType,
    ...(setType === 'dropset_child' ? { dropSetChild: true } : {}),
    ...(set.planned === true ? { planned: true } : {}),
    ...(set.automaticPlaceholder === true ? { automaticPlaceholder: true } : {}),
    done: resetDone ? false : Boolean(set.done),
  };
}

export function withTrailingEmptyRow(rows = [], options = {}) {
  const normalized = normalizeSetIdentities(rows.map((row) => normalizeSetRow(row, options)));
  const lastRow = normalized[normalized.length - 1];
  const needsBlankRow = !lastRow || lastRow.reps !== '' || lastRow.weight !== '' || lastRow.setType !== 'normal';
  let result;
  if (needsBlankRow) result = [...normalized, emptySetRow()];
  else if (lastRow.planned === true) result = [...normalized, emptySetRow()];
  else {
    result = [
      ...normalized.slice(0, -1),
      { ...lastRow, planned: false, automaticPlaceholder: true, done: false },
    ];
  }

  const requestedTargetCount = Number(options.targetCount);
  if (!Number.isFinite(requestedTargetCount) || requestedTargetCount < 1) return result;

  const convenienceRow = result[result.length - 1]?.automaticPlaceholder === true
    ? result[result.length - 1]
    : emptySetRow();
  const targetRows = result[result.length - 1]?.automaticPlaceholder === true
    ? result.slice(0, -1)
    : result;
  const currentTargetCount = targetRows.filter((row) => (
    !isDropsetChild(row)
    && row.setType !== 'warmup'
    && (row.planned === true || isMeaningfulSet(row))
  )).length;
  const missingTargetRows = Array.from(
    { length: Math.max(0, Math.floor(requestedTargetCount) - currentTargetCount) },
    () => emptySetRow({ planned: true, automaticPlaceholder: false })
  );
  return [...targetRows, ...missingTargetRows, convenienceRow];
}

export function appendSameAsLastSet(rows = []) {
  const source = [...rows]
    .reverse()
    .find((row) => !isDropsetChild(row) && isMeaningfulSet(row));
  if (!source) return rows;

  const rowsWithoutTrailingBlank = [...rows];
  while (rowsWithoutTrailingBlank.length > 0) {
    const last = rowsWithoutTrailingBlank[rowsWithoutTrailingBlank.length - 1];
    if (last.reps !== '' || last.weight !== '' || last.setType !== 'normal') break;
    rowsWithoutTrailingBlank.pop();
  }

  const copy = ensureSetIdentity({
    reps: source.reps?.toString() ?? '',
    weight: source.weight?.toString() ?? '',
    setType: 'normal',
    planned: true,
    automaticPlaceholder: false,
    done: false,
  });
  return withTrailingEmptyRow([...rowsWithoutTrailingBlank, copy]);
}

function isMeaningfulSet(set = {}) {
  return Number(set.reps) > 0 || Number(set.weight) > 0;
}

export function getSetValidation(set = {}, setNumber = 1) {
  const touched = set.reps !== '' || set.weight !== '';
  if (!touched) return null;
  const reps = Number(set.reps);
  if (set.reps === '' || !Number.isFinite(reps) || reps <= 0) {
    return `Enter reps above 0 for set ${setNumber}`;
  }
  if (set.weight !== '') {
    const weight = Number(set.weight);
    if (!Number.isFinite(weight) || weight < 0) {
      return `Enter a valid weight for set ${setNumber}`;
    }
  }
  return null;
}

function isParentDropset(set = {}) {
  return set.setType === 'dropset' && !isDropsetChild(set);
}

function isWarmupRow(set = {}) {
  return set.setType === 'warmup' || set.warmup === true;
}

function getSetLabel(rows, index) {
  const row = rows[index];
  const fullSetNumber = getLogicalSetNumber(rows, index);
  if (isWarmupRow(row)) return 'W';
  if (!isDropsetChild(row)) return fullSetNumber;
  let childNumber = 1;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!isDropsetChild(rows[i])) break;
    childNumber += 1;
  }
  return `${fullSetNumber}↓${childNumber}`;
}

function getLogicalSetNumber(rows, index) {
  return rows.slice(0, index + 1).filter((set) => !isDropsetChild(set) && !isWarmupRow(set)).length;
}

function getSetGroups(rows = []) {
  const groups = [];
  for (let index = 0; index < rows.length;) {
    const start = index;
    index += 1;
    if (isParentDropset(rows[start])) {
      while (index < rows.length && isDropsetChild(rows[index])) index += 1;
    }
    groups.push({ start, end: index, rows: rows.slice(start, index) });
  }
  return groups;
}

function getMovableSetGroups(rows = []) {
  return getSetGroups(rows).filter((group) => group.rows[0]?.automaticPlaceholder !== true);
}

export function reorderSetGroups(rows = [], sourceIndex, destinationIndex) {
  const groups = getSetGroups(rows);
  const sourceGroupIndex = groups.findIndex((group) => sourceIndex >= group.start && sourceIndex < group.end);
  const destinationGroupIndex = groups.findIndex((group) => destinationIndex >= group.start && destinationIndex < group.end);
  if (sourceGroupIndex < 0 || destinationGroupIndex < 0 || sourceGroupIndex === destinationGroupIndex) return rows;
  if (groups[sourceGroupIndex].rows[0]?.automaticPlaceholder === true
      || groups[destinationGroupIndex].rows[0]?.automaticPlaceholder === true) return rows;
  const nextGroups = [...groups];
  const [moved] = nextGroups.splice(sourceGroupIndex, 1);
  nextGroups.splice(destinationGroupIndex, 0, moved);
  return nextGroups.flatMap((group) => group.rows);
}

function removeDropsetChildrenAfter(rows, parentIndex) {
  const next = [...rows];
  let removeCount = 0;
  for (let i = parentIndex + 1; i < next.length && isDropsetChild(next[i]); i += 1) {
    removeCount += 1;
  }
  if (removeCount > 0) next.splice(parentIndex + 1, removeCount);
  return next;
}

function ensureDropsetChildren(rows, parentIndex) {
  const withoutChildren = removeDropsetChildrenAfter(rows, parentIndex);
  const children = createDropsetChildRows(withoutChildren[parentIndex]?.weight);
  return [
    ...withoutChildren.slice(0, parentIndex + 1),
    ...children,
    ...withoutChildren.slice(parentIndex + 1),
  ];
}

function refreshDropsetChildren(rows, parentIndex) {
  const parent = rows[parentIndex];
  if (!isParentDropset(parent)) return rows;
  const next = [...rows];
  let previousWeight = parent.weight;
  for (let i = parentIndex + 1; i < next.length && isDropsetChild(next[i]); i += 1) {
    if (next[i].reps === '') {
      const weight = roundDropsetWeight(previousWeight);
      next[i] = { ...next[i], weight };
      previousWeight = weight;
    } else {
      previousWeight = next[i].weight;
    }
  }
  return next;
}

export function applySetUpdate(rows, index, field, value) {
  const next = [...rows];
  const current = next[index];
  if (!current) return rows;
  if (field === 'setType') {
    if (isDropsetChild(current)) return rows;
    next[index] = { ...current, setType: value };
    return value === 'dropset'
      ? ensureDropsetChildren(next, index)
      : removeDropsetChildrenAfter(next, index);
  }
  next[index] = { ...current, [field]: value };
  if ((field === 'reps' || field === 'weight') && value !== '') {
    next[index] = { ...next[index], planned: true, automaticPlaceholder: false };
  }
  return field === 'weight' ? refreshDropsetChildren(next, index) : next;
}

/**
 * Full exercise logging modal — used by both Exercises page and ActiveWorkout page.
 *
 * Props:
 *   exercise   — { id, name, muscleGroup, ... }
 *   onClose    — callback when modal is dismissed
 *   onSaved    — callback after a session is saved (receives updated logs)
 *   logs       — current logs object (from parent state)
 */
export default function ExerciseLogModal({
  exercise,
  onClose,
  onSaved,
  logs,
  stayOpenOnSave = false,
  isExerciseDone = false,
  onCompletionChange,
  onDraftProgressChange,
  prescribedSets = null,
  prescribedReps = null,
  initialTab = 'log',
  liveTrainingSheet = false,
  workoutSessionEntryKey = null,
  allowLegacyWorkoutSessionMatch = true,
}) {
  const { user } = useAuth();
  const coach = useCoach();
  const mobilityDrill = getMobilityDrill(exercise);

  const [activeTab, setActiveTab] = useState(initialTab); // 'log' | 'overview'
  const [sets, setSets] = useState([emptySetRow()]);
  const setsRef = useRef(sets);
  setsRef.current = sets;
  const [restStartRequest, setRestStartRequest] = useState(0);
  const [editingSession, setEditingSession] = useState(null);
  const [confirmDeleteSession, setConfirmDeleteSession] = useState(null);
  const [intensity, setIntensity] = useState('moderate');
  const [rir, setRir] = useState('');
  const [lastSavedSet, setLastSavedSet] = useState(null);
  const [lastSavedCoachContext, setLastSavedCoachContext] = useState(null);
  const [savedSetFeedback, setSavedSetFeedback] = useState([]);
  const [comparisonLogs, setComparisonLogs] = useState(() => (
    logs && typeof logs === 'object' ? logs : loadLogs()
  ));
  const [undoRemoval, setUndoRemoval] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [localSaveStatus, setLocalSaveStatus] = useState('');
  const [setReorderAnnouncement, setSetReorderAnnouncement] = useState('');
  const [showExerciseCompleteCue, setShowExerciseCompleteCue] = useState(false);
  const [positioningRevision, setPositioningRevision] = useState(0);
  const [draftInitializedExerciseId, setDraftInitializedExerciseId] = useState(null);
  const isOnline = useOnlineStatus();
  const saveInFlightRef = useRef(false);
  const previousExerciseDoneRef = useRef(isExerciseDone);
  const logScrollRef = useRef(null);
  const weightInputRefs = useRef([]);
  const mountedRef = useRef(true);
  const dialogCloseRef = useRef(null);
  const handleDialogClose = useCallback(() => dialogCloseRef.current?.(), []);
  const lastDraftProgressSignatureRef = useRef('');
  const setDragRef = useRef({ active: false, index: -1, pointerId: null, timer: null });
  const setTouchCleanupRef = useRef(null);
  const [draggedSetId, setDraggedSetId] = useState(null);

  useEffect(() => () => {
    mountedRef.current = false;
    cancelPendingSetLongPress();
    setTouchCleanupRef.current?.();
  }, []);


  useEffect(() => {
    if (!undoRemoval) return undefined;
    const timeoutId = window.setTimeout(() => setUndoRemoval(null), 4000);
    return () => window.clearTimeout(timeoutId);
  }, [undoRemoval]);

  useEffect(() => {
    const becameComplete = !previousExerciseDoneRef.current && isExerciseDone;
    previousExerciseDoneRef.current = isExerciseDone;
    setShowExerciseCompleteCue(becameComplete);
  }, [isExerciseDone]);

  useEffect(() => {
    if (logs && typeof logs === 'object') setComparisonLogs(logs);
  }, [logs]);

  // Coach-related derived data
  const isCoachActive = coach.isOnboarded && coach.coachActive;
  const previousSets = useMemo(
    () => exercise?.id ? getPreviousSets(exercise.id) : [],
    [exercise?.id]
  );

  // When opening an exercise, pre-populate sets if already logged in the current active workout session
  useEffect(() => {
    setDraftInitializedExerciseId(null);
    setActiveTab('log');
    setEditingSession(null);
    setSavedSetFeedback([]);
    setLastSavedCoachContext(null);
    setLocalSaveStatus('');
    cancelPendingSetLongPress();
    setDraggedSetId(null);
    setSetReorderAnnouncement('');

    // Check if this exercise was already logged during the current active workout session
    let initialSets = [emptySetRow()];
    let foundCurrentSession = false;
    try {
      const currentLogs = loadLogs();
      setComparisonLogs(currentLogs);
      const exerciseSessions = exercise?.id ? (currentLogs[exercise.id] || []) : [];
      const sessionsNewestFirst = [...exerciseSessions]
        .sort((a, b) => new Date(b.date) - new Date(a.date));
      const activeWorkoutSession = getStoredVisibleActiveWorkoutSession();
      if (activeWorkoutSession && exercise?.id) {
        const sessionStart = activeWorkoutSession.startedAt
          ? new Date(activeWorkoutSession.startedAt)
          : null;
        if (sessionStart) {

          // Find sessions logged after the workout started (most recent first)
          const sessionsDuringWorkout = getCurrentWorkoutEntrySessions({
            allLogs: currentLogs,
            exerciseId: exercise.id,
            workoutSessionEntryKey,
            allowLegacyWorkoutSessionMatch,
          })
            .sort((a, b) => new Date(b.date) - new Date(a.date));
          if (sessionsDuringWorkout.length > 0) {
            // Reopen the current workout's latest log in edit mode so saving
            // updates it instead of duplicating volume and remote rows.
            const latestSession = sessionsDuringWorkout[0];
            foundCurrentSession = true;
            initialSets = withTrailingEmptyRow(latestSession.sets || [], {
              targetCount: getSessionTargetSetCount(latestSession, prescribedSets),
            });
            setEditingSession({ ...latestSession });
            setSavedSetFeedback(getSessionRepFeedback(currentLogs, exercise.id, latestSession));
          }
        }
      }

      if (!foundCurrentSession && exerciseSessions.length > 0) {
        const latestPrevious = sessionsNewestFirst[0];
        initialSets = withTrailingEmptyRow(latestPrevious.sets || [], {
          resetDone: true,
          targetCount: getSessionTargetSetCount(latestPrevious, prescribedSets),
        });
      }
    } catch (e) {
      // Fall back to empty row if anything goes wrong
    }

    const hasPrefilledValues = initialSets.some((set) => isMeaningfulSet(set));
    if (!foundCurrentSession && !hasPrefilledValues && Number(prescribedSets) > 0) {
      initialSets = Array.from(
        { length: Number(prescribedSets) },
        () => emptySetRow({ planned: true, automaticPlaceholder: false })
      );
    }

    setSets(initialSets);
    setDraftInitializedExerciseId(exercise?.id || null);
    setPositioningRevision((revision) => revision + 1);
  }, [exercise?.id, prescribedSets, workoutSessionEntryKey, allowLegacyWorkoutSessionMatch]);

  useEffect(() => {
    if (!onDraftProgressChange || draftInitializedExerciseId !== exercise?.id) return;
    const progress = deriveExerciseDraftProgress({
      exerciseId: exercise.id,
      rows: sets,
      prescribedSets,
    });
    const signature = [
      progress.exerciseId,
      progress.completedPrimarySets,
      progress.targetPrimarySets,
      progress.meaningfulPrimarySets,
      progress.isExplicitlyComplete,
    ].join(':');
    if (lastDraftProgressSignatureRef.current === signature) return;
    lastDraftProgressSignatureRef.current = signature;
    onDraftProgressChange(progress);
  }, [draftInitializedExerciseId, exercise?.id, onDraftProgressChange, prescribedSets, sets]);

  const anchorSetIndex = getAnchorSetIndex(sets);
  const bestRecordHelpers = useMemo(() => sets.map((set, index) => {
    if (isWarmupRow(set) || isDropsetChild(set)) return null;
    const query = {
      logs: comparisonLogs,
      exerciseId: exercise.id,
      logicalSetNumber: getLogicalSetNumber(sets, index),
    };
    const record = getBestAllTimeSetRecord(query);
    const weight = set.weight ?? '';
    const recordAtWeight = getBestAllTimeSetRecord({ ...query, atWeight: weight });
    return {
      atWeight: weight === '' || !Number.isFinite(Number(weight))
        ? 'Enter a weight'
        : `At ${Number(weight)} kg: ${recordAtWeight ? `${recordAtWeight.reps} reps` : 'none yet'}`,
      allTime: record
        ? `Best: ${record.reps} reps · ${record.weight} kg`
        : 'No saved best yet',
    };
  }), [sets, comparisonLogs, exercise.id]);

  useEffect(() => {
    if (positioningRevision === 0) return undefined;
    const frameId = window.requestAnimationFrame(() => {
      const container = logScrollRef.current;
      if (!container) return;
      // Mobility opens on its dose and instructions, not on the first logging row.
      // This runs only on initialization; manual scrolling and row edits stay untouched.
      if (mobilityDrill) {
        container.scrollTop = 0;
        container.scrollTo({ top: 0, behavior: 'auto' });
        return;
      }
      const anchorRow = container.querySelector('[data-anchor-set="true"]');
      if (!anchorRow) return;
      const contextIndex = getAnchorContextIndex(sets, anchorSetIndex);
      const contextRow = contextIndex >= 0
        ? container.querySelector(`[data-set-index="${contextIndex}"]`)
        : null;
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
      const containerTop = container.getBoundingClientRect().top;
      const scrollContentOffset = (row) => (
        row.getBoundingClientRect().top - containerTop + container.scrollTop
      );
      const targetTop = getAnchorScrollTop({
        anchorOffsetTop: scrollContentOffset(anchorRow),
        anchorHeight: anchorRow.offsetHeight,
        contextOffsetTop: contextRow ? scrollContentOffset(contextRow) : undefined,
        containerHeight: container.clientHeight,
      });
      if (anchorSetIndex === 0 && contextIndex < 0) {
        container.scrollTop = targetTop;
      }
      container.scrollTo({
        top: targetTop,
        behavior: reducedMotion ? 'auto' : 'smooth',
      });
    });
    return () => window.cancelAnimationFrame(frameId);
  // Position only after an open/reopen initialization, never after row edits or manual scrolling.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positioningRevision]);

  const editingDateLabel = editingSession
    ? new Date(editingSession.date).toLocaleDateString(undefined, {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : null;

  function updateSet(index, field, value) {
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    setSets((prev) => applySetUpdate(prev, index, field, value));
  }

  function toggleSetDone(index) {
    const current = setsRef.current[index];
    if (!current) return;
    const completing = !current.done;
    const next = applySetUpdate(setsRef.current, index, 'done', completing);
    setsRef.current = next;
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    setSets(next);
    if (completing && liveTrainingSheet) setRestStartRequest((request) => request + 1);
  }

  function stepSetValue(index, field, delta) {
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    setSets((prev) => {
      const rawValue = prev[index]?.[field];
      if ((rawValue === '' || rawValue === null || rawValue === undefined) && delta < 0) return prev;
      const current = Number(rawValue) || 0;
      const stepped = Math.max(0, current + delta);
      const value = String(Number(stepped.toFixed(field === 'weight' ? 2 : 0)));
      return applySetUpdate(prev, index, field, value);
    });
  }

  function moveSetTo(index, destination) {
    const currentSets = setsRef.current;
    const movedId = currentSets[index]?.clientSetId;
    const next = reorderSetGroups(currentSets, index, destination);
    if (next === currentSets) return -1;
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    setsRef.current = next;
    setSets(next);
    const groups = getMovableSetGroups(next);
    const position = groups.findIndex((group) => group.rows.some((row) => row.clientSetId === movedId));
    setSetReorderAnnouncement(`Set moved to position ${position + 1} of ${groups.length}`);
    return next.findIndex((row) => row.clientSetId === movedId);
  }

  function moveSet(index, direction) {
    const groups = getMovableSetGroups(sets);
    const sourceGroupIndex = groups.findIndex((group) => index >= group.start && index < group.end);
    const destinationGroup = groups[sourceGroupIndex + direction];
    if (!destinationGroup) return;
    moveSetTo(index, destinationGroup.start);
  }

  function cancelPendingSetLongPress() {
    if (setDragRef.current.timer) clearTimeout(setDragRef.current.timer);
    setDragRef.current.timer = null;
  }

  function handleSetPointerDown(event, index, setId) {
    if (event.pointerType === 'touch') return;
    if ((event.button ?? 0) !== 0) return;
    cancelPendingSetLongPress();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragRef.current = {
      active: false,
      index,
      setId,
      pointerId: event.pointerId,
      captureTarget: event.currentTarget,
      startX: event.clientX,
      startY: event.clientY,
      timer: setTimeout(() => {
        setDragRef.current.active = true;
        setDraggedSetId(setId);
      }, 450),
    };
  }

  function handleSetPointerMove(event) {
    const drag = setDragRef.current;
    if (drag.pointerId != null && event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (Number.isFinite(moved) && moved > 8) cancelPendingSetLongPress();
      return;
    }
    event.preventDefault();
    autoScrollSetList(event.clientY);
    const target = document.elementFromPoint?.(event.clientX, event.clientY)
      ?.closest('[data-set-index]');
    const destination = Number(target?.dataset.setIndex);
    const sourceIndex = setsRef.current.findIndex((row) => row.clientSetId === drag.setId);
    if (sourceIndex < 0 || !Number.isInteger(destination) || destination === sourceIndex) return;
    const movedIndex = moveSetTo(sourceIndex, destination);
    if (movedIndex >= 0) drag.index = movedIndex;
  }

  function handleSetPointerEnd() {
    const drag = setDragRef.current;
    cancelPendingSetLongPress();
    setTouchCleanupRef.current?.();
    setTouchCleanupRef.current = null;
    if (drag.captureTarget?.hasPointerCapture?.(drag.pointerId)) {
      drag.captureTarget.releasePointerCapture?.(drag.pointerId);
    }
    setDragRef.current.active = false;
    setDragRef.current.index = -1;
    setDragRef.current.setId = null;
    setDragRef.current.pointerId = null;
    setDragRef.current.captureTarget = null;
    setDraggedSetId(null);
  }

  function autoScrollSetList(clientY) {
    const scroller = logScrollRef.current;
    if (!scroller) return;
    const bounds = scroller.getBoundingClientRect();
    const edge = 48;
    if (clientY < bounds.top + edge) scroller.scrollTop -= 18;
    else if (clientY > bounds.bottom - edge) scroller.scrollTop += 18;
  }

  function handleNativeSetTouchMove(event) {
    const drag = setDragRef.current;
    const touch = Array.from(event.touches || []).find((item) => item.identifier === drag.touchId);
    if (!touch) return;
    if (!drag.active) {
      const moved = Math.hypot(touch.clientX - drag.startX, touch.clientY - drag.startY);
      if (Number.isFinite(moved) && moved > 8) handleSetPointerEnd();
      return;
    }
    event.preventDefault();
    autoScrollSetList(touch.clientY);
    const target = document.elementFromPoint?.(touch.clientX, touch.clientY)
      ?.closest('[data-set-index]');
    const destination = Number(target?.dataset.setIndex);
    const sourceIndex = setsRef.current.findIndex((row) => row.clientSetId === drag.setId);
    if (sourceIndex < 0 || !Number.isInteger(destination) || destination === sourceIndex) return;
    const movedIndex = moveSetTo(sourceIndex, destination);
    if (movedIndex >= 0) drag.index = movedIndex;
  }

  function handleSetTouchStart(event, index, setId) {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    handleSetPointerEnd();
    const onMove = (nativeEvent) => handleNativeSetTouchMove(nativeEvent);
    const onEnd = () => handleSetPointerEnd();
    const cleanup = () => {
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
    };
    setTouchCleanupRef.current = cleanup;
    setDragRef.current = {
      active: false,
      index,
      setId,
      touchId: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      timer: setTimeout(() => {
        setDragRef.current.active = true;
        setDraggedSetId(setId);
      }, 450),
    };
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd);
    document.addEventListener('touchcancel', onEnd);
  }

  function addSet() {
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    setSets((prev) => {
      const next = [...prev];
      const placeholderIndex = next.findIndex((row) => row.automaticPlaceholder === true);
      if (placeholderIndex >= 0) {
        next[placeholderIndex] = {
          ...next[placeholderIndex],
          planned: true,
          automaticPlaceholder: false,
        };
      } else {
        next.push(emptySetRow({ planned: true, automaticPlaceholder: false }));
      }
      return [...next, emptySetRow()];
    });
  }

  function addSameAsLastSet() {
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    setSets((prev) => appendSameAsLastSet(prev));
  }

  function removeSet(index) {
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    const target = sets[index];
    if (!target) return;
    let endIndex = index + 1;
    if (isParentDropset(target)) {
      while (endIndex < sets.length && isDropsetChild(sets[endIndex])) endIndex += 1;
    }
    const removedRows = sets.slice(index, endIndex);
    const next = [...sets.slice(0, index), ...sets.slice(endIndex)];
    setSets(next.length > 0 ? next : [emptySetRow()]);
    setUndoRemoval({ index, rows: removedRows });
  }

  function undoRemoveSet() {
    if (!undoRemoval) return;
    setLocalSaveStatus('');
    setSets((current) => {
      const insertionIndex = Math.min(undoRemoval.index, current.length);
      return [
        ...current.slice(0, insertionIndex),
        ...undoRemoval.rows,
        ...current.slice(insertionIndex),
      ];
    });
    setUndoRemoval(null);
  }

  function scrollToTop() {
    logScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function closeModal() {
    cancelPendingSetLongPress();
    setDraggedSetId(null);
    setEditingSession(null);
    setSets([emptySetRow()]);
    setActiveTab('log');
    setSavedSetFeedback([]);
    setLastSavedCoachContext(null);
    setLocalSaveStatus('');
    setSetReorderAnnouncement('');
    onClose();
  }
  dialogCloseRef.current = confirmDeleteSession ? handleCancelDelete : closeModal;

  function handleBackToLog() {
    setActiveTab('log');
    scrollToTop();
  }

  function handleEditSession(session) {
    const normalizedSets = withTrailingEmptyRow(session.sets || [], {
      targetCount: getSessionTargetSetCount(session, prescribedSets),
    });
    setSets(normalizedSets);
    setEditingSession({ ...session });
    setSavedSetFeedback(getSessionRepFeedback(logs, exercise.id, session));
    setLocalSaveStatus('');
    setActiveTab('log');
    scrollToTop();
  }

  function handleLogAsNewSession() {
    const targetSetCount = getSessionTargetSetCount(editingSession, prescribedSets);
    setEditingSession(null);
    setSets(Array.from(
      { length: targetSetCount },
      () => emptySetRow({ planned: true, automaticPlaceholder: false })
    ));
    setSavedSetFeedback([]);
    setLocalSaveStatus('');
    scrollToTop();
  }

  function handleRequestDelete(session) {
    setConfirmDeleteSession(session);
  }

  function handleCancelDelete() {
    setConfirmDeleteSession(null);
  }

  function handleConfirmDelete() {
    if (!confirmDeleteSession) return;
    const updatedLogs = deleteSession(exercise.id, confirmDeleteSession, user?.id);
    setComparisonLogs(updatedLogs);
    setConfirmDeleteSession(null);
    if (sessionIdentity(editingSession) === sessionIdentity(confirmDeleteSession)) {
      setEditingSession(null);
      setSets([emptySetRow()]);
    }
    window.dispatchEvent(new Event('exerciseLogged'));
    if (onSaved) onSaved(updatedLogs);
    if (onCompletionChange) {
      const latestRemaining = getCurrentWorkoutEntrySessions({
        allLogs: updatedLogs,
        exerciseId: exercise.id,
        workoutSessionEntryKey,
        allowLegacyWorkoutSessionMatch,
      })
        .sort((a, b) => new Date(b.date) - new Date(a.date))[0];
      const remainingProgress = latestRemaining
        ? deriveExerciseDraftProgress({
            exerciseId: exercise.id,
            rows: latestRemaining.sets || [],
            prescribedSets: getSessionTargetSetCount(latestRemaining, prescribedSets),
          })
        : null;
      onCompletionChange(Boolean(remainingProgress?.isExplicitlyComplete));
    }
  }

  async function saveSession() {
    if (saveInFlightRef.current) return;
    if (sets.some((set, index) => getSetValidation(set, index + 1))) return;
    const validSets = sets.filter((s) => s.reps !== '' || s.weight !== '');
    if (validSets.length === 0) return;

    // React state is not synchronous. Claim this mutation before any local write,
    // await, or rerender so pointer/keyboard repeats in the same frame are inert.
    saveInFlightRef.current = true;
    setIsSaving(true);

    // Preserve stable set identity across local edits, remote upserts, and coach messages.
    const enrichedSets = normalizeSetIdentities(validSets).map((set, index) => {
      const identified = ensureSetIdentity({ ...set, setIndex: index }, index);
      const enriched = isCoachActive
        ? { ...identified, intensity, rir: rir !== '' ? Number(rir) : undefined }
        : identified;
      return { ...enriched, setFingerprint: getSetFingerprint(enriched) };
    });

    const best = bestSet(enrichedSets);
    const activeWorkoutSession = getStoredVisibleActiveWorkoutSession();
    const targetSetCount = normalizeTargetSetCount(draftProgress.targetPrimarySets, prescribedSets);
    const baseSession = {
      sets: enrichedSets,
      bestSet: best,
      targetSetCount,
      ...calcTotals(enrichedSets),
      ...(activeWorkoutSession?.startedAt
        ? { workoutSessionStartedAt: activeWorkoutSession.startedAt }
        : {}),
      ...(workoutSessionEntryKey ? { workoutSessionOrderKey: workoutSessionEntryKey } : {}),
    };

    // Track last saved set for coach feedback
    if (isCoachActive && enrichedSets.length > 0) {
      setLastSavedSet(enrichedSets[enrichedSets.length - 1]);
    }

    const currentLogs = loadLogs();
    const existingSessions = currentLogs[exercise.id] || [];
    let updatedLogs;
    let persistedSession;

    if (editingSession) {
      persistedSession = {
        ...editingSession,
        ...baseSession,
        date: editingSession.date,
      };
      updatedLogs = {
        ...currentLogs,
        [exercise.id]: existingSessions.map((session) =>
          sessionIdentity(session) === sessionIdentity(editingSession) ? persistedSession : session
        ),
      };
    } else {
      persistedSession = {
        date: new Date().toISOString(),
        clientSessionId: createClientSessionId(),
        ...baseSession,
      };
      updatedLogs = {
        ...currentLogs,
        [exercise.id]: [...existingSessions, persistedSession],
      };
    }
    const persistedStableIdentity = sessionIdentity(persistedSession);

    // Local-first: make the completed set/session durable before waiting on the network.
    if (!saveLogs(updatedLogs)) {
      saveInFlightRef.current = false;
      setIsSaving(false);
      setLocalSaveStatus("Couldn't save on this device. Try again.");
      return;
    }
    setComparisonLogs(updatedLogs);
    window.dispatchEvent(new Event('exerciseLogged'));
    if (onSaved) onSaved(updatedLogs);
    const completedAfterSave = draftProgress.completedPrimarySets >= targetSetCount;
    // ActiveWorkout owns the completion handoff announcement. Keep durability
    // feedback for non-completing saves so assistive technology hears one event.
    setLocalSaveStatus(onCompletionChange && completedAfterSave ? '' : 'Saved on this device');
    if (onCompletionChange) onCompletionChange(completedAfterSave);

    const syncPromise = user
      ? persistedSession.remoteId
        ? updateRemoteSession(persistedSession.remoteId, exercise.id, persistedSession, user.id)
        : upsertSession(exercise.id, persistedSession, user.id)
      : null;

    const setCoachContextForSession = (exerciseLogId) => {
      if (!mountedRef.current || !exerciseLogId || persistedSession.sets.length === 0) return;
      const setIndex = persistedSession.sets.length - 1;
      const lastSet = persistedSession.sets[setIndex];
      setLastSavedCoachContext({
        exerciseLogId,
        exerciseId: exercise.id,
        setIndex,
        clientSetId: lastSet?.clientSetId,
        setFingerprint: lastSet?.setFingerprint || getSetFingerprint(lastSet),
        localStartedAt: persistedSession.workoutSessionStartedAt || persistedSession.date,
      });
    };

    setCoachContextForSession(persistedSession.remoteId);

    const persistReturnedRemoteId = (remoteId) => {
      if (persistedSession.remoteId || typeof remoteId !== 'string' || !remoteId) {
        return false;
      }
      const latestLogs = loadLogs();
      const latestSessions = latestLogs[exercise.id] || [];
      let targetIndex = -1;
      let targetTimestamp = Number.NEGATIVE_INFINITY;
      latestSessions.forEach((session, index) => {
        if (sessionIdentity(session) !== persistedStableIdentity) return;
        const timestamp = new Date(session.date).getTime();
        const comparableTimestamp = Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
        if (comparableTimestamp >= targetTimestamp) {
          targetTimestamp = comparableTimestamp;
          targetIndex = index;
        }
      });
      if (targetIndex < 0) return false;
      persistedSession = { ...persistedSession, remoteId };
      updatedLogs = {
        ...latestLogs,
        [exercise.id]: latestSessions.map((session, index) =>
          index === targetIndex ? { ...session, remoteId } : session
        ),
      };
      saveLogs(updatedLogs);
      window.dispatchEvent(new Event('exerciseLogged'));
      setCoachContextForSession(remoteId);
      return true;
    };

    if (stayOpenOnSave) {
      // Commit the local UI state immediately. Remote latency must not rehydrate over
      // edits the user makes while the insert is in flight.
      setEditingSession({ ...persistedSession });
      setSets(withTrailingEmptyRow(persistedSession.sets, {
        targetCount: persistedSession.targetSetCount,
      }));
      setSavedSetFeedback(getSessionRepFeedback(updatedLogs, exercise.id, persistedSession));
      setActiveTab('log');
      scrollToTop();

      if (syncPromise) {
        try {
          const remoteResult = await syncPromise;
          const attachedRemoteId = persistReturnedRemoteId(remoteResult);
          if (attachedRemoteId && mountedRef.current) {
            setEditingSession((current) =>
              sessionIdentity(current) === persistedStableIdentity
                ? { ...current, remoteId: persistedSession.remoteId }
                : current
            );
            if (onSaved) onSaved(updatedLogs);
          }
        } catch (err) {
          reportSessionSyncFailure(err);
        } finally {
          saveInFlightRef.current = false;
          if (mountedRef.current) setIsSaving(false);
        }
      } else {
        // Keep the synchronous guard through the current task, then allow the
        // next deliberate save when there is no remote operation to await.
        Promise.resolve().then(() => {
          saveInFlightRef.current = false;
          if (mountedRef.current) setIsSaving(false);
        });
      }
      return;
    }

    if (syncPromise) {
      syncPromise
        .then((remoteResult) => persistReturnedRemoteId(remoteResult))
        .catch(reportSessionSyncFailure);
    }
    closeModal();
  }

  // ── Derived data for Overview tab ──
  const logsResolved = logs !== undefined && logs !== null;
  const safeLogs = logsResolved && typeof logs === 'object' ? logs : {};
  const rawExerciseHistory = logsResolved ? safeLogs[exercise.id] : undefined;
  const graphHistoryError = getLogsLoadError() || (logsResolved && rawExerciseHistory !== undefined && !Array.isArray(rawExerciseHistory)
    ? 'invalid-history'
    : null);
  const sessionsDesc = graphHistoryError ? [] : getSessionsDesc(safeLogs, exercise.id);
  const sessionsAsc = graphHistoryError ? [] : getSessionsAsc(safeLogs, exercise.id);
  const hasHistory = sessionsDesc.length > 0;
  const records = getRecords(sessionsDesc);
  const liveTotals = calcTotals(sets);
  const movableSetGroups = getMovableSetGroups(sets);
  const draftProgress = deriveExerciseDraftProgress({
    exerciseId: exercise.id,
    rows: sets,
    prescribedSets,
  });
  const completedSetCount = draftProgress.completedPrimarySets;
  const completionTarget = Math.max(1, draftProgress.targetPrimarySets);

  const lastSession = sessionsDesc[0] || null;
  const last5 = sessionsDesc.slice(0, 5);

  return (
    <>
      <Dialog
        open
        onClose={handleDialogClose}
        title={exercise.name}
        className="modal-overlay"
        panelClassName={`modal modal--log${liveTrainingSheet ? ' modal--live-training' : ''}`}
        labelledBy="exercise-log-title"
        renderHeader={false}
      >
        <div className="log-sticky-top">
          <div id="log-timer-top" className="log-timer-zone">
            <div className="log-header-text">
              <div className="log-header-title-row">
                <h3 className="modal-title" id="exercise-log-title">{exercise.name}</h3>
                {mobilityDrill && (
                  <a
                    className="mobility-video-link"
                    href={mobilityDrill.videoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Watch ${exercise.name} on YouTube (opens in a new tab)`}
                  >
                    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                    <span>Video</span>
                  </a>
                )}
                <span className="build-id-tag build-id-tag--modal">{formatBuildId()}</span>
              </div>
              <p className="modal-sub">{exercise.muscleGroup} · Log your sets</p>

            </div>

            <SetTimer exerciseId={exercise.id} restStartRequest={restStartRequest} />
          </div>
          <div className="log-tabs-wrapper">
            <div className="log-tabs" role="tablist" aria-label="Exercise tabs">
              <button
                type="button"
                className={`log-tab ${activeTab === 'log' ? 'active' : ''}`}
                onClick={() => setActiveTab('log')}
                role="tab"
                aria-selected={activeTab === 'log'}
              >
                Log
              </button>
              <button
                type="button"
                className={`log-tab ${activeTab === 'overview' ? 'active' : ''}`}
                onClick={() => setActiveTab('overview')}
                role="tab"
                aria-selected={activeTab === 'overview'}
              >
                Overview
              </button>
            </div>
          </div>
        </div>

        <div
          className="log-scroll-body"
          ref={logScrollRef}
          onPointerMove={handleSetPointerMove}
          onPointerUp={handleSetPointerEnd}
          onPointerCancel={handleSetPointerEnd}
        >
              {mobilityDrill && (
                <div className="mobility-drill-guide">
                  <p><strong>{mobilityDrill.dose}</strong> · {mobilityDrill.cue}</p>
                  <p>{mobilityDrill.logging}</p>
                  {mobilityDrill.progression && <p>{mobilityDrill.progression}</p>}
                </div>
              )}
          {activeTab === 'log' ? (
            <>
              <div className="modal-divider" />

              {editingSession && (
                <div className="editing-banner">
                  <span>Editing session: {editingDateLabel}</span>
                  <button type="button" className="editing-banner__new" onClick={handleLogAsNewSession}>
                    Log as new session
                  </button>
                </div>
              )}

              <div className="sets-header">
                <span>Set</span>
                <span>Reps</span>
                <span>Weight (kg)</span>
                <span>Type</span>
                <span className="sets-header__icon" aria-label="Done"><CheckIcon /></span>
                <span></span>
              </div>

              {movableSetGroups.length > 1 && (
                <p className="set-reorder-hint">Hold a set number, then drag to move it.</p>
              )}

              {setReorderAnnouncement && (
                <p className="sr-only" role="status" aria-live="polite">
                  {setReorderAnnouncement}
                </p>
              )}

              {sets.map((s, i) => {
                const feedback = savedSetFeedback[i] || null;
                const feedbackId = feedback ? `set-feedback-${i}` : undefined;
                const childRow = isDropsetChild(s);
                const meaningful = isMeaningfulSet(s);
                const validation = getSetValidation(s, i + 1);
                const validationId = validation ? `set-validation-${i}` : undefined;
                const describedBy = [feedbackId, validationId].filter(Boolean).join(' ') || undefined;
                const reorderPosition = movableSetGroups.findIndex((group) => i >= group.start && i < group.end);
                return (
                  <React.Fragment key={s.clientSetId || i}>
                    <div
                      className={`set-row ${s.done ? 'set-row--checked' : ''} ${feedback ? `set-row--${feedback.state}` : ''} ${isWarmupRow(s) ? 'set-row--warmup' : ''} ${isParentDropset(s) ? 'set-row--dropset' : ''} ${childRow ? 'set-row--dropset-child' : ''} ${draggedSetId === s.clientSetId ? 'set-row--dragging' : ''}`}
                      data-set-id={s.clientSetId}
                      data-set-index={i}
                      data-anchor-set={i === anchorSetIndex ? 'true' : undefined}
                    >
                      {childRow ? (
                        <span className="set-num set-num--dropset-child" aria-hidden="true">
                          {getSetLabel(sets, i)}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="set-num set-reorder-handle"
                          aria-keyshortcuts="ArrowUp ArrowDown"
                          aria-label={`Reorder set ${getSetLabel(sets, i)}. Position ${Math.max(1, reorderPosition + 1)} of ${Math.max(1, movableSetGroups.length)}. Hold and drag, or use Arrow Up and Arrow Down.`}
                          disabled={reorderPosition < 0 || movableSetGroups.length < 2}
                          onPointerDown={(event) => handleSetPointerDown(event, i, s.clientSetId)}
                          onTouchStart={(event) => handleSetTouchStart(event, i, s.clientSetId)}
                          onKeyDown={(event) => {
                            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                            event.preventDefault();
                            moveSet(i, event.key === 'ArrowUp' ? -1 : 1);
                          }}
                        >
                          <span aria-hidden="true">{getSetLabel(sets, i)}</span>
                        </button>
                      )}
                      <div className="set-stepper set-stepper--reps">
                        <span className="set-stepper__label" aria-hidden="true">Reps</span>
                        <button type="button" className="set-stepper__button" data-testid="set-stepper-button" aria-hidden="true" tabIndex={-1} aria-label={`Decrease set ${i + 1} reps`} onClick={() => stepSetValue(i, 'reps', -1)}>−</button>
                        <input
                          className={`set-input ${feedback ? `set-input--${feedback.state}` : ''}`}
                          type="number"
                          inputMode="numeric"
                          enterKeyHint="next"
                          min="0"
                          placeholder="0"
                          value={s.reps}
                          onFocus={(event) => event.currentTarget.select()}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              weightInputRefs.current[i]?.focus();
                            }
                          }}
                          onChange={(e) => updateSet(i, 'reps', e.target.value)}
                          aria-label={`Set ${i + 1} reps`}
                          aria-describedby={describedBy}
                          aria-invalid={Boolean(validation)}
                        />
                        <button type="button" className="set-stepper__button" data-testid="set-stepper-button" aria-hidden="true" tabIndex={-1} aria-label={`Increase set ${i + 1} reps`} onClick={() => stepSetValue(i, 'reps', 1)}>+</button>
                      </div>
                      <div className="set-stepper set-stepper--weight">
                        <span className="set-stepper__label" aria-hidden="true">Weight (kg)</span>
                        <button type="button" className="set-stepper__button" data-testid="set-stepper-button" aria-hidden="true" tabIndex={-1} aria-label={`Decrease set ${i + 1} weight`} onClick={() => stepSetValue(i, 'weight', -2.5)}>−</button>
                        <input
                          ref={(node) => { weightInputRefs.current[i] = node; }}
                          className={`set-input ${feedback ? `set-input--${feedback.state}` : ''}`}
                          type="number"
                          inputMode="decimal"
                          enterKeyHint="done"
                          min="0"
                          step="0.5"
                          placeholder="0"
                          value={s.weight}
                          onFocus={(event) => event.currentTarget.select()}
                          onChange={(e) => updateSet(i, 'weight', e.target.value)}
                          aria-label={`Set ${i + 1} weight`}
                          aria-describedby={describedBy}
                          aria-invalid={Boolean(validation)}
                        />
                        <button type="button" className="set-stepper__button" data-testid="set-stepper-button" aria-hidden="true" tabIndex={-1} aria-label={`Increase set ${i + 1} weight`} onClick={() => stepSetValue(i, 'weight', 2.5)}>+</button>
                      </div>
                      <div className="set-row-actions">
                        {childRow ? (
                          <span className="set-input set-type-child" title="Dropset child">↳</span>
                        ) : (
                          <select
                            className="set-input"
                            value={s.setType || 'normal'}
                            onChange={(e) => updateSet(i, 'setType', e.target.value)}
                            aria-label={`Set ${getSetLabel(sets, i)} type`}
                          >
                            <option value="normal">N</option>
                            <option value="warmup">W</option>
                            <option value="dropset">D</option>
                          </select>
                        )}
                        <button
                          type="button"
                          className={`set-done-btn ${s.done ? 'set-done-btn--active' : ''}`}
                          onClick={() => toggleSetDone(i)}
                          disabled={childRow || !meaningful}
                          aria-pressed={Boolean(s.done)}
                          aria-label={`Mark set ${getSetLabel(sets, i)} ${s.done ? 'not done' : 'done'}`}
                        >
                          {s.done ? (
                            <span className="set-done-btn__check" aria-hidden="true"><CheckIcon /></span>
                          ) : (
                            <span aria-hidden="true">o</span>
                          )}
                        </button>
                      </div>
                      <button className="remove-set-btn" aria-label={`Remove set ${i + 1}`} onClick={() => removeSet(i)} disabled={sets.length === 1}>x</button>
                      {bestRecordHelpers[i] && (
                        <div className="set-ghost" aria-label={`Historical best for set ${getSetLabel(sets, i)}`}>
                          <div>{bestRecordHelpers[i].atWeight}</div>
                          <div>{bestRecordHelpers[i].allTime}</div>
                        </div>
                      )}
                    </div>
                    {feedback && (
                      <div
                        id={feedbackId}
                        className={`set-feedback set-feedback--${feedback.state}`}
                        role={isExerciseDone ? undefined : 'status'}
                      >
                        <span className="set-feedback__icon" aria-hidden="true">{feedback.icon}</span>
                        <span className="set-feedback__text">{feedback.label}</span>
                      </div>
                    )}
                    {validation && (
                      <div id={validationId} className="set-validation" role="alert">
                        {validation}
                      </div>
                    )}
                  </React.Fragment>
                );
              })}

              <div className="set-add-actions">
                <button
                  type="button"
                  className="same-as-last-btn"
                  onClick={addSameAsLastSet}
                  disabled={!sets.some((set) => !isDropsetChild(set) && isMeaningfulSet(set))}
                >
                  Same as last set
                </button>
                <button type="button" className="add-set-btn" onClick={addSet}>
                  + Add Set
                </button>
              </div>

              {(completedSetCount > 0 || isExerciseDone) && (
                <div
                  className={`set-completion-summary ${isExerciseDone && showExerciseCompleteCue ? 'set-completion-summary--cue' : ''}`}
                >
                  {isExerciseDone
                    ? 'Exercise complete'
                    : `${completedSetCount}/${completionTarget} full sets checked`}
                </div>
              )}

              {localSaveStatus && (
                <div className="local-save-status" role="status" aria-live="polite">
                  {localSaveStatus}
                </div>
              )}

              <div className="live-totals">
                <div className="total-pill">
                  <span className="total-label">Total Reps</span>
                  <span className="total-value">{liveTotals.totalReps}</span>
                </div>
                <div className="total-pill">
                  <span className="total-label">Total Volume</span>
                  <span className="total-value">{liveTotals.totalVolume.toLocaleString()} kg</span>
                </div>
              </div>

              {/* ── Coach: Intensity & RIR ── */}
              {isCoachActive && (
                <>
                  <div className="section-label">Intensity</div>
                  <div className="intensity-row">
                    {['light', 'moderate', 'hard', 'all-out'].map(level => (
                      <button
                        key={level}
                        className={`intensity-chip ${intensity === level ? 'active' : ''}`}
                        onClick={() => setIntensity(level)}
                        disabled={!isIntensityAllowed(level, coach.weeksActive, coach.canUseAllOut)}
                      >
                        {level}
                      </button>
                    ))}
                  </div>
                  <div className="rir-input-row">
                    <span className="rir-label">RIR (reps in reserve):</span>
                    <input
                      className="rir-input"
                      type="number"
                      min="0"
                      max="10"
                      placeholder={coach.targetRIR}
                      value={rir}
                      onChange={e => setRir(e.target.value)}
                    />
                  </div>

                  <RestAdvisor goal={coach.profile.goal} intensity={intensity} />
                </>
              )}

              {/* ── Coach Feedback (after logging) ── */}
              {isCoachActive && lastSavedSet && (
                <CoachFeedback
                  exerciseId={exercise.id}
                  currentSet={lastSavedSet}
                  previousSets={previousSets}
                  goal={coach.profile.goal}
                  targetReps={prescribedReps}
                  encouragementStyle={coach.profile.encouragementStyle}
                  feedbackFrequency={coach.profile.feedbackFrequency}
                  metadata={coach.metadata}
                  aiContext={lastSavedCoachContext}
                />
              )}

              <button className="back-to-top-btn" onClick={scrollToTop} type="button">
                ↑ Back to timer
              </button>
            </>
          ) : (
            <>
              <div className="modal-divider" />

              {logsResolved && !graphHistoryError && isOnline && !hasHistory && (
                <p className="insights-no-history">
                  <EmptyIcon /> No history yet on this device/site - log a session to see your records and graph.
                </p>
              )}

              {hasHistory && (
                <>
                  <div className="section-label">Personal Records</div>
                  <RecordBadges records={records} />
                </>
              )}

              <div className="section-label">Volume Over Time</div>
              <VolumeGraph
                sessions={sessionsAsc}
                exerciseId={exercise.id}
                loading={!logsResolved}
                offline={!isOnline}
                error={graphHistoryError}
              />

              {hasHistory && lastSession && (
                <>
                  <div className="section-label">Last Session Sets</div>
                  <div className="last-session-sets">
                    <div className="last-session-sets__header">
                      <span className="last-session-sets__title"><ClipboardIcon /> Last session</span>
                      <span className="last-session-sets__date">
                        {new Date(lastSession.date).toLocaleDateString(undefined, {
                          weekday: 'short',
                          day: 'numeric',
                          month: 'short',
                        })}
                      </span>
                    </div>
                    <table className="last-session-sets__table">
                      <thead>
                        <tr>
                          <th>Set</th>
                          <th>kg</th>
                          <th>Reps</th>
                        </tr>
                      </thead>
                      <tbody>
                        {lastSession.sets.map((s, idx) => (
                          <tr key={idx}>
                            <td>{idx + 1}</td>
                            <td>{s.weight || '—'}</td>
                            <td>{s.reps || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {hasHistory && (
                <>
                  <div className="section-label">Recent Sessions</div>
                  <div className="history-sessions">
                    {last5.map((session, index) => (
                      <div className="session-card" key={`${sessionIdentity(session)}:${index}`}>
                        <div className="session-card-header">
                          <div className="session-date">
                            {new Date(session.date).toLocaleDateString(undefined, {
                              weekday: 'short',
                              day: 'numeric',
                              month: 'short',
                              year: 'numeric',
                            })}
                          </div>
                          <button
                            type="button"
                            className="session-edit-btn"
                            onClick={() => handleEditSession(session)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="session-delete-btn"
                            title="Delete session"
                            aria-label="Delete session"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRequestDelete(session);
                            }}
                          >
                            <TrashIcon />
                          </button>
                        </div>
                        <div className="session-stats">
                          <span>{session.sets.length} sets</span>
                          <span>{session.totalReps} reps</span>
                          <span>{session.totalVolume.toLocaleString()} kg vol</span>
                        </div>
                        <div className="session-sets-detail">
                          {session.sets.map((s, j) => (
                            <span key={j} className="set-pill">
                              {s.reps}×{s.weight}kg
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <button className="btn-secondary" onClick={scrollToTop} type="button">
                Back to top
              </button>
            </>
          )}
        </div>

        <div className="log-actions">
          {activeTab === 'log' ? (
            <>
              <button
                type="button"
                className="btn-primary"
                onClick={saveSession}
                disabled={isSaving || (liveTotals.totalReps === 0 && liveTotals.totalVolume === 0)}
                aria-busy={isSaving}
              >
                {isSaving ? 'Saving…' : 'Done'}
              </button>
              <button type="button" className="btn-secondary" onClick={closeModal}>
                Cancel
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn-secondary" onClick={handleBackToLog}>
                Back to Log
              </button>
              <button type="button" className="btn-secondary" onClick={closeModal}>
                Close
              </button>
            </>
          )}
        </div>
      </Dialog>
      <Toast
        open={Boolean(undoRemoval)}
        message="Set removed"
        actionLabel="Undo"
        onAction={undoRemoveSet}
      />
      <Dialog
        open={Boolean(confirmDeleteSession)}
        onClose={handleCancelDelete}
        title="Delete this session?"
        className="confirm-overlay"
        panelClassName="confirm-modal"
        labelledBy="delete-session-title"
        renderHeader={false}
      >
        <div className="confirm-icon" aria-hidden="true"><TrashIcon /></div>
        <h2 id="delete-session-title" className="sr-only">Delete this session?</h2>
        <p className="confirm-message">Delete this session? This cannot be undone.</p>
        <div className="confirm-actions">
          <button className="btn-danger" onClick={handleConfirmDelete}>
            Delete
          </button>
          <button className="btn-secondary" onClick={handleCancelDelete}>
            Cancel
          </button>
        </div>
      </Dialog>
    </>
  );
}
