import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import ExerciseLogModal from '../components/ExerciseLogModal';
import WorkoutSummary from '../components/WorkoutSummary';
import Dialog from '../components/ui/Dialog';
import {
  BoltIcon,
  CheckIcon,
  DumbbellIcon,
  RepeatIcon,
  TimerIcon,
  TrophyIcon,
  TrendIcon,
} from '../components/icons';
import { useTimer } from '../context/TimerContext';
import { useCoach } from '../context/CoachContext';
import { useAuth } from '../context/AuthContext';
import { loadLogs } from '../utils/exerciseHelpers';
import { getMobilityDrill } from '../utils/mobilityVideos';
import {
  detectOverload,
  getPreviousSets,
  calculateFatigueAdjustment,
  generateSessionSummary,
} from '../lib/coachEngine';
import {
  createSessionPlanExerciseSnapshot,
  getStoredVisibleActiveWorkoutSession,
  readStoredActiveWorkoutSession,
  saveActiveWorkoutSession,
} from '../lib/activeWorkoutSession';
import { pushActiveWorkoutSession } from '../lib/sync';
import { beginCoachWorkout, endCoachWorkout } from '../lib/coachCloud';
import {
  getExerciseProgressState,
  getNextIncompleteIndex,
  getRestRecommendation,
} from '../utils/workoutProgress';
import { deriveExerciseDraftProgress } from '../utils/exerciseDraftProgress';
import './Page.css';
import './Exercises.css';
import './Workouts.css';
import './ActiveWorkout.css';
import '../components/CoachComponents.css';

const GROUP_ICONS = {
  Chest: DumbbellIcon,
  Back: RepeatIcon,
  Legs: TrendIcon,
  Shoulders: TrophyIcon,
  Arms: DumbbellIcon,
  Core: TimerIcon,
  default: BoltIcon,
};

function MuscleGroupIcon({ muscleGroup }) {
  const Icon = GROUP_ICONS[muscleGroup] || GROUP_ICONS.default;
  return <Icon />;
}

function formatElapsed(startIso) {
  if (!startIso) return '0:00';
  const secs = Math.max(0, Math.floor((Date.now() - new Date(startIso).getTime()) / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function loadPlans() {
  try {
    const raw = localStorage.getItem('workoutPlans');
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function loadExercises() {
  try {
    const raw = localStorage.getItem('exercises');
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function orderPlanExercises(planExercises, exerciseOrder) {
  const keyedExercises = planExercises.map((entry, planIndex) => ({
    ...entry,
    sessionOrderKey: entry.sessionOrderKey || `${entry.exerciseId}:${planIndex}`,
  }));
  if (!Array.isArray(exerciseOrder)) return keyedExercises;
  const byKey = new Map(keyedExercises.map((entry) => [entry.sessionOrderKey, entry]));
  const ordered = exerciseOrder.map((key) => byKey.get(key)).filter(Boolean);
  const orderedKeys = new Set(ordered.map((entry) => entry.sessionOrderKey));
  return [...ordered, ...keyedExercises.filter((entry) => !orderedKeys.has(entry.sessionOrderKey))];
}

function getExerciseEntryCount(planExercises, exerciseId) {
  return planExercises.filter((entry) => entry.exerciseId === exerciseId).length;
}

function isPlanExerciseCompleted(completedIds, planExercise, planExercises) {
  if (completedIds.includes(planExercise.sessionOrderKey)) return true;
  return getExerciseEntryCount(planExercises, planExercise.exerciseId) === 1
    && completedIds.includes(planExercise.exerciseId);
}

function getPlanExerciseCompletionId(planExercise, planExercises) {
  return getExerciseEntryCount(planExercises, planExercise.exerciseId) > 1
    ? planExercise.sessionOrderKey
    : planExercise.exerciseId;
}

export default function ActiveWorkout() {
  const { planId } = useParams();
  const navigate = useNavigate();
  const timer = useTimer();
  const coach = useCoach();
  const { user } = useAuth();

  const [plans] = useState(loadPlans);
  const [allExercises] = useState(loadExercises);
  const [logs, setLogs] = useState(loadLogs);
  const [activeSession, setActiveSession] = useState(getStoredVisibleActiveWorkoutSession);
  const [elapsed, setElapsed] = useState('0:00');
  const [selectedExercise, setSelectedExercise] = useState(null);
  const [selectedPlanExercise, setSelectedPlanExercise] = useState(null);
  const [draftProgressByEntryKey, setDraftProgressByEntryKey] = useState({});
  const [completedExerciseIds, setCompletedExerciseIds] = useState(
    () => getStoredVisibleActiveWorkoutSession()?.completedExerciseIds || []
  );
  const [showSummary, setShowSummary] = useState(false);
  const [summaryData, setSummaryData] = useState(null);
  const [warmupDismissed, setWarmupDismissed] = useState(false);
  const [showWorkoutMenu, setShowWorkoutMenu] = useState(false);
  const [showEndConfirm, setShowEndConfirm] = useState(false);
  const [isEnding, setIsEnding] = useState(false);
  const [completionAnnouncement, setCompletionAnnouncement] = useState('');
  const [reorderAnnouncement, setReorderAnnouncement] = useState('');
  const [acknowledgedExerciseId, setAcknowledgedExerciseId] = useState(null);
  const startedCoachSessionRef = useRef(null);
  const endingRef = useRef(false);
  const workoutEndedRef = useRef(false);
  const completedExerciseIdsRef = useRef(completedExerciseIds);
  const dragRef = useRef({ active: false, index: -1, pointerId: null, timer: null });
  const suppressExerciseClickUntilRef = useRef(0);
  const renderedSessionIdentityRef = useRef(activeSession ? {
    planId: activeSession.planId,
    startedAt: activeSession.startedAt,
  } : null);
  const [draggedExerciseId, setDraggedExerciseId] = useState(null);
  completedExerciseIdsRef.current = completedExerciseIds;

  const plan = plans.find((p) => p.id === planId);
  const sessionPlanExercises = Array.isArray(activeSession?.planExerciseSnapshot)
    ? activeSession.planExerciseSnapshot
    : (plan?.exercises || []);
  const orderedPlanExercises = plan
    ? orderPlanExercises(sessionPlanExercises, activeSession?.exerciseOrder)
    : [];

  useEffect(() => {
    const refreshActiveSession = (event) => {
      if (event?.type === 'storage' && event.key && event.key !== 'activeWorkoutSession') return;
      const renderedIdentity = renderedSessionIdentityRef.current;
      if (!renderedIdentity) return;
      const storedSession = readStoredActiveWorkoutSession();
      const isSameSession = storedSession
        && storedSession.status === 'active'
        && storedSession.planId === renderedIdentity.planId
        && storedSession.startedAt === renderedIdentity.startedAt;
      if (!isSameSession) {
        const isExpectedLocalEnd = endingRef.current
          && storedSession?.status === 'ended'
          && storedSession.planId === renderedIdentity.planId
          && storedSession.startedAt === renderedIdentity.startedAt;
        if (isExpectedLocalEnd) return;
        workoutEndedRef.current = true;
        setSelectedExercise(null);
        setSelectedPlanExercise(null);
        setActiveSession(null);
        navigate('/workouts', { replace: true });
        return;
      }
      setActiveSession(storedSession);
      completedExerciseIdsRef.current = storedSession.completedExerciseIds || [];
      setCompletedExerciseIds(completedExerciseIdsRef.current);
    };
    window.addEventListener('activeWorkoutSessionChanged', refreshActiveSession);
    window.addEventListener('storage', refreshActiveSession);
    return () => {
      window.removeEventListener('activeWorkoutSessionChanged', refreshActiveSession);
      window.removeEventListener('storage', refreshActiveSession);
    };
  }, [navigate]);

  // Activate coach when workout starts
  useEffect(() => {
    if (
      coach.isOnboarded
      && activeSession
      && startedCoachSessionRef.current !== activeSession.startedAt
    ) {
      startedCoachSessionRef.current = activeSession.startedAt;
      coach.activateCoach();
      beginCoachWorkout(activeSession).catch((error) => {
        console.warn('[coach] cloud workout start failed:', error);
      });
    }
    return () => {
      // Don't deactivate here — let handleEndWorkout do it
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSession, coach.isOnboarded]);

  // If no plan found or no active session for this plan, start one or redirect
  useEffect(() => {
    if (!plan) {
      navigate('/workouts', { replace: true });
      return;
    }
    if (workoutEndedRef.current) return;

    // If there's no active session or it's for a different plan, create one
    if (!activeSession || activeSession.planId !== planId) {
      const now = new Date().toISOString();
      const session = saveActiveWorkoutSession({
        action: 'start',
        planId: plan.id,
        planName: plan.name,
        planExercises: plan.exercises,
        now,
      });
      pushActiveWorkoutSession(user?.id);
      renderedSessionIdentityRef.current = {
        planId: session.planId,
        startedAt: session.startedAt,
      };
      setActiveSession(session);
      completedExerciseIdsRef.current = session.completedExerciseIds || [];
      setCompletedExerciseIds(completedExerciseIdsRef.current);
    }
  }, [plan, planId, activeSession, navigate, user?.id]);

  // Tick elapsed time
  useEffect(() => {
    if (!activeSession) return;
    const iv = setInterval(() => {
      setElapsed(formatElapsed(activeSession.startedAt));
    }, 1000);
    setElapsed(formatElapsed(activeSession.startedAt));
    return () => clearInterval(iv);
  }, [activeSession]);

  useEffect(() => {
    const finishPointerInteraction = () => {
      if (dragRef.current.timer) clearTimeout(dragRef.current.timer);
      if (dragRef.current.active) suppressExerciseClickUntilRef.current = Date.now() + 750;
      dragRef.current.timer = null;
      dragRef.current.active = false;
      dragRef.current.index = -1;
      dragRef.current.pointerId = null;
      setDraggedExerciseId(null);
    };
    window.addEventListener('pointerup', finishPointerInteraction);
    window.addEventListener('pointercancel', finishPointerInteraction);
    return () => {
      if (dragRef.current.timer) clearTimeout(dragRef.current.timer);
      window.removeEventListener('pointerup', finishPointerInteraction);
      window.removeEventListener('pointercancel', finishPointerInteraction);
    };
  }, []);

  const getExercise = useCallback(
    (id) => allExercises.find((e) => e.id === id),
    [allExercises]
  );

  function getPersistedExerciseProgress(planExercise, prescribedSets) {
    const { exerciseId, sessionOrderKey } = planExercise;
    const fallback = {
      completedPrimarySets: 0,
      targetPrimarySets: prescribedSets || 1,
    };
    if (!activeSession) return fallback;
    const sessions = logs[exerciseId];
    if (!sessions || sessions.length === 0) return fallback;
    const sessionStart = new Date(activeSession.startedAt).getTime();
    const sessionsDuringWorkout = sessions.filter(
      (session) => new Date(session.workoutSessionStartedAt || session.date).getTime() >= sessionStart
    );
    const exactEntrySessions = sessionsDuringWorkout.filter(
      (session) => session.workoutSessionOrderKey === sessionOrderKey
    );
    const eligibleSessions = exactEntrySessions.length > 0
      ? exactEntrySessions
      : getExerciseEntryCount(orderedPlanExercises, exerciseId) === 1
        ? sessionsDuringWorkout.filter((session) => !session.workoutSessionOrderKey)
        : [];
    const latestSession = eligibleSessions
      .sort((a, b) => (
        new Date(b.date).getTime() - new Date(a.date).getTime()
      ))[0];
    if (!latestSession) return fallback;
    const progress = deriveExerciseDraftProgress({
      exerciseId,
      rows: latestSession.sets || [],
      prescribedSets,
    });
    const durableTarget = Number(latestSession.targetSetCount);
    if (!Number.isFinite(durableTarget) || durableTarget < 1) return progress;
    const targetPrimarySets = Math.floor(durableTarget);
    return {
      ...progress,
      targetPrimarySets,
      isExplicitlyComplete: targetPrimarySets > 0
        && progress.completedPrimarySets >= targetPrimarySets,
    };
  }

  const exerciseProgress = plan
    ? orderedPlanExercises.map((planExercise, index) => {
        const exercise = getExercise(planExercise.exerciseId);
        const prescribedTarget = planExercise.prescribedSets || 1;
        const persistedProgress = getPersistedExerciseProgress(planExercise, prescribedTarget);
        const draftProgress = selectedPlanExercise?.sessionOrderKey === planExercise.sessionOrderKey
          ? draftProgressByEntryKey[planExercise.sessionOrderKey]
          : null;
        const setsLogged = draftProgress?.completedPrimarySets
          ?? persistedProgress.completedPrimarySets;
        const targetSets = draftProgress?.targetPrimarySets
          ?? persistedProgress.targetPrimarySets;
        const persistedDone = isPlanExerciseCompleted(completedExerciseIds, planExercise, orderedPlanExercises)
          || (
            persistedProgress.targetPrimarySets > 0
            && persistedProgress.completedPrimarySets >= persistedProgress.targetPrimarySets
          );
        const done = draftProgress
          ? persistedDone && draftProgress.isExplicitlyComplete
          : persistedDone;
        return {
          done,
          exercise,
          index,
          planExercise,
          progressState: getExerciseProgressState(setsLogged, targetSets, done),
          setsLogged,
          targetSets,
        };
      })
    : [];
  const completedCount = exerciseProgress.filter(({ done }) => done).length;
  const totalExercises = exerciseProgress.length;
  const nextExerciseIndex = getNextIncompleteIndex(
    exerciseProgress.map(({ done, exercise }) => done || !exercise)
  );
  const nextExercise = nextExerciseIndex >= 0 ? exerciseProgress[nextExerciseIndex] : null;
  const restRecommendation = getRestRecommendation(nextExercise?.planExercise);
  const progressScale = totalExercises > 0 ? completedCount / totalExercises : 0;

  function getCompletionAnnouncement(nextCompletedExerciseIds) {
    const projectedProgress = orderedPlanExercises.map((planExercise) => {
      const exercise = getExercise(planExercise.exerciseId);
      const persistedProgress = getPersistedExerciseProgress(planExercise, planExercise.prescribedSets || 1);
      const done = isPlanExerciseCompleted(nextCompletedExerciseIds, planExercise, orderedPlanExercises)
        || (
          persistedProgress.targetPrimarySets > 0
          && persistedProgress.completedPrimarySets >= persistedProgress.targetPrimarySets
        );
      return { done, exercise };
    });
    const projectedCompletedCount = projectedProgress.filter(({ done }) => done).length;

    if (projectedCompletedCount === projectedProgress.length && projectedProgress.length > 0) {
      return 'Exercise complete. All exercises complete.';
    }

    const projectedNextIndex = getNextIncompleteIndex(
      projectedProgress.map(({ done, exercise }) => done || !exercise)
    );
    const projectedNext = projectedNextIndex >= 0
      ? projectedProgress[projectedNextIndex].exercise
      : null;

    return projectedNext
      ? `Exercise complete. Next: ${projectedNext.name}`
      : 'Exercise complete.';
  }

  function releaseEndAction() {
    endingRef.current = false;
    setIsEnding(false);
  }

  function handleEndWorkout() {
    if (endingRef.current) return;
    endingRef.current = true;
    setIsEnding(true);

    let summary = null;
    let coachMetadataPatch = null;

    // Prepare the summary without mutating state. The local ended tombstone must
    // succeed before timers, coach state, remote sync, or navigation change.
    if (coach.isOnboarded && plan && activeSession) {
      const currentLogs = loadLogs();
      const sessionStart = new Date(activeSession.startedAt);
      const exerciseResults = [];

      for (const planEx of plan.exercises) {
        const exSessions = currentLogs[planEx.exerciseId] || [];
        const sessionsDuringWorkout = exSessions.filter(
          s => new Date(s.date) >= sessionStart
        );
        if (sessionsDuringWorkout.length > 0) {
          const latestSession = sessionsDuringWorkout[sessionsDuringWorkout.length - 1];
          const prevSets = getPreviousSets(planEx.exerciseId, activeSession.startedAt);
          const lastSet = latestSession.sets[latestSession.sets.length - 1] || {};
          const overload = detectOverload(planEx.exerciseId, lastSet, prevSets);
          const ex = allExercises.find(e => e.id === planEx.exerciseId);
          exerciseResults.push({
            exerciseName: ex?.name || planEx.exerciseId,
            overload,
            setsLogged: latestSession.sets.length,
            volume: latestSession.totalVolume || 0,
          });
        }
      }

      if (exerciseResults.length > 0) {
        const duration = Date.now() - sessionStart.getTime();
        summary = generateSessionSummary(exerciseResults, duration, coach.profile.goal);
        const fatigueAdj = calculateFatigueAdjustment(exerciseResults.map(r => r.overload));
        coachMetadataPatch = {
          fatigueScore: Math.max(0, Math.min(100, coach.metadata.fatigueScore + fatigueAdj)),
          totalSessions: coach.metadata.totalSessions + 1,
          lastSessionDate: new Date().toISOString(),
        };
      }
    }

    try {
      const endedSession = saveActiveWorkoutSession({ action: 'end',
        expectedSession: renderedSessionIdentityRef.current,
        now: new Date().toISOString(),
      });
      if (!endedSession) {
        releaseEndAction();
        return;
      }

      timer.stopAll();
      Promise.resolve(endCoachWorkout(activeSession, {
        status: 'ended',
        completedExerciseIds,
      })).catch((error) => {
        console.warn('[coach] cloud workout end failed:', error);
      });
      if (coachMetadataPatch) coach.updateMetadata(coachMetadataPatch);
      coach.deactivateCoach();
      pushActiveWorkoutSession(user?.id);
      workoutEndedRef.current = true;
      setActiveSession(null);
      setShowEndConfirm(false);

      if (summary) {
        setSummaryData(summary);
        setShowSummary(true);
        return;
      }
      navigate('/workouts', { replace: true });
    } catch {
      releaseEndAction();
    }
  }

  function handleCloseSummary() {
    setShowSummary(false);
    setSummaryData(null);
    navigate('/workouts', { replace: true });
  }

  function clearDraftProgress(entryKey) {
    setDraftProgressByEntryKey((current) => {
      if (!current[entryKey]) return current;
      const next = { ...current };
      delete next[entryKey];
      return next;
    });
  }

  function handleLogSaved(entryKey, updatedLogs) {
    setLogs(updatedLogs);
    clearDraftProgress(entryKey);
  }

  function handleDraftProgressChange(progress) {
    if (!progress?.exerciseId || progress.exerciseId !== selectedExercise?.id) return;
    const entryKey = selectedPlanExercise?.sessionOrderKey;
    if (!entryKey) return;
    setDraftProgressByEntryKey((current) => ({
      ...current,
      [entryKey]: progress,
    }));
  }

  function openExerciseLog(exercise, planExercise) {
    setSelectedExercise(exercise);
    setSelectedPlanExercise(planExercise);
  }

  function moveExercise(index, offset) {
    return moveExerciseTo(index, index + offset);
  }

  function moveExerciseTo(index, destination) {
    if (destination < 0 || destination >= orderedPlanExercises.length || destination === index) return false;
    const reordered = [...orderedPlanExercises];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(destination, 0, moved);
    let updatedSession;
    try {
      updatedSession = saveActiveWorkoutSession({
        action: 'update',
        expectedSession: renderedSessionIdentityRef.current,
        patch: {
          planExerciseSnapshot: createSessionPlanExerciseSnapshot(sessionPlanExercises),
          exerciseOrder: reordered.map((entry) => entry.sessionOrderKey),
        },
        now: new Date().toISOString(),
      });
    } catch {
      return false;
    }
    if (!updatedSession) return false;
    setActiveSession(updatedSession);
    setCompletionAnnouncement('');
    const movedExercise = getExercise(moved.exerciseId);
    setReorderAnnouncement(
      `${movedExercise?.name || 'Exercise'} moved to position ${destination + 1} of ${reordered.length}`
    );
    pushActiveWorkoutSession(user?.id);
    return true;
  }

  function handleExerciseKeyDown(event, index) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      moveExercise(index, event.key === 'ArrowUp' ? -1 : 1);
      return;
    }
  }

  function cancelPendingLongPress() {
    if (dragRef.current.timer) clearTimeout(dragRef.current.timer);
    dragRef.current.timer = null;
  }

  function handleExercisePointerDown(event, index, exerciseKey) {
    if ((event.button ?? 0) !== 0) return;
    cancelPendingLongPress();
    dragRef.current = {
      active: false,
      index,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      timer: setTimeout(() => {
        dragRef.current.active = true;
        setDraggedExerciseId(exerciseKey);
      }, 450),
    };
  }

  function handleExercisePointerMove(event) {
    const drag = dragRef.current;
    if (drag.pointerId != null && event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (Number.isFinite(moved) && moved > 8) cancelPendingLongPress();
      return;
    }
    event.preventDefault();
    const target = document.elementFromPoint?.(event.clientX, event.clientY)
      ?.closest('[data-exercise-index]');
    const destination = Number(target?.dataset.exerciseIndex);
    if (!Number.isInteger(destination) || destination === drag.index) return;
    if (moveExerciseTo(drag.index, destination)) drag.index = destination;
  }

  function handleExercisePointerEnd() {
    cancelPendingLongPress();
    if (dragRef.current.active) suppressExerciseClickUntilRef.current = Date.now() + 750;
    dragRef.current.active = false;
    dragRef.current.index = -1;
    dragRef.current.pointerId = null;
    setDraggedExerciseId(null);
  }

  function closeExerciseLog() {
    if (selectedPlanExercise?.sessionOrderKey) clearDraftProgress(selectedPlanExercise.sessionOrderKey);
    setSelectedExercise(null);
    setSelectedPlanExercise(null);
  }

  function handleExerciseCompletion(planExercise, done) {
    const entryKey = planExercise.sessionOrderKey;
    const completionId = getPlanExerciseCompletionId(planExercise, orderedPlanExercises);
    const current = completedExerciseIdsRef.current;
    const isAlreadyComplete = isPlanExerciseCompleted(current, planExercise, orderedPlanExercises);
    if (done === isAlreadyComplete) return;

    const next = done
      ? [...new Set([...current, completionId])]
      : current.filter((id) => id !== completionId);
    const updatedSession = saveActiveWorkoutSession({
      action: 'update',
      expectedSession: renderedSessionIdentityRef.current,
      patch: { completedExerciseIds: next },
      now: new Date().toISOString(),
    });
    if (!updatedSession) return;

    completedExerciseIdsRef.current = next;
    setCompletedExerciseIds(next);
    setActiveSession(updatedSession);
    if (done) {
      setAcknowledgedExerciseId(entryKey);
      setReorderAnnouncement('');
      setCompletionAnnouncement(getCompletionAnnouncement(next));
    } else {
      setAcknowledgedExerciseId(null);
      setReorderAnnouncement('');
      setCompletionAnnouncement('');
    }
    pushActiveWorkoutSession(user?.id);
  }

  if (!plan) return null;

  return (
    <div className="page active-workout-page">
      {/* Session header */}
      <div className="aw-header">
        <div className="aw-header__top">
          <div className="aw-header__info">
            <div className="aw-header__label">Active Workout</div>
            <div className="aw-header__name">{plan.name}</div>
          </div>
          <div className="aw-header__elapsed" aria-label={`${elapsed} elapsed`}>{elapsed}</div>
        </div>

        <div className="aw-header__stats">
          <div className="aw-stat">
            <span className="aw-stat__icon"><TimerIcon /></span>
            <span className="aw-stat__value">{elapsed}</span>
            <span className="aw-stat__label">Elapsed</span>
          </div>
          <div className="aw-stat">
            <span className="aw-stat__icon"><CheckIcon /></span>
            <span className="aw-stat__value">{completedCount}/{totalExercises}</span>
            <span className="aw-stat__label">Exercises</span>
          </div>
        </div>

        {/* Progress bar */}
        <svg
          className="aw-progress-bar"
          role="progressbar"
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          aria-label="Workout completion"
          aria-valuenow={completedCount}
          aria-valuemin={0}
          aria-valuemax={totalExercises}
          aria-valuetext={`${completedCount} of ${totalExercises} exercises complete`}
        >
          <rect
            className="aw-progress-bar__fill"
            width="1"
            height="1"
            transform={`scale(${progressScale} 1)`}
            aria-hidden="true"
          />
        </svg>
      </div>

      {completionAnnouncement && (
        <p className="sr-only" role="status" aria-live="polite">
          {completionAnnouncement}
        </p>
      )}
      {reorderAnnouncement && (
        <p className="sr-only" role="status" aria-live="polite">
          {reorderAnnouncement}
        </p>
      )}

      {/* Warm-up prompt — PRD Section 5.4.3 */}
      {coach.isOnboarded && !warmupDismissed && completedCount === 0 && (
        <div className="aw-warmup-banner">
          <div className="aw-warmup-text">
            <strong>10-min warm-up?</strong>
            <span>Start with moderate steady-state cardio. It prevents injury and counts toward your 150-min weekly target.</span>
          </div>
          <div className="aw-warmup-actions">
            <button
              className="aw-warmup-btn aw-warmup-btn--yes"
              onClick={() => {
                coach.addCardioLog({ type: 'other', minutes: 10 });
                setWarmupDismissed(true);
              }}
            >
              Done it
            </button>
            <button
              className="aw-warmup-btn aw-warmup-btn--skip"
              onClick={() => setWarmupDismissed(true)}
            >
              Skip
            </button>
          </div>
        </div>
      )}

      {/* Exercise list */}
      <div
        className="aw-exercise-list"
        onPointerMove={handleExercisePointerMove}
        onPointerUp={handleExercisePointerEnd}
        onPointerCancel={handleExercisePointerEnd}
      >
        {exerciseProgress.map((progress) => {
          const {
            done,
            exercise: ex,
            index: i,
            planExercise: planEx,
            progressState,
            setsLogged,
            targetSets,
          } = progress;

          if (!ex) {
            return (
              <div
                key={`${planEx.exerciseId}-${i}`}
                className="aw-exercise-row aw-exercise-row--missing"
              >
                <div className="aw-exercise-status" aria-hidden="true">
                  <span className="aw-number">{i + 1}</span>
                </div>
                <div className="aw-exercise-info">
                  <div className="aw-exercise-name">Unknown exercise (removed?)</div>
                  <div className="aw-exercise-meta">This plan entry can no longer be logged.</div>
                </div>
                <button
                  className="aw-edit-plan-btn"
                  onClick={() => navigate('/workouts')}
                >
                  Edit plan
                </button>
              </div>
            );
          }

          const showProgressBadge = progressState !== 'idle' && !done;
          const isNext = i === nextExerciseIndex;
          const reorderStatus = done
            ? 'completed'
            : showProgressBadge
              ? `${setsLogged} of ${targetSets} sets logged`
              : 'not logged';

          return (
            <div
              key={planEx.sessionOrderKey}
              data-exercise-index={i}
              className={`aw-exercise-row aw-exercise-row--${progressState} ${planEx.superset ? 'aw-exercise-row--superset' : ''} ${isNext ? 'aw-exercise-row--next' : ''} ${acknowledgedExerciseId === planEx.sessionOrderKey ? 'aw-exercise-row--ack' : ''} ${draggedExerciseId === planEx.sessionOrderKey ? 'aw-exercise-row--dragging' : ''}`}
              onClick={() => {
                if (Date.now() < suppressExerciseClickUntilRef.current) return;
                openExerciseLog(ex, planEx);
              }}
            >
              <span className="aw-exercise-next-outline" aria-hidden="true" />
              <div
                className="aw-exercise-status"
                role="spinbutton"
                tabIndex={0}
                aria-valuemin={1}
                aria-valuemax={exerciseProgress.length}
                aria-valuenow={i + 1}
                aria-valuetext={`Position ${i + 1} of ${exerciseProgress.length}`}
                aria-keyshortcuts="ArrowUp ArrowDown"
                aria-label={`Reorder ${ex.name}. ${isNext ? 'Next exercise. ' : ''}${reorderStatus}. ${ex.muscleGroup}, ${getMobilityDrill(ex)?.dose || `${planEx.prescribedSets} sets of ${planEx.prescribedReps} reps`}. Hold and drag, or use Arrow Up and Arrow Down.`}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  handleExercisePointerDown(event, i, planEx.sessionOrderKey);
                }}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  handleExerciseKeyDown(event, i);
                }}
              >
                {done ? (
                  <span className="aw-check" aria-label={`${ex.name} completed`}><CheckIcon /></span>
                ) : (
                  <span className="aw-number">{i + 1}</span>
                )}
              </div>

              <div className="aw-exercise-thumb">
                <MuscleGroupIcon muscleGroup={ex.muscleGroup} />
              </div>

              <div className="aw-exercise-info">
                {isNext && <div className="aw-exercise-next-label">Next</div>}
                <div className={`aw-exercise-name ${done ? 'aw-exercise-name--done' : ''}`}>
                  {ex.name}
                </div>
                <div className="aw-exercise-meta">
                  {ex.muscleGroup} · {getMobilityDrill(ex)?.dose || `${planEx.prescribedSets}×${planEx.prescribedReps}`}
                  {planEx.superset ? ` · Superset ${planEx.superset} · ${getRestRecommendation(planEx).rangeLabel}` : ''}
                </div>
              </div>

              <div className="aw-exercise-action">
                {done ? (
                  <span className="aw-logged-badge">Logged</span>
                ) : showProgressBadge ? (
                  <span className="aw-partial-badge">{setsLogged}/{targetSets}</span>
                ) : (
                  <span className="aw-log-btn">Log</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Completion message */}
      {completedCount === totalExercises && totalExercises > 0 && (
        <div className="aw-complete-banner">
          <span className="aw-complete-icon"><TrophyIcon /></span>
          <div className="aw-complete-text">
            <strong>All exercises completed!</strong>
            <span>Great workout. End session when ready.</span>
          </div>
        </div>
      )}

      <div className="aw-bottom-bar">
        <button
          className="aw-bottom-bar__next"
          disabled={!nextExercise}
          onClick={() => nextExercise && openExerciseLog(nextExercise.exercise, nextExercise.planExercise)}
        >
          {nextExercise ? `Log next: ${nextExercise.exercise.name}` : 'All exercises logged'}
        </button>
        <div className="aw-bottom-bar__secondary">
          <button
            className="aw-bottom-bar__rest"
            disabled={timer.isResting}
            onClick={() => timer.startRest(restRecommendation.milliseconds)}
          >
            {timer.isResting ? `Rest ${timer.restDisplay}` : `Rest ${restRecommendation.label}`}
          </button>
          <button
            className="aw-bottom-bar__menu"
            aria-label="Workout menu"
            aria-haspopup="dialog"
            onClick={() => setShowWorkoutMenu(true)}
          >
            ⋯
          </button>
        </div>
      </div>

      {/* Exercise log modal */}
      {selectedExercise && (
        <ExerciseLogModal
          exercise={selectedExercise}
          logs={logs}
          onClose={closeExerciseLog}
          onSaved={(updatedLogs) => handleLogSaved(selectedPlanExercise.sessionOrderKey, updatedLogs)}
          onDraftProgressChange={handleDraftProgressChange}
          stayOpenOnSave
          liveTrainingSheet
          prescribedSets={selectedPlanExercise?.prescribedSets || 1}
          prescribedReps={selectedPlanExercise?.prescribedReps || null}
          workoutSessionEntryKey={selectedPlanExercise?.sessionOrderKey}
          allowLegacyWorkoutSessionMatch={getExerciseEntryCount(
            orderedPlanExercises,
            selectedExercise.id
          ) === 1}
          isExerciseDone={exerciseProgress.find(
            ({ planExercise }) => planExercise.sessionOrderKey === selectedPlanExercise?.sessionOrderKey
          )?.done === true}
          onCompletionChange={(done) => handleExerciseCompletion(selectedPlanExercise, done)}
        />
      )}

      {/* Post-workout summary */}
      {showSummary && summaryData && (
        <WorkoutSummary
          summary={summaryData}
          planId={coach.profile.planId}
          cardioMinutes={coach.isOnboarded ? coach.weeklyCardioMinutes : null}
          onClose={handleCloseSummary}
        />
      )}

      <Dialog
        open={showWorkoutMenu}
        onClose={() => setShowWorkoutMenu(false)}
        title="Workout menu"
        className="aw-menu-overlay"
        panelClassName="aw-workout-menu"
        labelledBy="aw-workout-menu-title"
        renderHeader={false}
      >
            <h3 id="aw-workout-menu-title">Workout menu</h3>
            <button
              className="aw-workout-menu__end"
              onClick={() => {
                setShowWorkoutMenu(false);
                setShowEndConfirm(true);
              }}
            >
              End workout
            </button>
            <button
              className="aw-workout-menu__cancel"
              onClick={() => setShowWorkoutMenu(false)}
            >
              Keep going
            </button>
      </Dialog>

      {/* End workout confirmation overlay */}
      <Dialog
        open={showEndConfirm}
        onClose={() => {
          if (!endingRef.current) setShowEndConfirm(false);
        }}
        title="End Workout?"
        className="aw-end-overlay"
        panelClassName="aw-end-confirm"
        labelledBy="aw-end-confirm-title"
        renderHeader={false}
      >
            <div className="aw-end-confirm__check"><CheckIcon /></div>
            <h3 id="aw-end-confirm-title" className="aw-end-confirm__title">End Workout?</h3>
            <p className="aw-end-confirm__subtitle">
              {completedCount}/{totalExercises} exercises logged · {elapsed}
            </p>
            {completedCount < totalExercises && (
              <p className="aw-end-confirm__note">
                {totalExercises - completedCount} exercises not logged — they'll stay in the plan.
              </p>
            )}
            <div className="aw-end-confirm__actions">
              <button
                className="aw-end-confirm__btn aw-end-confirm__btn--cancel"
                onClick={() => setShowEndConfirm(false)}
                disabled={isEnding}
              >
                Keep Going
              </button>
              <button
                className="aw-end-confirm__btn aw-end-confirm__btn--confirm"
                onClick={handleEndWorkout}
                disabled={isEnding}
                aria-busy={isEnding}
              >
                {isEnding ? 'Ending…' : 'End & Save'}
              </button>
            </div>
      </Dialog>
    </div>
  );
}
